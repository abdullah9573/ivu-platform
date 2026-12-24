import {
  Controller,
  ForbiddenException,
  Get,
  Header,
  Inject,
  Logger,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { MeResponseSchema, type MeResponse } from '@ivu/contracts';
import {
  API_DATABASE,
  ApiRoute,
  CurrentAuthorization,
  CurrentPrincipal,
  CurrentRegistrant,
  FirstSignInRoute,
  IDENTITY_STORE,
  KeyStoreError,
  PERSONAL_DATA_KEY_STORE,
  SelfPermission,
  type DatabaseClients,
  type IdentityStore,
  type PersonalDataKeyStore,
  type Principal,
  type Registrant,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import {
  APPLICANT_CLIENT_IDS,
  SELF_REGISTRATION_ENABLED,
  STUDENT_RECORD_CHECK,
  type StudentRecordCheck,
} from '../../identity-tokens.js';
import {
  FirstSignInSessionEndedError,
  registerOnFirstSignIn,
} from '../../persons/application/first-sign-in.js';
import { UnverifiedEmailError } from '../../persons/application/persons.js';
import { InvalidEmailError } from '../../persons/application/self-registration.js';
import { readOwnDisplayName } from '../application/display-name.js';
import { describeMe } from '../application/me.js';
import { readSelfPermissions, selfRolesOf } from '../application/self-roles.js';

/** The part of the reply the route uses: one header. */
interface ChallengeReply {
  header(name: string, value: string): unknown;
}

/** Thrown when the policy guard left no caller context (a wiring bug, 500). */
class CallerContextMissingError extends Error {
  override readonly name = 'CallerContextMissingError';
}

/**
 * GET /v1/me: a person route with the self rule `core.self.read`, which
 * every signed-in, active person passes and which never reaches another
 * person (decision log 2026-12-18). Service tokens are refused by the
 * sign-in guard (person route, IDN-9).
 *
 * It is also the first sign-in of an applicant (Milestone 1 task 37b (f),
 * Decisions 49): an applicant-client identity without an account arrives as
 * a registrant. With the name claims of the Keycloak sign-up form its person
 * is created (task 2's path) and the answer is the new person's /v1/me;
 * without them nothing is created and the answer is 403
 * `identity.registration_required`, so the web app opens /register.
 */
@Controller('me')
export class MeController {
  private readonly logger = new Logger('Identity');

  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PERSONAL_DATA_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
    @Inject(IDENTITY_STORE) private readonly identities: IdentityStore,
    @Inject(SELF_REGISTRATION_ENABLED) private readonly registrationEnabled: boolean,
    @Inject(APPLICANT_CLIENT_IDS) private readonly applicantClientIds: readonly string[],
    @Inject(STUDENT_RECORD_CHECK) private readonly isStudent: StudentRecordCheck,
  ) {}

  @Get()
  @SelfPermission('core.self.read')
  @FirstSignInRoute()
  // The payload is per person and changes with their grants: never cached.
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The signed-in person: memberships, permissions per tenant and self-scope codes',
    status: 200,
    response: MeResponseSchema,
    errors: [403, 422, 503],
  })
  async me(
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentRegistrant() registrant: Registrant | undefined,
    // Only to set the RFC 6750 challenge on a 401, as the sign-in guard does.
    @Res({ passthrough: true }) reply?: ChallengeReply,
  ): Promise<MeResponse> {
    if (principal === undefined && registrant !== undefined) {
      return this.firstSignIn(registrant, reply);
    }
    const access = authorization?.access;
    if (access === undefined || principal?.kind !== 'person') {
      throw new CallerContextMissingError('no caller context');
    }
    const selfPermissions = await readSelfPermissions(
      this.api.reader,
      access.personId,
      selfRolesOf({
        clientId: principal.clientId,
        applicantClientIds: this.applicantClientIds,
        isStudent: await this.isStudent(this.api.reader, access.personId),
      }),
    );
    const me = await describeMe(this.api.reader, access, selfPermissions);
    // The caller's own name only (owner decision 2026-12-19, Q-11).
    return {
      ...me,
      displayName: await readOwnDisplayName(this.api.reader, this.keyStore, access.personId),
    };
  }

  /**
   * The first sign-in (task 37b (f)). The new person has no membership and
   * no grant: only the self-scope codes of the client they signed in
   * through (the applicant role).
   */
  private async firstSignIn(
    registrant: Registrant,
    reply: ChallengeReply | undefined,
  ): Promise<MeResponse> {
    // Closed like POST /v1/registrations until task 12 opens it.
    if (!this.registrationEnabled) {
      throw new ForbiddenException({ code: 'identity.registration_closed' });
    }
    let outcome;
    try {
      outcome = await registerOnFirstSignIn(
        this.api.writer,
        this.keyStore,
        this.identities,
        registrant,
      );
    } catch (error) {
      // Logged out after the guard's check: the same answer as the guard's.
      if (error instanceof FirstSignInSessionEndedError) {
        reply?.header('WWW-Authenticate', 'Bearer realm="ivu", error="invalid_token"');
        throw new UnauthorizedException();
      }
      if (error instanceof UnverifiedEmailError) {
        throw new ForbiddenException({ code: 'identity.email_not_verified' });
      }
      if (error instanceof InvalidEmailError) {
        throw new UnprocessableEntityException({ code: 'identity.email_invalid' });
      }
      if (error instanceof KeyStoreError) {
        this.logger.error({ code: error.message }, 'Key store unavailable; first sign-in refused');
        throw new ServiceUnavailableException();
      }
      throw error;
    }
    if (outcome.kind === 'registration_required') {
      throw new ForbiddenException({ code: 'identity.registration_required' });
    }
    const { personId } = outcome;
    return {
      personId,
      displayName: await readOwnDisplayName(this.api.writer, this.keyStore, personId),
      memberships: [],
      access: [],
      selfPermissions: await readSelfPermissions(
        this.api.writer,
        personId,
        selfRolesOf({ clientId: registrant.clientId, applicantClientIds: this.applicantClientIds }),
      ),
    };
  }
}
