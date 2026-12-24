import {
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  Inject,
  Logger,
  Post,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  RegisteredPersonSchema,
  RegisterPersonRequestSchema,
  type RegisteredPerson,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentRegistrant,
  IDENTITY_STORE,
  KeyStoreError,
  assertPublicPathOpen,
  PERSONAL_DATA_KEY_STORE,
  RegistrationRoute,
  SelfPermission,
  type DatabaseClients,
  type IdentityStore,
  type PersonalDataKeyStore,
  type Registrant,
} from '../../../../platform/index.js';
import { SELF_REGISTRATION_ENABLED } from '../../identity-tokens.js';
import { UnverifiedEmailError } from '../application/persons.js';
import { InvalidEmailError, registerSelf } from '../application/self-registration.js';

// POST /v1/registrations (Milestone 1 task 2; threat model IDN-3, IDN-9;
// owner decision 2026-12-18: public registration only after the CAPTCHA and
// the registration rate limit). A person who signed up in Keycloak through
// the applicant client creates their own person record:
//
// - only a token of a registration client (`ivu-applicant`) reaches it; a
//   staff-portal token gets 403 and a service token 401 (sign-in guard);
// - the email is the token's `email` claim with `email_verified` true,
//   never the body (the strict contract refuses an `email` field with 400);
// - a repeated call returns the same person (one identity, one person);
// - closed (403 `identity.registration_closed`) unless the configuration
//   opens it; production cannot open it until Milestone 1 task 12.

/** Body of POST /v1/registrations. */
export class RegisterPersonDto extends createZodDto(RegisterPersonRequestSchema) {}

/** Two short names (API-4). */
const REGISTER_BODY_LIMIT_BYTES = 2 * 1024;

/** Thrown when the route runs without the guard's registrant (a wiring bug, 500). */
class RegistrantMissingError extends Error {
  override readonly name = 'RegistrantMissingError';
}

/** The self-registration route. */
@Controller('registrations')
export class RegistrationController {
  private readonly logger = new Logger('Identity');

  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PERSONAL_DATA_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
    @Inject(IDENTITY_STORE) private readonly identities: IdentityStore,
    @Inject(SELF_REGISTRATION_ENABLED) private readonly enabled: boolean,
  ) {}

  @Post()
  @HttpCode(201)
  @RegistrationRoute()
  @SelfPermission('core.self.register')
  @Header('Cache-Control', 'no-store')
  @BodyLimit(REGISTER_BODY_LIMIT_BYTES)
  @ApiRoute({
    summary: 'Register the signed-in applicant as a person (email from the verified token only)',
    status: 201,
    response: RegisteredPersonSchema,
    errors: [403, 422, 503],
  })
  async register(
    @Body() body: RegisterPersonDto,
    @CurrentRegistrant() registrant: Registrant | undefined,
  ): Promise<RegisteredPerson> {
    assertPublicPathOpen(this.enabled, 'identity.registration_closed');
    if (registrant === undefined) throw new RegistrantMissingError('no registrant');
    try {
      const registered = await registerSelf(this.api.writer, this.keyStore, this.identities, {
        registrant,
        givenName: body.givenName,
        familyName: body.familyName,
      });
      return { personId: registered.personId };
    } catch (error) {
      if (error instanceof UnverifiedEmailError) {
        throw new ForbiddenException({ code: 'identity.email_not_verified' });
      }
      // The token's email is not canonical or not an address (review S1; no value logged).
      if (error instanceof InvalidEmailError) {
        throw new UnprocessableEntityException({ code: 'identity.email_invalid' });
      }
      if (error instanceof KeyStoreError) {
        this.logger.error({ code: error.message }, 'Key store unavailable; registration refused');
        throw new ServiceUnavailableException();
      }
      throw error;
    }
  }
}
