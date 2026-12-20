import {
  Body,
  Controller,
  Header,
  HttpCode,
  Inject,
  NotFoundException,
  Post,
} from '@nestjs/common';
import {
  AcceptedInvitationSchema,
  AcceptInvitationRequestSchema,
  type AcceptedInvitation,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  SelfPermission,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
} from '../../../../platform/index.js';
import {
  IDENTITY_FORGET_CALLER_CONTEXT,
  type ForgetIdentityCallerContext,
} from '../../identity-tokens.js';
import { acceptInvitationForSelf } from '../application/invitation-acceptance.js';
import { InvitationError } from '../application/memberships.js';

// POST /v1/invitations/accept (Milestone 1 task 2; threat model IDN-12,
// TOP-3; review N1). The signed-in person accepts a staff invitation sent to
// their own verified email:
//
// - POST only, the token in the body: never in a URL, so it cannot reach a
//   browser history, a proxy log or a Referer header; the answer carries
//   `Referrer-Policy: no-referrer` and `Cache-Control: no-store`;
// - an invalid, expired, used or revoked token and a token held by another
//   person get the same 404 `identity.invitation_invalid` (the wrong-person
//   attempt is audited as `core.invitation.refused`);
// - an Idempotency-Key is required: a retry returns the same membership.
// The request body is never logged (request logs hold the route pattern and
// allow-listed headers only; a `token` key is redacted anywhere).

/** Body of POST /v1/invitations/accept. */
export class AcceptInvitationDto extends createZodDto(AcceptInvitationRequestSchema) {}

/** One token (API-4). */
const ACCEPT_BODY_LIMIT_BYTES = 1024;

/** Thrown when the route runs without what the guards must have set (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The invitation acceptance route. */
@Controller('invitations')
export class InvitationAcceptanceController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(IDENTITY_FORGET_CALLER_CONTEXT)
    private readonly forgetCallerContext: ForgetIdentityCallerContext,
  ) {}

  @Post('accept')
  @HttpCode(201)
  @Idempotent()
  @SelfPermission('core.self.accept_invitation')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @BodyLimit(ACCEPT_BODY_LIMIT_BYTES)
  @ApiRoute({
    summary: 'Accept a staff invitation sent to the signed-in person (token in the body only)',
    status: 201,
    response: AcceptedInvitationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async accept(
    @Body() body: AcceptInvitationDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<AcceptedInvitation>> {
    if (principal?.kind !== 'person' || idempotency === undefined) {
      throw new GuardResultMissingError('no person principal or idempotency request');
    }
    let acceptance;
    try {
      acceptance = await acceptInvitationForSelf(this.api.writer, {
        personId: principal.personId,
        token: body.token,
        idempotency,
      });
    } catch (error) {
      if (error instanceof InvitationError) {
        throw new NotFoundException({ code: 'identity.invitation_invalid' });
      }
      throw error;
    }
    // The new membership joins the person's scope on their next request.
    if (!acceptance.outcome.replayed) await this.forgetCallerContext(principal);
    return idempotentResponse(acceptance.outcome, acceptance.accepted);
  }
}
