import {
  Inject,
  Injectable,
  Logger,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { ProblemException } from '../http/problem.js';
import {
  InvalidServiceTokenError,
  ServiceTokenVerifier,
  SigningKeysUnavailableError,
  type VerifiedService,
} from './service-token-verifier.js';

/** A request after sign-in. */
export interface AuthenticatedRequest {
  headers: Record<string, string | string[] | undefined>;
  caller?: VerifiedService;
}

/**
 * Lets a request through only with a valid service token of an allowed
 * caller (SEC-01). A refusal is a plain 401 `unauthenticated`; the reason is
 * logged, never sent, and the token is never logged.
 */
@Injectable()
export class ServiceAuthGuard implements CanActivate {
  private readonly logger = new Logger('ServiceAuth');

  constructor(@Inject(ServiceTokenVerifier) private readonly verifier: ServiceTokenVerifier) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = request.headers.authorization;
    const match =
      typeof header === 'string' ? /^Bearer ([A-Za-z0-9._~+/-]+=*)$/.exec(header) : null;
    if (match === null) throw new ProblemException(401, 'unauthenticated');
    try {
      request.caller = await this.verifier.verify(match[1]!);
      return true;
    } catch (error) {
      if (error instanceof SigningKeysUnavailableError) {
        throw new ProblemException(503, 'auth_unavailable');
      }
      const reason = error instanceof InvalidServiceTokenError ? error.reason : 'unknown';
      this.logger.warn(`service token refused: ${reason}`);
      throw new ProblemException(401, 'unauthenticated');
    }
  }
}
