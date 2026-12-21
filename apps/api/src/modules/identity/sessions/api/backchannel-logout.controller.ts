import {
  BadRequestException,
  Body,
  Controller,
  Header,
  HttpCode,
  Inject,
  Logger,
  Post,
} from '@nestjs/common';
import { createZodDto } from 'nestjs-zod';
import * as z from 'zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  InvalidLogoutTokenError,
  LOGOUT_TOKEN_VERIFIER,
  PublicRoute,
  recordLogout,
  type DatabaseClients,
  type LogoutTokenVerifier,
} from '../../../../platform/index.js';

// Keycloak back-channel logout (OpenID Connect Back-Channel Logout 1.0;
// decision log 2026-12-17 and 2026-12-19; threat model IDN-4; Milestone 0
// task 14). Keycloak posts a signed logout token as the form field
// `logout_token` when a session ends; the API records the session on the
// denylist (or the subject's token cut-off) through core.record_idp_logout(),
// so that session's access tokens are refused on their next request instead
// of living out their 5 minutes.
//
// A public route: the caller is the identity provider, authenticated only by
// the token's signature (realm keys, issuer, audience = a web client, the
// back-channel logout event, no nonce, at most 2 minutes old; task 12
// verifier). Per the specification the answer is 200 on success and 400
// on any refusal, never cached. The realm's back-channel URL is set in a
// separate realm pull request that the owner reviews.

/** The form body Keycloak sends: exactly one field. */
export class BackchannelLogoutDto extends createZodDto(
  z.strictObject({ logout_token: z.string().min(1).max(8192) }),
) {}

/** A logout token is at most 8 KiB (task 12 verifier); the form adds the field name. */
const LOGOUT_BODY_LIMIT_BYTES = 16 * 1024;

/**
 * At most one refusal log line per minute (task 14 review N3): the route is
 * public, so a flood of bad tokens must not flood the log. The edge rate
 * limit for this path is part of Milestone 1 task 12 (WAF).
 */
const REFUSAL_LOG_INTERVAL_MS = 60_000;

@PublicRoute()
@Controller('auth')
export class BackchannelLogoutController {
  private readonly logger = new Logger('Auth');
  private lastRefusalLogMs = Number.NEGATIVE_INFINITY;
  private refusalsSinceLog = 0;

  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(LOGOUT_TOKEN_VERIFIER) private readonly verifier: LogoutTokenVerifier,
  ) {}

  @Post('backchannel-logout')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @BodyLimit(LOGOUT_BODY_LIMIT_BYTES, { formBody: true })
  @ApiRoute({ summary: 'Keycloak back-channel logout (signed logout token)', status: 200 })
  async logout(@Body() body: BackchannelLogoutDto): Promise<void> {
    let verified;
    try {
      verified = await this.verifier.verify(body.logout_token);
    } catch (error) {
      if (error instanceof InvalidLogoutTokenError) {
        // The reason is logged, never the token (IDN-4); at most once a
        // minute, with the count of refusals since the last line (N3).
        this.refusalsSinceLog += 1;
        const now = Date.now();
        if (now - this.lastRefusalLogMs >= REFUSAL_LOG_INTERVAL_MS) {
          this.logger.warn(
            { reason: error.reason, refusals: this.refusalsSinceLog },
            'Back-channel logout token refused',
          );
          this.lastRefusalLogMs = now;
          this.refusalsSinceLog = 0;
        }
        throw new BadRequestException({ code: 'logout.token_invalid' });
      }
      throw error;
    }
    await recordLogout(this.api.writer, verified);
  }
}
