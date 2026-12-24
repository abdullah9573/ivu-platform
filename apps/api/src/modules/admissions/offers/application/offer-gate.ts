import { ConflictException, NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type IdempotencyRequest,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  checkEnrollmentGate,
  DELIVERY_MODES,
  type DeliveryMode,
} from '../../../compliance/index.js';
import { tryEnrollAcceptedApplication } from '../../../sis/index.js';
import { applicantGateCode } from '../../applications/domain/application-rules.js';
import { catalogGateRequest } from '../../catalog/domain/catalog-rules.js';
import { isReplay } from '../../shared/application/admissions-common.js';
import { offersLogger } from './offer-access.js';

// The enrollment gate (task 16) before an offer, an acceptance or an upheld
// appeal, and the student record that follows an acceptance (task 28).

/** The gate facts of an application as the caller may read them. */
interface GateFacts {
  handling_tenant_id: string;
  program_version_id: string;
  country_code: string;
  delivery_mode: string;
}

/** Reads admissions.application_gate_facts() in a transaction of its own (D9). */
function readGateFacts(
  db: Database,
  context: TransactionContext,
  applicationId: string,
): Promise<GateFacts | undefined> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<GateFacts>(
      sql`SELECT f.handling_tenant_id::text, f.program_version_id::text, f.country_code,
                 f.delivery_mode
            FROM admissions.application_gate_facts(${applicationId}::uuid) f`,
    );
    return result.rows[0];
  });
}

/**
 * The student record after an acceptance or a condition met (task 28): the
 * application's gate facts as the caller may read them, then the sis step,
 * which answers "not ready" (a condition pending, a check not passed) or
 * creates the student once. Never fails the caller's own step.
 */
export async function enrollWhenReady(
  db: Database,
  context: TransactionContext,
  actorId: string,
  applicationId: string,
): Promise<void> {
  try {
    const facts = await readGateFacts(db, context, applicationId);
    if (facts === undefined) return;
    if (!(DELIVERY_MODES as readonly string[]).includes(facts.delivery_mode)) return;
    await tryEnrollAcceptedApplication(
      db,
      { context, actor: { type: 'person', id: actorId } },
      applicationId,
      {
        tenantId: facts.handling_tenant_id,
        programVersionId: facts.program_version_id,
        countryCode: facts.country_code,
        deliveryMode: facts.delivery_mode as DeliveryMode,
      },
    );
  } catch {
    // The caller's step has committed; the worker's sis-enrollments sweep
    // repeats the enrollment (task 28).
    offersLogger.warn({ code: 'admissions.enrollment_deferred' }, 'Enrollment deferred');
  }
}

/**
 * The gate for the application's program in its market, by its handling
 * tenant (REG-01, REG-02, HEF-01; no override, OPS-03), before an offer, an
 * acceptance or an upheld appeal. A refusal is audited by the gate; staff
 * get its code (they may know why their own sale is closed), the applicant
 * one of three coarse codes (task 24's rule).
 */
export async function gateAuthorization(
  db: Database,
  context: TransactionContext,
  actorId: string,
  applicationId: string,
  audience: 'staff' | 'applicant',
): Promise<string> {
  const facts = await readGateFacts(db, context, applicationId);
  if (facts === undefined) throw new NotFoundException();
  const decision = await checkEnrollmentGate(
    db,
    { context, actor: { type: 'person', id: actorId } },
    catalogGateRequest({
      tenantId: facts.handling_tenant_id,
      programVersionId: facts.program_version_id,
      countryCode: facts.country_code,
      deliveryMode: facts.delivery_mode as DeliveryMode,
    }),
  );
  if (!decision.allowed) {
    throw new ConflictException({
      code: audience === 'staff' ? decision.reasonCode : applicantGateCode(decision.reasonCode),
    });
  }
  return decision.programAuthorizationId;
}

/**
 * The staff gate's authorization when `needed` and this is not a replay
 * (a replay is answered from its key, without a second gate check), else null.
 */
export async function staffGateUnlessReplay(
  db: Database,
  context: TransactionContext,
  write: { readonly keyTenantId: string; readonly personId: string },
  idempotency: IdempotencyRequest,
  applicationId: string,
  needed: boolean,
): Promise<string | null> {
  const replay = await isReplay(db, context, write.keyTenantId, write.personId, idempotency);
  return needed && !replay
    ? gateAuthorization(db, context, write.personId, applicationId, 'staff')
    : null;
}
