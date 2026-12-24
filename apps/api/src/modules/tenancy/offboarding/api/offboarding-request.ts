import {
  OffboardingExportFileQuerySchema,
  OffboardingExportParamsSchema,
  OffboardingParamsSchema,
  OffboardingStepRequestSchema,
  RequestOffboardingExportRequestSchema,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import type {
  IdempotencyRequest,
  Principal,
  RequestAuthorization,
} from '../../../../platform/index.js';
import type { OffboardingCaller, OffboardingWrite } from '../application/offboarding-access.js';
import type { RecipientCaller } from '../application/export-recipient.js';

// The request shapes and server-side callers of the offboarding routes
// (offboarding.controller.ts, offboarding-export.controller.ts).

/** Path of the offboarding routes of one franchise. */
export class OffboardingParamsDto extends createZodDto(OffboardingParamsSchema) {}
/** Body of a step route (empty). */
export class OffboardingStepDto extends createZodDto(OffboardingStepRequestSchema) {}
/** Body of POST .../offboarding/export. */
export class RequestOffboardingExportDto extends createZodDto(
  RequestOffboardingExportRequestSchema,
) {}
/** Path of the recipient's routes. */
export class OffboardingExportParamsDto extends createZodDto(OffboardingExportParamsSchema) {}
/** Query of the recipient's download. */
export class OffboardingExportFileQueryDto extends createZodDto(OffboardingExportFileQuerySchema) {}

/** A guard or interceptor result is missing: a wiring bug, never a client error. */
export class GuardResultMissingError extends Error {
  constructor(what: string) {
    super(`offboarding route without ${what}`);
    this.name = 'GuardResultMissingError';
  }
}

/** The HQ caller from the guards' results. */
export function callerOf(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): OffboardingCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('a person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('a caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

/** An HQ write from the guards' and the interceptor's results. */
export function writeOf(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
  idempotency: IdempotencyRequest | undefined,
  tenantId: string,
): OffboardingWrite {
  if (idempotency === undefined) throw new GuardResultMissingError('an idempotency request');
  return { caller: callerOf(principal, authorization), tenantId, idempotency };
}

/** The export's recipient from the guard's result. */
export function recipientOf(principal: Principal | undefined): RecipientCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('a person principal');
  return { personId: principal.personId };
}

/** The franchise the path names, for the permission guard. */
export const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** Body limit of the step routes. */
export const SMALL_BODY_BYTES = 256;
/** Body limit of the export request. */
export const EXPORT_BODY_BYTES = 1024;
