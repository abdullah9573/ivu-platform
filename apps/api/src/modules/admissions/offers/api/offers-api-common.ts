import {
  ApplicationParamsSchema,
  ConditionWaiverParamsSchema,
  DecideApplicationRequestSchema,
  DecideConditionWaiverRequestSchema,
  DecideAppealRequestSchema,
  DecideOfferConditionRequestSchema,
  DecisionAppealParamsSchema,
  FileAppealRequestSchema,
  IssueOfferRequestSchema,
  ListConditionWaiversQuerySchema,
  ListDecisionAppealsQuerySchema,
  OwnOfferParamsSchema,
  RequestConditionWaiverRequestSchema,
  RespondToOfferRequestSchema,
  TenantApplicationParamsSchema,
  TenantOfferConditionParamsSchema,
  TenantOfferParamsSchema,
  WithdrawOfferRequestSchema,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';

// The DTOs and shared constants of the offer routes (Milestone 1 tasks 27
// and 27b), split from offers.controller.ts so each controller file stays
// small; hq-offers.controller.ts holds HQ's appeal and waiver routes.

/** Path of one application of a tenant. */
export class OffersTenantParamsDto extends createZodDto(TenantApplicationParamsSchema) {}
/** Path of one offer of a tenant's application. */
export class TenantOfferParamsDto extends createZodDto(TenantOfferParamsSchema) {}
/** Path of one condition of a tenant's application's offer. */
export class TenantOfferConditionParamsDto extends createZodDto(TenantOfferConditionParamsSchema) {}
/** Path of the applicant's application. */
export class OwnApplicationParamsDto extends createZodDto(ApplicationParamsSchema) {}
/** Path of one offer of the applicant's application. */
export class OwnOfferParamsDto extends createZodDto(OwnOfferParamsSchema) {}
/** Path of one appeal (HQ). */
export class DecisionAppealParamsDto extends createZodDto(DecisionAppealParamsSchema) {}
/** Path of one application (HQ). */
export class OffersHqParamsDto extends createZodDto(ApplicationParamsSchema) {}
/** Body of POST .../decisions. */
export class DecideApplicationDto extends createZodDto(DecideApplicationRequestSchema) {}
/** Body of POST .../offers. */
export class IssueOfferDto extends createZodDto(IssueOfferRequestSchema) {}
/** Body of POST .../offers/{offerId}/withdrawal. */
export class WithdrawOfferDto extends createZodDto(WithdrawOfferRequestSchema) {}
/** Body of POST .../conditions/{conditionId}/decision. */
export class DecideOfferConditionDto extends createZodDto(DecideOfferConditionRequestSchema) {}
/** Body of POST /v1/me/applications/{id}/offers/{offerId}/response. */
export class RespondToOfferDto extends createZodDto(RespondToOfferRequestSchema) {}
/** Body of POST /v1/me/applications/{id}/appeals. */
export class FileAppealDto extends createZodDto(FileAppealRequestSchema) {}
/** Body of POST /v1/decision-appeals/{appealId}/decision. */
export class DecideAppealDto extends createZodDto(DecideAppealRequestSchema) {}
/** Query of the HQ appeal queue. */
export class ListDecisionAppealsQueryDto extends createZodDto(ListDecisionAppealsQuerySchema) {}
/** Body of POST .../conditions/{conditionId}/waiver-requests. */
export class RequestConditionWaiverDto extends createZodDto(RequestConditionWaiverRequestSchema) {}
/** Path of one condition waiver (HQ). */
export class ConditionWaiverParamsDto extends createZodDto(ConditionWaiverParamsSchema) {}
/** Body of POST /v1/condition-waivers/{waiverId}/decision. */
export class DecideConditionWaiverDto extends createZodDto(DecideConditionWaiverRequestSchema) {}
/** Query of the HQ waiver queue. */
export class ListConditionWaiversQueryDto extends createZodDto(ListConditionWaiversQuerySchema) {}

/** The handling tenant the path names. */
export const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** The largest body an offer route accepts. */
export const SMALL_BODY_BYTES = 512;
/** The problem statuses of an offer write. */
export const WRITE_ERRORS = [403, 404, 409, 422, 503] as const;

/** Thrown when a route runs without the guard's results (a wiring bug, 500). */
export class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}
