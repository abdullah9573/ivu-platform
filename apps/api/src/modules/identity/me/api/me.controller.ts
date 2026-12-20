import { Controller, Get, Header, Inject } from '@nestjs/common';
import { MeResponseSchema, type MeResponse } from '@ivu/contracts';
import {
  API_DATABASE,
  ApiRoute,
  CurrentAuthorization,
  PERSONAL_DATA_KEY_STORE,
  SelfPermission,
  type DatabaseClients,
  type PersonalDataKeyStore,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { readOwnDisplayName } from '../application/display-name.js';
import { describeMe } from '../application/me.js';

/** Thrown when the policy guard left no caller context (a wiring bug, 500). */
class CallerContextMissingError extends Error {
  override readonly name = 'CallerContextMissingError';
}

/**
 * GET /v1/me: a person route with the self rule `core.self.read`, which
 * every signed-in, active person passes and which never reaches another
 * person (decision log 2026-12-18). Service tokens are refused by the
 * sign-in guard (person route, IDN-9).
 */
@Controller('me')
export class MeController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PERSONAL_DATA_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
  ) {}

  @Get()
  @SelfPermission('core.self.read')
  // The payload is per person and changes with their grants: never cached.
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The signed-in person: memberships and permissions per tenant',
    status: 200,
    response: MeResponseSchema,
    errors: [403, 503],
  })
  async me(
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<MeResponse> {
    const access = authorization?.access;
    if (access === undefined) throw new CallerContextMissingError('no caller context');
    const me = await describeMe(this.api.reader, access);
    // The caller's own name only (owner decision 2026-12-19, Q-11).
    return {
      ...me,
      displayName: await readOwnDisplayName(this.api.reader, this.keyStore, access.personId),
    };
  }
}
