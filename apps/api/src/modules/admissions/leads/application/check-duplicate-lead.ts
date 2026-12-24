import { NotFoundException } from '@nestjs/common';
import {
  executeIdempotent,
  withTransactionContext,
  type AlertSink,
  type Database,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import {
  alertAfterCheck,
  alertCheckRefused,
  runDuplicateCheck,
  type CheckFacts,
} from './check-alerts.js';
import {
  auditCheckRefused,
  checkRefusalReason,
  leadContext,
  type LeadOutcome,
  type LeadWrite,
} from './lead-access.js';
import { leadProblem } from './lead-errors.js';
import { readLeadAfter } from './lead-reads.js';

/**
 * Checks the caller's own lead against other franchises (OPS-02, PG-12):
 * the answer is the lead with `duplicateCheck` and `disputeId` only.
 */
export async function checkDuplicateLead(
  db: Database,
  keyStore: PersonalDataKeyStore,
  alert: AlertSink,
  request: LeadWrite & { readonly leadId: string; readonly now?: () => Date },
): Promise<LeadOutcome> {
  const { caller, tenantId, leadId } = request;
  const now = request.now ?? (() => new Date());
  const context = leadContext(caller, tenantId);
  const facts: { value?: CheckFacts } = {};
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      context,
      { ...request.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        facts.value = await runDuplicateCheck(tx, tenantId, leadId);
        if (facts.value === undefined) throw new NotFoundException();
        return {
          result: { statusCode: 200, resourceType: 'admissions.lead', resourceId: leadId },
          value: leadId,
        };
      },
      { keySchema: 'admissions' },
    );
  } catch (error) {
    const reasonCode = checkRefusalReason(error);
    if (reasonCode !== undefined) {
      // A refused check changes nothing, so it is audited on its own, and
      // someone is told: hitting a limit is the probing pattern (PG-12).
      await withTransactionContext(db, context, (tx) =>
        auditCheckRefused(tx, request, leadId, reasonCode),
      );
      alertCheckRefused(alert, { tenantId, leadId, actor: 'counsellor', reasonCode, now: now() });
    }
    throw leadProblem(error);
  }
  if (!outcome.replayed && facts.value !== undefined) {
    alertAfterCheck(alert, {
      tenantId,
      leadId,
      actor: 'counsellor',
      facts: facts.value,
      now: now(),
    });
  }
  return { outcome, lead: await readLeadAfter(db, keyStore, caller, tenantId, outcome) };
}
