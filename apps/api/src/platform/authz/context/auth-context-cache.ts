import { createHmac, timingSafeEqual } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { PersonPrincipal } from '../../auth/principal.js';
import { principalCacheKey } from '../../cache/cache-keys.js';
import type { CacheStore } from '../../cache/cache-store.js';
import type { CallerAccess } from '../caller-access.js';

// The signed auth-context cache (database design D16; data model 4.2, 4.3
// layer 1; threat model VK-1, VK-3, FGA-3, TOP-2, TOP-5; Milestone 0 task
// 13).
//
// Whoever can write to Valkey could otherwise give a session any tenant
// scope, and RLS would not stop it, because the context feeds SET LOCAL. So
// each entry is signed with an API-only key (HMAC-SHA-256) over the whole
// payload: principal, session ID, scope, grants and expiry. Every read
// verifies the signature, the principal and session of this request and the
// expiry; anything else is treated as tampering: logged, discarded and
// reloaded from the database.
//
// An entry lives min(60 s, earliest valid_to of the loaded memberships and
// grants), so an expired grant is gone at its end and a revoked grant within
// 60 seconds (the accepted revocation target, D16, TEN-04).

/** The longest an auth context may be cached (D16: revocation within 60 s). */
export const MAX_CONTEXT_TTL_MS = 60_000;

/** Domain separation for the signature, so no other HMAC use can be replayed here. */
const SIGNATURE_DOMAIN = 'ivu.authz-context.v2\n';

/** Payload version: 2 since grants carry their role's permissions (task 13 review R2-N2). */
const PAYLOAD_VERSION = 2;

interface Payload {
  readonly v: typeof PAYLOAD_VERSION;
  readonly personId: string;
  readonly sessionId: string;
  readonly expiresAt: number;
  readonly access: SerializedAccess;
}

interface SerializedAccess {
  readonly personId: string;
  readonly memberships: readonly {
    readonly tenantId: string;
    readonly membershipId: string;
    readonly kind: string;
    readonly validTo: number | null;
  }[];
  readonly grants: readonly {
    readonly id: string;
    readonly tenantId: string;
    readonly scopeObjectId: string | null;
    readonly kind: CallerAccess['grants'][number]['kind'];
    readonly status: CallerAccess['grants'][number]['status'];
    readonly revokedAt: number | null;
    readonly validFrom: number;
    readonly validTo: number | null;
    readonly role: CallerAccess['grants'][number]['role'];
  }[];
  readonly tenantIds: readonly string[];
  readonly validUntil: number | null;
}

function serialize(access: CallerAccess): SerializedAccess {
  const ms = (date: Date | null): number | null => (date === null ? null : date.getTime());
  return {
    personId: access.personId,
    memberships: access.memberships.map((m) => ({
      tenantId: m.tenantId,
      membershipId: m.membershipId,
      kind: m.kind,
      validTo: ms(m.validTo),
    })),
    grants: access.grants.map((g) => ({
      id: g.id,
      tenantId: g.tenantId,
      scopeObjectId: g.scopeObjectId,
      kind: g.kind,
      status: g.status,
      revokedAt: ms(g.revokedAt),
      validFrom: g.validFrom.getTime(),
      validTo: ms(g.validTo),
      role: { ...g.role },
    })),
    tenantIds: [...access.tenantIds],
    validUntil: ms(access.validUntil),
  };
}

function deserialize(access: SerializedAccess): CallerAccess {
  const date = (value: number | null): Date | null => (value === null ? null : new Date(value));
  return {
    personId: access.personId,
    memberships: access.memberships.map((m) => ({ ...m, validTo: date(m.validTo) })),
    grants: access.grants.map((g) => ({
      ...g,
      revokedAt: date(g.revokedAt),
      validFrom: new Date(g.validFrom),
      validTo: date(g.validTo),
    })),
    tenantIds: access.tenantIds,
    validUntil: date(access.validUntil),
  };
}

/** Why a cached entry was not used. */
export type ContextRejection = 'malformed' | 'bad_signature' | 'wrong_principal' | 'expired';

/** Options of the cache. */
export interface AuthContextCacheOptions {
  readonly cache: CacheStore;
  /** Loads the context from the database (loadCallerAccess on the app_api writer). */
  readonly load: (personId: string) => Promise<CallerAccess>;
  /** The API-only HMAC key (AUTHZ_CONTEXT_SIGNING_KEY), at least 32 bytes. */
  readonly signingKey: Buffer;
  readonly now?: () => Date;
  /** Called when an entry is refused; defaults to a warning log. */
  readonly onRejected?: (reason: ContextRejection) => void;
}

/** Thrown when the signing key is too short. */
export class AuthContextKeyError extends Error {
  override readonly name = 'AuthContextKeyError';
}

/** The caller's server-side context, cached and signed (VK-1). */
export class AuthContextCache {
  private readonly logger = new Logger('Authz');
  private readonly now: () => Date;

  constructor(private readonly options: AuthContextCacheOptions) {
    if (options.signingKey.length < 32) {
      throw new AuthContextKeyError('the auth-context signing key must be at least 32 bytes');
    }
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Drops the cached context of this person and session, so the next
   * request loads it from the database (task 14: after the caller created a
   * tenant, it is in their scope at once). A failure only means the entry
   * lives out its lifetime (at most 60 s); it is logged, never thrown.
   */
  async forget(principal: PersonPrincipal): Promise<void> {
    try {
      await this.options.cache.delete(principalCacheKey(principal, 'authz-context-v2'));
    } catch (error) {
      this.logger.warn(
        { err: error },
        'Auth-context cache delete failed; the entry expires by itself',
      );
    }
  }

  /**
   * The context of this verified person and session: from the cache when a
   * valid, signed, unexpired entry for exactly this principal exists,
   * otherwise from the database (and cached again).
   */
  async load(principal: PersonPrincipal): Promise<CallerAccess> {
    const key = principalCacheKey(principal, 'authz-context-v2');
    let raw: string | null = null;
    try {
      raw = await this.options.cache.get(key);
    } catch (error) {
      // The cache is never the source of truth: on failure, load.
      this.logger.warn({ err: error }, 'Auth-context cache read failed; loading from the database');
    }
    if (raw !== null) {
      const verified = this.verify(raw, principal);
      if ('access' in verified) return verified.access;
      this.rejected(verified.rejected);
    }

    const access = await this.options.load(principal.personId);
    const now = this.now().getTime();
    const end = access.validUntil?.getTime() ?? Number.POSITIVE_INFINITY;
    const expiresAt = Math.min(now + MAX_CONTEXT_TTL_MS, end);
    if (expiresAt > now) {
      try {
        await this.options.cache.set(key, this.sign(principal, access, expiresAt), expiresAt - now);
      } catch (error) {
        this.logger.warn({ err: error }, 'Auth-context cache write failed');
      }
    }
    return access;
  }

  /** The signed entry (exported for tests that tamper with it). */
  sign(principal: PersonPrincipal, access: CallerAccess, expiresAt: number): string {
    const payload: Payload = {
      v: PAYLOAD_VERSION,
      personId: principal.personId,
      sessionId: principal.sessionId,
      expiresAt,
      access: serialize(access),
    };
    const body = JSON.stringify(payload);
    return `${this.mac(body)}.${Buffer.from(body, 'utf8').toString('base64url')}`;
  }

  private mac(body: string): string {
    return createHmac('sha256', this.options.signingKey)
      .update(SIGNATURE_DOMAIN)
      .update(body, 'utf8')
      .digest('base64url');
  }

  private verify(
    raw: string,
    principal: PersonPrincipal,
  ): { readonly access: CallerAccess } | { readonly rejected: ContextRejection } {
    const dot = raw.indexOf('.');
    if (dot <= 0) return { rejected: 'malformed' };
    const signature = Buffer.from(raw.slice(0, dot), 'utf8');
    const body = Buffer.from(raw.slice(dot + 1), 'base64url').toString('utf8');
    const expected = Buffer.from(this.mac(body), 'utf8');
    if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
      return { rejected: 'bad_signature' };
    }
    let payload: Payload;
    try {
      payload = JSON.parse(body) as Payload;
    } catch {
      return { rejected: 'malformed' };
    }
    if (
      payload.v !== PAYLOAD_VERSION ||
      typeof payload.expiresAt !== 'number' ||
      !Array.isArray(payload.access?.grants) ||
      // The guard filters grants by these: a missing list must never pass.
      !payload.access.grants.every(
        (grant) =>
          Array.isArray(grant.role?.permissions) &&
          (grant.role.permissions as unknown[]).every((code) => typeof code === 'string'),
      )
    ) {
      return { rejected: 'malformed' };
    }
    // A valid entry of another person or session is still the wrong entry.
    if (
      payload.personId !== principal.personId ||
      payload.sessionId !== principal.sessionId ||
      payload.access.personId !== principal.personId
    ) {
      return { rejected: 'wrong_principal' };
    }
    if (payload.expiresAt <= this.now().getTime()) return { rejected: 'expired' };
    return { access: deserialize(payload.access) };
  }

  private rejected(reason: ContextRejection): void {
    if (this.options.onRejected !== undefined) this.options.onRejected(reason);
    else if (reason !== 'expired') {
      this.logger.warn({ reason }, 'Cached auth context refused; reloaded from the database');
    }
  }
}
