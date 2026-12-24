import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// What the offboarding of an exited franchise reads and records in
// admissions (Milestone 1 task 52; SRS TEN-09; D14; migration
// 20261230800500). Each call is an admissions transaction of its own (D9);
// the definers check the offboarding caller again (core.offboarding_tenants()).

/** A lead of the franchise not yet shredded, with its data key. */
export interface OffboardingLead {
  readonly leadId: string;
  readonly dekId: string;
  /** A converted lead stays with the applicant's admissions record. */
  readonly converted: boolean;
}

/** The unshredded leads of the franchise and its centres with their data keys. */
export async function offboardingLeads(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<OffboardingLead[]> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ lead_id: string; dek_id: string; converted: boolean }>(
      sql`SELECT l.lead_id::text, l.dek_id::text, l.converted
            FROM admissions.offboarding_leads(${tenantId}::uuid) l`,
    );
    return result.rows.map((row) => ({
      leadId: row.lead_id,
      dekId: row.dek_id,
      converted: row.converted,
    }));
  });
}

/**
 * Deletes one unconverted lead of the franchise in one admissions
 * transaction: the claim takes the holds lock and refuses under a legal
 * hold (`privacy.tenant_on_hold`), `destroy` destroys the data key, and the
 * shred is recorded (blind indexes cleared, D14) before the commit, so a
 * hold placed meanwhile waits. Returns false when the lead was converted or
 * shredded meanwhile.
 */
export async function deleteOffboardingLead(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  leadId: string,
  destroy: (dekId: string) => Promise<void>,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const claimed = await tx.execute<{ dek_id: string | null }>(
      sql`SELECT admissions.claim_offboarding_lead(${tenantId}::uuid, ${leadId}::uuid)::text
                 AS dek_id`,
    );
    const dekId = claimed.rows[0]?.dek_id ?? null;
    if (dekId === null) return false;
    await destroy(dekId);
    await tx.execute(
      sql`SELECT admissions.mark_offboarding_lead_shredded(${tenantId}::uuid, ${leadId}::uuid)`,
    );
    return true;
  });
}

/** The leads' final state for the evidence. */
export interface OffboardingLeadCounts {
  readonly shredded: number;
  readonly unshredded: number;
  readonly converted: number;
}

/** How many leads of the franchise are shredded, not yet shredded and converted. */
export async function offboardingLeadCounts(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<OffboardingLeadCounts> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ shredded: string; unshredded: string; converted: string }>(
      sql`SELECT c.shredded::text, c.unshredded::text, c.converted::text
            FROM admissions.offboarding_lead_counts(${tenantId}::uuid) c`,
    );
    const row = result.rows[0];
    return {
      shredded: Number(row?.shredded ?? '0'),
      unshredded: Number(row?.unshredded ?? '0'),
      converted: Number(row?.converted ?? '0'),
    };
  });
}

/** One admissions row of the franchise's export: a count, or one lead or application. */
export interface OffboardingAdmissionsRow {
  readonly recordType: 'lead' | 'application';
  readonly recordId: string | null;
  readonly status: string;
  /** The lead's campaign code (per-record rows only). */
  readonly code: string | null;
  readonly date: string | null;
  readonly endDate: string | null;
  readonly count: number;
  /** The applicant (per-record application rows only), to count the people in the package. */
  readonly personId: string | null;
}

/**
 * The franchise's leads and the applications it handled: counts per
 * status, or (`detailed`, only under an approved export with a recorded
 * lawful basis) one row each with ids, statuses, campaign codes and dates.
 */
export async function offboardingExportAdmissions(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  detailed: boolean,
): Promise<OffboardingAdmissionsRow[]> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      record_type: 'lead' | 'application';
      record_id: string | null;
      status: string;
      code: string | null;
      record_date: string | null;
      end_date: string | null;
      n: string;
      person_id: string | null;
    }>(
      sql`SELECT r.record_type, r.record_id::text, r.status, r.code, r.record_date::text,
                 r.end_date::text, r.n::text, r.person_id::text
            FROM admissions.offboarding_export_rows(${tenantId}::uuid, ${detailed}) r`,
    );
    return result.rows.map((row) => ({
      recordType: row.record_type,
      recordId: row.record_id,
      status: row.status,
      code: row.code,
      date: row.record_date,
      endDate: row.end_date,
      count: Number(row.n),
      personId: row.person_id,
    }));
  });
}
