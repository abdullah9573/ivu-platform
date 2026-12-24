import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { LeadStatus, RecordContactRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  executeIdempotent,
  type AlertSink,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { auditRoute } from '../../shared/application/admissions-common.js';
import { statusAfter, type LeadStep } from '../domain/lead-rules.js';
import {
  alertAfterCheck,
  alertCheckRefused,
  runDuplicateCheck,
  type CheckFacts,
} from './check-alerts.js';
import {
  auditCheckRefused,
  auditLead,
  checkRefusalReason,
  leadContext,
  type LeadOutcome,
  type LeadWrite,
} from './lead-access.js';
import { leadProblem } from './lead-errors.js';
import { readLeadAfter } from './lead-reads.js';

// One status step on a lead (Milestone 1 task 23; OPS-02, PG-12).

/** A status step request. */
type StepRequest = LeadWrite & {
  readonly leadId: string;
  readonly step: LeadStep;
  /** The first-contact evidence; required for `contacted` only. */
  readonly contact?: RecordContactRequest;
  /** The alert clock; defaults to the system clock. */
  readonly now?: () => Date;
};

/** What the automatic duplicate check of a first contact found or was refused for. */
interface AutomaticCheck {
  reasonCode?: string;
  facts?: CheckFacts;
}

/** Moves the locked lead to its next status; returns it. */
async function applyStep(tx: ContextTransaction, request: StepRequest): Promise<LeadStatus> {
  const { tenantId, leadId, step, contact } = request;
  const found = await tx.execute<{ status: LeadStatus }>(
    sql`SELECT l.status FROM admissions.leads l
         WHERE l.tenant_id = ${tenantId}::uuid AND l.id = ${leadId}::uuid
           FOR NO KEY UPDATE`,
  );
  const current = found.rows[0];
  if (current === undefined) throw new NotFoundException();
  const next = statusAfter(current.status, step);
  if (next === undefined) {
    throw new ConflictException({ code: 'admissions.lead_status_invalid' });
  }
  // The guard checks the evidence (method, a time between the lead's
  // creation and now), records who entered it and applies the
  // per-tenant limit on contacted steps.
  await tx.execute(
    contact === undefined
      ? sql`UPDATE admissions.leads SET status = ${next}
             WHERE tenant_id = ${tenantId}::uuid AND id = ${leadId}::uuid`
      : sql`UPDATE admissions.leads
               SET status = ${next}, first_contact_at = ${contact.contactedAt}::timestamptz,
                   first_contact_method = ${contact.method}
             WHERE tenant_id = ${tenantId}::uuid AND id = ${leadId}::uuid`,
  );
  return next;
}

/**
 * The duplicate check runs automatically with the first contact, in the
 * same request and within the check's own limits (owner decision
 * 2026-12-22, recommended solution). A refused check (limit or cap) rolls
 * back to its savepoint only: the contact is still recorded, the refusal
 * audited and alerted.
 */
async function checkOnContact(
  tx: ContextTransaction,
  request: StepRequest,
  check: AutomaticCheck,
): Promise<void> {
  try {
    check.facts = await tx.transaction((savepoint) =>
      runDuplicateCheck(savepoint, request.tenantId, request.leadId),
    );
  } catch (error) {
    const reasonCode = checkRefusalReason(error);
    if (reasonCode === undefined) throw error;
    check.reasonCode = reasonCode;
    await auditCheckRefused(tx, request, request.leadId, reasonCode);
  }
}

/** The same alerts as the manual check (one helper, security review of PR #75). */
function alertAutomaticCheck(alert: AlertSink, request: StepRequest, check: AutomaticCheck) {
  const now = request.now ?? (() => new Date());
  const { tenantId, leadId } = request;
  if (check.reasonCode !== undefined) {
    alertCheckRefused(alert, {
      tenantId,
      leadId,
      actor: 'automatic',
      reasonCode: check.reasonCode,
      now: now(),
    });
  }
  if (check.facts !== undefined) {
    alertAfterCheck(alert, {
      tenantId,
      leadId,
      actor: 'automatic',
      facts: check.facts,
      now: now(),
    });
  }
}

/** One status step on a lead: `contacted` records the first contact. */
export async function stepLead(
  db: Database,
  keyStore: PersonalDataKeyStore,
  alert: AlertSink,
  request: StepRequest,
): Promise<LeadOutcome> {
  const { caller, tenantId, leadId, step, contact } = request;
  if ((step === 'contacted') !== (contact !== undefined)) {
    throw new UnprocessableEntityException({ code: 'admissions.contact_evidence_invalid' });
  }
  const check: AutomaticCheck = {};
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      leadContext(caller, tenantId),
      { ...request.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        const next = await applyStep(tx, request);
        await auditLead(tx, {
          tenantId,
          personId: caller.personId,
          action: 'admissions.lead.status_changed',
          reasonCode: next,
          leadId,
          route: auditRoute(request.idempotency),
        });
        if (next === 'contacted') await checkOnContact(tx, request, check);
        return {
          result: { statusCode: 200, resourceType: 'admissions.lead', resourceId: leadId },
          value: leadId,
        };
      },
      { keySchema: 'admissions' },
    );
  } catch (error) {
    throw leadProblem(error);
  }
  // A replay raises no alert again; the actor kind is recorded.
  if (!outcome.replayed) alertAutomaticCheck(alert, request, check);
  return { outcome, lead: await readLeadAfter(db, keyStore, caller, tenantId, outcome) };
}
