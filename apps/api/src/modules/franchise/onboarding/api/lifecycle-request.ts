import {
  FranchiseChangeParamsSchema,
  FranchiseParamsSchema,
  LifecycleStepRequestSchema,
  RejectTenantStatusChangeRequestSchema,
  ReviewSuspensionRequestSchema,
  type TenantStatusChange,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import { idempotentResponse, type IdempotentResponse } from '../../../../platform/index.js';
import type { LifecycleOutcome } from '../../../tenancy/index.js';

// The request shapes and helpers of the franchise lifecycle routes
// (franchise-lifecycle.controller.ts, franchise-ending.controller.ts).

/** Path of the lifecycle routes. */
export class FranchiseParamsDto extends createZodDto(FranchiseParamsSchema) {}
/** Path of one change. */
export class FranchiseChangeParamsDto extends createZodDto(FranchiseChangeParamsSchema) {}
/** Body of a lifecycle step. */
export class LifecycleStepDto extends createZodDto(LifecycleStepRequestSchema) {}
/** Body of a rejection. */
export class RejectLifecycleChangeDto extends createZodDto(RejectTenantStatusChangeRequestSchema) {}
/** Body of a suspension review. */
export class ReviewSuspensionDto extends createZodDto(ReviewSuspensionRequestSchema) {}

/** The franchise the path names, for the permission guard. */
export const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** Body limit of the lifecycle steps. */
export const SMALL_BODY_BYTES = 2048;

/** The idempotent answer of a lifecycle step. */
export function respond(outcome: LifecycleOutcome): IdempotentResponse<TenantStatusChange> {
  return idempotentResponse(outcome.outcome, outcome.change);
}
