import { ConflictException, NotFoundException } from '@nestjs/common';
import type { LeadStatus, WithdrawLeadConsentRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { readTenantCountry } from '../../../tenancy/index.js';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { auditRoute } from '../../shared/application/admissions-common.js';
import { statusAfter } from '../domain/lead-rules.js';
import {
  LEAD_CONTACT_PURPOSE,
  auditLead,
  leadContext,
  type LeadOutcome,
  type LeadWrite,
} from './lead-access.js';
import { leadProblem } from './lead-errors.js';
import { readLeadAfter } from './lead-reads.js';
import { currentConsents, currentLeadNotice } from './lead-rows.js';

// Consent withdrawal (Milestone 1 task 46 follow-up to task 23).

/** A consent withdrawal request. */
type WithdrawRequest = LeadWrite & {
  readonly leadId: string;
  readonly body: WithdrawLeadConsentRequest;
};

/** The locked lead: its status and whether its contact data is shredded. */
interface LockedLead {
  readonly status: LeadStatus;
  readonly shredded: boolean;
}

/**
 * The notice version a withdrawal names: the one the person last agreed
 * under when it is still valid for the purpose, otherwise the current lead
 * notice for the franchise's country (the insert guard checks it again).
 */
async function withdrawalNotice(
  tx: ContextTransaction,
  tenantId: string,
  leadId: string,
  countryCode: string | null,
): Promise<string | undefined> {
  const last = await tx.execute<{ id: string }>(
    sql`SELECT c.notice_version_id::text AS id
          FROM privacy.current_consents c
          JOIN privacy.notice_versions v ON v.id = c.notice_version_id
          JOIN privacy.notice_version_purposes p
            ON p.notice_version_id = v.id AND p.purpose_code = c.purpose_code
         WHERE c.tenant_id = ${tenantId}::uuid AND c.subject_type = 'lead'
           AND c.subject_id = ${leadId}::uuid AND c.purpose_code = ${LEAD_CONTACT_PURPOSE}
           AND c.subject_ref_type IS NULL
           AND v.status = 'published' AND v.effective_from <= current_date`,
  );
  return last.rows[0]?.id ?? (await currentLeadNotice(tx, countryCode))?.id;
}

/** Whether a legal hold covers a converted lead: its person or its tenant (privacy's answer). */
async function leadOnHold(
  tx: ContextTransaction,
  tenantId: string,
  leadId: string,
): Promise<boolean> {
  const result = await tx.execute<{ held: boolean }>(
    sql`SELECT privacy.lead_on_hold(${tenantId}::uuid, ${leadId}::uuid) AS held`,
  );
  return result.rows[0]?.held === true;
}

/** Locks the lead and records the withdrawal as a new consent event (never an edit). */
async function recordWithdrawal(
  tx: ContextTransaction,
  request: WithdrawRequest,
  countryCode: string | null,
): Promise<LockedLead> {
  const { tenantId, leadId, body } = request;
  const found = await tx.execute<{ status: LeadStatus; shredded: boolean }>(
    sql`SELECT l.status, l.pii_shredded_at IS NOT NULL AS shredded
          FROM admissions.leads l
         WHERE l.tenant_id = ${tenantId}::uuid AND l.id = ${leadId}::uuid
           FOR NO KEY UPDATE`,
  );
  const current = found.rows[0];
  if (current === undefined) throw new NotFoundException();
  const consents = await currentConsents(tx, tenantId, [leadId]);
  if (consents.get(leadId)?.action === 'withdrawn') {
    throw new ConflictException({ code: 'admissions.consent_already_withdrawn' });
  }
  const noticeVersionId = await withdrawalNotice(tx, tenantId, leadId, countryCode);
  if (noticeVersionId === undefined) {
    throw new ConflictException({ code: 'admissions.consent_notice_invalid' });
  }
  await tx.execute(
    sql`INSERT INTO privacy.consent_events (tenant_id, subject_type, subject_id,
                                            purpose_code, notice_version_id, action, method)
        VALUES (${tenantId}::uuid, 'lead', ${leadId}::uuid, ${LEAD_CONTACT_PURPOSE},
                ${noticeVersionId}::uuid, 'withdrawn', ${body.method})`,
  );
  return current;
}

/**
 * A legal hold covers the lead (its person or its tenant; SEC-08, task 46):
 * the withdrawal is recorded and the lead is taken out of duplicate
 * matching (random blind indexes), but nothing is destroyed; the worker's
 * deferred shred completes it after the release (task 24). The hold is HQ's
 * matter: the deferral is audited on the HQ stream only, and the franchise
 * sees the lead as it sees a shredded one.
 */
async function deferShred(tx: ContextTransaction, request: WithdrawRequest): Promise<void> {
  const { tenantId, leadId } = request;
  await tx.execute(
    sql`UPDATE admissions.leads SET matching_disabled_at = now()
         WHERE tenant_id = ${tenantId}::uuid AND id = ${leadId}::uuid`,
  );
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId: HQ_TENANT_ID,
    occurredAt: new Date(),
    category: 'api_activity',
    action: 'admissions.lead.shred_deferred',
    outcome: 'success',
    severity: 'info',
    reasonCode: 'legal_hold',
    actor: { type: 'person', id: request.caller.personId },
    target: { type: 'admissions.lead', id: leadId, tenantId },
    route: auditRoute(request.idempotency),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/** An open lead closes as lost; a converted one is shredded, or deferred under a hold. */
async function closeLead(
  tx: ContextTransaction,
  request: WithdrawRequest,
  current: LockedLead,
): Promise<void> {
  const { tenantId, leadId } = request;
  if (statusAfter(current.status, 'lost') !== undefined) {
    await tx.execute(
      sql`UPDATE admissions.leads SET status = 'lost'
           WHERE tenant_id = ${tenantId}::uuid AND id = ${leadId}::uuid`,
    );
  } else if (
    current.status === 'converted' &&
    !current.shredded &&
    (await leadOnHold(tx, tenantId, leadId))
  ) {
    await deferShred(tx, request);
  } else if (current.status === 'converted' && !current.shredded) {
    // A converted lead keeps its status, but its blind indexes are
    // cleared (the guard also sets matching_disabled_at), so the
    // duplicate check never matches it again (task 46 follow-up,
    // Milestone 1 task 24; D14). The person's data now lives in their
    // own record; the guard allows this only after the withdrawal
    // written just above. Its key is now pending destruction: the
    // worker destroys it in its own transaction under the holds lock.
    await tx.execute(
      sql`UPDATE admissions.leads
             SET email_hmac = NULL, phone_hmac = NULL, pii_shredded_at = now()
           WHERE tenant_id = ${tenantId}::uuid AND id = ${leadId}::uuid`,
    );
  }
}

/**
 * The person withdrew their consent to be contacted (OPS-02; follow-up of
 * task 23, owner decision 2026-12-22): the withdrawal is a new consent event
 * (never an edit), and an open lead is closed as lost in the same
 * transaction. A lost lead takes no contact step (the lead guard) and is
 * neither checked nor matched by the duplicate check, so nobody contacts or
 * compares it again. A converted lead keeps its status and is shredded
 * (blind indexes cleared, its key destroyed), so the duplicate check never
 * matches it again (Milestone 1 task 24); while a legal hold covers it the
 * lead is only taken out of matching and the shred waits for the release
 * (the worker completes it and destroys the key).
 */
export async function withdrawLeadConsent(
  db: Database,
  keyStore: PersonalDataKeyStore,
  request: WithdrawRequest,
): Promise<LeadOutcome> {
  const { caller, tenantId, leadId, body } = request;
  const context = leadContext(caller, tenantId);
  // The country reads only core, in its own transaction (D9).
  const countryCode = await withTransactionContext(db, context, (tx) =>
    readTenantCountry(tx, tenantId),
  );
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      context,
      { ...request.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        const current = await recordWithdrawal(tx, request, countryCode);
        await closeLead(tx, request, current);
        await auditLead(tx, {
          tenantId,
          personId: caller.personId,
          action: 'admissions.lead.consent_withdrawn',
          reasonCode: body.method,
          leadId,
          route: auditRoute(request.idempotency),
        });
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
  return { outcome, lead: await readLeadAfter(db, keyStore, caller, tenantId, outcome) };
}
