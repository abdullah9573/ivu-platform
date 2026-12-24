import { NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { auditRoute } from '../../shared/application/admissions-common.js';
import {
  auditOffer,
  selfContext,
  tenantContext,
  type ApplicantOfferWrite,
  type ApplicantOffersOutcome,
  type AuditTarget,
  type OfferClock,
  type StaffOffersOutcome,
  type TenantOfferWrite,
} from './offer-access.js';
import { offerProblem } from './offer-errors.js';
import { applicationFacts } from './offer-rows.js';
import { applicantViewIn, staffViewIn } from './offer-views.js';

// The shared shape of every offer write (Milestone 1 tasks 27 and 27b): one
// idempotent transaction around one definer, with its audit event, then the
// view as it now stands.

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw offerProblem(error);
  }
}

/** Runs one step idempotently with its audit event; returns the outcome. */
export async function idempotentStep(
  db: Database,
  context: TransactionContext,
  input: {
    readonly keyTenantId: string;
    readonly personId: string;
    readonly idempotency: IdempotencyRequest;
    readonly auditTenantId: string;
    readonly applicationId: string;
    /** The audit action, or a function that reads it after the step (an appeal's first approval). */
    readonly action: string | ((tx: ContextTransaction) => Promise<string>);
    readonly reasonCode?: string;
    /** Runs first in the transaction, for example the path's tenant check. */
    readonly before?: (tx: ContextTransaction) => Promise<void>;
    /** The audit target from the step's result id, when it is not the application. */
    readonly auditTarget?: (id: string) => AuditTarget;
  },
  step: (tx: ContextTransaction) => Promise<string>,
): Promise<IdempotentOutcome<string>> {
  return mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...input.idempotency, tenantId: input.keyTenantId, principalId: input.personId },
      async (tx) => {
        await input.before?.(tx);
        const id = await step(tx);
        await auditOffer(tx, {
          tenantId: input.auditTenantId,
          actor: { type: 'person', id: input.personId },
          action: typeof input.action === 'string' ? input.action : await input.action(tx),
          applicationId: input.applicationId,
          route: auditRoute(input.idempotency),
          ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
          ...(input.auditTarget === undefined ? {} : { target: input.auditTarget(id) }),
        });
        return {
          result: { statusCode: 200, resourceType: 'admissions.application', resourceId: id },
          value: id,
        };
      },
      { keySchema: 'admissions' },
    ),
  );
}

/** Runs a definer that returns one id. */
export async function selectId(
  tx: ContextTransaction,
  query: ReturnType<typeof sql>,
): Promise<string> {
  const result = await tx.execute<{ id: string }>(query);
  const id = result.rows[0]?.id;
  if (id === undefined) throw new Error('admissions.step_result_invalid');
  return id;
}

/** The offer belongs to the application in the path, as the caller's RLS shows it (404 otherwise). */
export async function assertOfferOf(
  tx: ContextTransaction,
  applicationId: string,
  offerId: string,
): Promise<void> {
  const found = await tx.execute<{ found: boolean }>(
    sql`SELECT EXISTS (SELECT 1 FROM admissions.offers o
                        WHERE o.id = ${offerId}::uuid
                          AND o.application_id = ${applicationId}::uuid) AS found`,
  );
  if (found.rows[0]?.found !== true) throw new NotFoundException();
}

/** The condition belongs to the offer and application in the path, as the caller's RLS shows it (404 otherwise). */
export async function assertConditionOf(
  tx: ContextTransaction,
  applicationId: string,
  offerId: string,
  conditionId: string,
): Promise<void> {
  const found = await tx.execute<{ found: boolean }>(
    sql`SELECT EXISTS (SELECT 1 FROM admissions.offer_conditions c
                         JOIN admissions.offers o ON o.id = c.offer_id
                        WHERE c.id = ${conditionId}::uuid AND o.id = ${offerId}::uuid
                          AND o.application_id = ${applicationId}::uuid) AS found`,
  );
  if (found.rows[0]?.found !== true) throw new NotFoundException();
}

/** One counsellor step on an application the path's tenant handles, then the staff view. */
export async function counsellorStep(
  db: Database,
  write: TenantOfferWrite,
  applicationId: string,
  action: string,
  reasonCode: string | undefined,
  step: (tx: ContextTransaction) => Promise<string>,
  context: TransactionContext = tenantContext(write.caller, write.tenantId),
  auditTarget?: (id: string) => AuditTarget,
): Promise<StaffOffersOutcome> {
  const outcome = await idempotentStep(
    db,
    context,
    {
      keyTenantId: write.tenantId,
      personId: write.caller.personId,
      idempotency: write.idempotency,
      auditTenantId: write.tenantId,
      applicationId,
      action,
      ...(reasonCode === undefined ? {} : { reasonCode }),
      // The path's tenant must be the handling tenant (404 otherwise).
      before: async (tx) => {
        await applicationFacts(tx, applicationId, { handlingTenantId: write.tenantId });
      },
      ...(auditTarget === undefined ? {} : { auditTarget }),
    },
    step,
  );
  const view = await withTransactionContext(db, context, (tx) =>
    staffViewIn(tx, 'counsellor', write.caller.personId, applicationId, write.tenantId),
  );
  return { outcome, view };
}

/** One applicant step on their own application, then the applicant view. */
export async function applicantStep(
  db: Database,
  write: ApplicantOfferWrite,
  applicationId: string,
  action: string,
  reasonCode: string | undefined,
  step: (tx: ContextTransaction) => Promise<string>,
  now: OfferClock,
): Promise<ApplicantOffersOutcome> {
  const context = selfContext(write.caller);
  const outcome = await idempotentStep(
    db,
    context,
    {
      // The applicant has no tenant scope: keys and audit on HQ (2.19.5).
      keyTenantId: HQ_TENANT_ID,
      personId: write.caller.personId,
      idempotency: write.idempotency,
      auditTenantId: HQ_TENANT_ID,
      applicationId,
      action,
      ...(reasonCode === undefined ? {} : { reasonCode }),
      before: async (tx) => {
        await applicationFacts(tx, applicationId, { personId: write.caller.personId });
      },
    },
    step,
  );
  const view = await withTransactionContext(db, context, (tx) =>
    applicantViewIn(tx, write.caller, applicationId, now()),
  );
  return { outcome, view };
}
