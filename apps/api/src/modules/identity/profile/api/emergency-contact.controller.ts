import { Body, Controller, Get, Header, Inject, Put } from '@nestjs/common';
import {
  OwnEmergencyContactSchema,
  SetEmergencyContactRequestSchema,
  type OwnEmergencyContact,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  PERSONAL_DATA_KEY_STORE,
  SelfPermission,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type PersonalDataKeyStore,
  type Principal,
} from '../../../../platform/index.js';
import {
  readOwnEmergencyContact,
  setOwnEmergencyContact,
} from '../application/emergency-contact.js';

// The signed-in person's own emergency contact (Milestone 1 task 28;
// CMS-SIS-01 "emergency contact with scoped access"). Person routes with the
// self rule `sis.record.read_own`, the student's own-record code (owner
// decision 2026-12-21 on PR #55: no separate permission code); the path
// names no person, so the only record
// either can reach is the caller's own (self policies and the definer's
// check in the database). The strict body takes the contact and the row
// version only: no email (IDN-12) or any other field. Responses are per
// person and never cached; the change takes an Idempotency-Key (SRS §19).

/** Body of PUT /v1/me/emergency-contact. */
export class SetEmergencyContactDto extends createZodDto(SetEmergencyContactRequestSchema) {}

/** Thrown when the guards left no person or idempotency request (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

function personOf(principal: Principal | undefined): string {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  return principal.personId;
}

const CONTACT_BODY_BYTES = 2048;

/** The person's own emergency contact. */
@Controller('me')
export class EmergencyContactController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PERSONAL_DATA_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
  ) {}

  @Get('emergency-contact')
  @SelfPermission('sis.record.read_own')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The signed-in person's own emergency contact and its row version",
    status: 200,
    response: OwnEmergencyContactSchema,
    errors: [403, 404, 503],
  })
  async read(@CurrentPrincipal() principal: Principal | undefined): Promise<OwnEmergencyContact> {
    return readOwnEmergencyContact(this.api.writer, this.keyStore, personOf(principal));
  }

  @Put('emergency-contact')
  @Idempotent()
  @BodyLimit(CONTACT_BODY_BYTES)
  @SelfPermission('sis.record.read_own')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "Set or clear the signed-in person's own emergency contact (never the email)",
    status: 200,
    response: OwnEmergencyContactSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async set(
    @Body() body: SetEmergencyContactDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<OwnEmergencyContact>> {
    if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
    const { outcome, value } = await setOwnEmergencyContact(
      this.api.writer,
      this.keyStore,
      {
        personId: personOf(principal),
        idempotency,
      },
      body,
    );
    return idempotentResponse(outcome, value);
  }
}
