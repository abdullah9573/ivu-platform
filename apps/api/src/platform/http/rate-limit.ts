import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Module,
  type CanActivate,
  type DynamicModule,
  type ExecutionContext,
} from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { RouteAudienceMetadata, type AuthenticatedRequest } from '../auth/auth.decorators.js';
import { selectObjectId } from '../authz/guard/policy.guard.js';
import { PermissionRuleMetadata, type AuthorizedRequest } from '../authz/guard/permission-rules.js';
import { rateLimitKey, registrantSubjectId, type RateLimitSubject } from '../cache/cache-keys.js';
import type { CounterStore } from '../cache/cache-store.js';

// Rate limits per principal and per tenant (threat model API-2, API-4,
// API-7, AUD-7; Milestone 0 task 14; decision log 2026-12-19, task 13
// review N3). Fixed one-minute windows counted in Valkey (the API's own
// `ivu:api:` keys, VK-1):
//
// - per principal: a guard between the sign-in guard and the policy guard,
//   keyed by the verified person or service principal, so a flood of
//   requests that the policy guard would deny (and audit) is throttled
//   before any audit write;
// - per tenant: a guard after the policy guard, keyed by the tenant the
//   request was authorized to act on (the checked tenant object), so only
//   authorized work counts against a tenant and nobody can use up another
//   tenant's budget by naming it in denied requests.
//
// Over the limit: 429 `rate_limited` with Retry-After (seconds to the end of
// the window). If Valkey fails, the request goes on (fail open, logged at
// most once a minute): the limits protect capacity, while sign-in and
// permission checks never depend on the counter. Public routes have no
// caller to count; the edge rate limit (WAF) covers them in Milestone 1 task 12.

/** The window length of both limits. */
export const RATE_LIMIT_WINDOW_MS = 60_000;

/** Limits per window, from validated config. */
export interface RateLimitSettings {
  readonly principalPerMinute: number;
  readonly tenantPerMinute: number;
}

/** What the guards count with: the Valkey store in the app, a memory store in tests. */
export interface RateLimitOptions extends RateLimitSettings {
  readonly counters: CounterStore;
  /** Clock; defaults to the system clock. */
  readonly now?: () => Date;
}

const RATE_LIMIT_OPTIONS = Symbol('RATE_LIMIT_OPTIONS');

interface HttpReply {
  header(name: string, value: string): unknown;
}

interface HttpRequest extends AuthenticatedRequest, AuthorizedRequest {
  readonly params?: unknown;
  readonly body?: unknown;
  readonly query?: unknown;
}

/** A 429 with the fixed code. */
class RateLimitedException extends HttpException {
  constructor() {
    super({ code: 'rate_limited' }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/** Counts one request against a subject; throws 429 over the limit. */
class RateLimiter {
  private readonly logger = new Logger('RateLimit');
  private lastFailureLogMs = 0;

  constructor(private readonly options: RateLimitOptions) {}

  async consume(
    subject: RateLimitSubject,
    limit: number,
    reply: HttpReply,
    label: 'principal' | 'tenant',
  ): Promise<void> {
    const nowMs = (this.options.now ?? (() => new Date()))().getTime();
    const windowStart = nowMs - (nowMs % RATE_LIMIT_WINDOW_MS);
    let count: number;
    try {
      // A little longer than the window, so a counter never outlives it by much.
      ({ count } = await this.options.counters.increment(
        rateLimitKey(subject, windowStart),
        RATE_LIMIT_WINDOW_MS + 5_000,
      ));
    } catch {
      if (nowMs - this.lastFailureLogMs >= RATE_LIMIT_WINDOW_MS) {
        this.lastFailureLogMs = nowMs;
        this.logger.warn({ limit: label }, 'Rate-limit counter unavailable; request allowed');
      }
      return;
    }
    if (count <= limit) return;
    const retryAfter = Math.max(1, Math.ceil((windowStart + RATE_LIMIT_WINDOW_MS - nowMs) / 1000));
    reply.header('Retry-After', String(retryAfter));
    this.logger.warn({ limit: label }, 'Request refused by the rate limit');
    throw new RateLimitedException();
  }
}

/** Per-principal limit, in front of the policy guard. */
@Injectable()
export class PrincipalRateLimitGuard implements CanActivate {
  private readonly limiter: RateLimiter;

  constructor(
    private readonly reflector: Reflector,
    @Inject(RATE_LIMIT_OPTIONS) private readonly options: RateLimitOptions,
  ) {
    this.limiter = new RateLimiter(options);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const audience = this.reflector.getAllAndOverride(RouteAudienceMetadata, targets);
    if (audience === 'public') return true;
    const http = context.switchToHttp();
    const request = http.getRequest<HttpRequest>();
    // A registrant (no person yet) is counted by its verified identity, so
    // one Keycloak user cannot flood the registration route (Milestone 1
    // task 2) or the first sign-in on GET /v1/me (task 37b (f)).
    // TODO(M1-12): the edge limit per source comes on top.
    if (audience === 'registration' || request.registrant !== undefined) {
      if (request.registrant === undefined) return true;
      await this.limiter.consume(
        {
          kind: 'registrant',
          id: registrantSubjectId(request.registrant.issuer, request.registrant.subject),
        },
        this.options.principalPerMinute,
        http.getResponse<HttpReply>(),
        'principal',
      );
      return true;
    }
    const principal = request.principal;
    // No principal means the sign-in guard did not run; the policy guard
    // refuses that request, so there is nothing to count here.
    if (principal === undefined) return true;
    const subject: RateLimitSubject =
      principal.kind === 'person'
        ? { kind: 'person', id: principal.personId }
        : { kind: 'service', id: principal.servicePrincipalId };
    await this.limiter.consume(
      subject,
      this.options.principalPerMinute,
      http.getResponse<HttpReply>(),
      'principal',
    );
    return true;
  }
}

/** Per-tenant limit, after the policy guard, on the tenant the request was allowed to act on. */
@Injectable()
export class TenantRateLimitGuard implements CanActivate {
  private readonly limiter: RateLimiter;

  constructor(
    private readonly reflector: Reflector,
    @Inject(RATE_LIMIT_OPTIONS) private readonly options: RateLimitOptions,
  ) {
    this.limiter = new RateLimiter(options);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const rule = this.reflector.getAllAndOverride(PermissionRuleMetadata, targets);
    const http = context.switchToHttp();
    const request = http.getRequest<HttpRequest>();
    // Only a request the policy guard authorized on a tenant object counts.
    if (rule?.kind !== 'permission' || rule.object.type !== 'tenant') return true;
    if (request.authorization === undefined) return true;
    const tenantId = selectObjectId(request, rule.object);
    if (tenantId === undefined) return true;
    await this.limiter.consume(
      { kind: 'tenant', id: tenantId },
      this.options.tenantPerMinute,
      http.getResponse<HttpReply>(),
      'tenant',
    );
    return true;
  }
}

/**
 * The per-principal guard (APP_GUARD). Import it after AuthModule and
 * before AuthzModule, so it runs between the sign-in and policy guards.
 */
@Module({})
export class PrincipalRateLimitModule {
  static forRoot(options: RateLimitOptions): DynamicModule {
    return {
      module: PrincipalRateLimitModule,
      providers: [
        { provide: RATE_LIMIT_OPTIONS, useValue: options },
        { provide: APP_GUARD, useClass: PrincipalRateLimitGuard },
      ],
    };
  }
}

/** The per-tenant guard (APP_GUARD). Import it after AuthzModule. */
@Module({})
export class TenantRateLimitModule {
  static forRoot(options: RateLimitOptions): DynamicModule {
    return {
      module: TenantRateLimitModule,
      providers: [
        { provide: RATE_LIMIT_OPTIONS, useValue: options },
        { provide: APP_GUARD, useClass: TenantRateLimitGuard },
      ],
    };
  }
}
