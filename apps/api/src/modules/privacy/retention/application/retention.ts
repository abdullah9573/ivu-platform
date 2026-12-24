import type { RetentionRule, RetentionRuleList } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  type AlertSink,
  type ContextDatabase,
  type Database,
} from '../../../../platform/index.js';
import {
  auditPrivacy,
  iso,
  staffContext,
  type PrivacyCaller,
} from '../../shared/privacy-access.js';

// Retention schedules and their purge jobs (Milestone 1 task 46; SRS SEC-08,
// TEN-06; milestone Decisions 38 and Q-33; database design D10 drop rules,
// D14). The rules are versioned reference data (privacy.retention_rules,
// from apps/api/refdata/privacy.json): every pilot default is `pending`
// legal review per country. Each category with data that can expire has
// one purge, a definer of the module that owns the data, which removes only
// rows past the current rule's period and never rows of a person or tenant
// under an active legal hold. Categories without a purge are reported, not
// guessed: permanent data (the academic record) and legal records whose
// owners keep them (ledger entries, the sealed audit log) are never purged
// here; the audit log leaves only through its sealed, archived partitions
// (D10, D12).

/** One category's purge: a fixed definer name, never input. */
export interface RetentionPurge {
  readonly category: string;
  readonly fn: string;
}

/**
 * The purges of the categories that hold data today (Milestone 1). A
 * module adds its own when its data can expire (AI tutor memory, live-class
 * recordings, applications that did not enrol come with their tasks).
 */
export const RETENTION_PURGES: readonly RetentionPurge[] = [
  { category: 'dsr_export_package', fn: 'privacy.purge_expired_export_packages' },
];

/**
 * Categories whose rows keep their own data keys: their modules' worker
 * tasks destroy the keys (runRowKeySweep(), task 67c), since the key store
 * is outside the database. They count as handled here.
 */
export const KEY_SWEEP_CATEGORIES: readonly string[] = ['accommodation', 'helpdesk_ticket'];

/** Rows removed per call; a run repeats until a batch comes back short. */
export const RETENTION_BATCH = 500;
const MAX_BATCHES = 20;

/** What one retention run did. */
export interface RetentionRunResult {
  /** Rows removed per category. */
  readonly purged: Readonly<Record<string, number>>;
  /** Published categories with a period but no purge yet (reported, never guessed). */
  readonly withoutPurge: readonly string[];
}

/**
 * Runs every purge as app_worker and records one audit event per category
 * that removed rows (system actor, HQ stream, the category as reason code,
 * no personal data). A category with a published country rule is not
 * purged until the purge can resolve the subject's country (fail closed);
 * it is alerted.
 */
export async function runRetention(
  pool: Pick<pg.Pool, 'query'>,
  db: ContextDatabase,
  alert?: AlertSink,
  batchSize = RETENTION_BATCH,
): Promise<RetentionRunResult> {
  const purged: Record<string, number> = {};
  for (const purge of RETENTION_PURGES) {
    let total = 0;
    for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
      const { rows } = await pool.query<{ purged: number }>(
        `SELECT ${purge.fn}($1::int) AS purged`,
        [batchSize],
      );
      const count = rows[0]?.purged ?? 0;
      total += count;
      if (count < batchSize) break;
    }
    purged[purge.category] = total;
    if (total > 0) {
      await withTransactionContext(
        db,
        { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
        (tx) =>
          auditPrivacy(tx, {
            actorId: null,
            action: 'privacy.retention.purged',
            category: 'data_access',
            reasonCode: purge.category,
            targetType: 'privacy.retention',
          }),
      );
    }
  }
  const { rows } = await pool.query<{ data_category: string }>(
    `SELECT DISTINCT r.data_category FROM privacy.retention_rules r
      WHERE r.status = 'published' AND r.keep_for_months IS NOT NULL
      ORDER BY r.data_category`,
  );
  const countryRules = await pool.query<{ data_category: string }>(
    `SELECT DISTINCT r.data_category FROM privacy.retention_rules r
      WHERE r.status = 'published' AND r.country_code IS NOT NULL`,
  );
  const handled = new Set([
    ...RETENTION_PURGES.map((purge) => purge.category),
    ...KEY_SWEEP_CATEGORIES,
  ]);
  for (const row of countryRules.rows) {
    if (handled.has(row.data_category)) {
      alert?.({
        source: 'privacy',
        code: 'retention-country-rule',
        subject: row.data_category,
        message:
          'a country retention rule exists; this category is not purged until it is resolved',
      });
    }
  }
  const withoutPurge = rows.map((row) => row.data_category).filter((c) => !handled.has(c));
  if (
    alert !== undefined &&
    Object.values(purged).some((count) => count >= batchSize * MAX_BATCHES)
  ) {
    // A run that hit its batch limit leaves work for the next run.
    alert({
      source: 'privacy',
      code: 'retention-backlog',
      message: 'a privacy retention purge reached its batch limit',
    });
  }
  return { purged, withoutPurge };
}

interface RuleRow extends Record<string, unknown> {
  id: string;
  data_category: string;
  country_code: string | null;
  version_no: number;
  legal_basis: string;
  keep_for_months: number | null;
  trigger_event: string;
  action: RetentionRule['action'];
  legal_review: RetentionRule['legalReview'];
  valid_from: Date | string;
  status: RetentionRule['status'];
}

/** Every retention rule, for the privacy officer's screen. */
export async function listRetentionRules(
  db: Database,
  caller: PrivacyCaller,
): Promise<RetentionRuleList> {
  return withTransactionContext(db, staffContext(caller), async (tx) => {
    const result = await tx.execute<RuleRow>(
      sql`SELECT r.id::text AS id, r.data_category, r.country_code, r.version_no, r.legal_basis,
                 r.keep_for_months, r.trigger_event, r.action, r.legal_review,
                 r.valid_from::text AS valid_from, r.status
            FROM privacy.retention_rules r
           ORDER BY r.data_category, r.country_code NULLS FIRST, r.version_no
           LIMIT 500`,
    );
    return {
      items: result.rows.map((row) => ({
        id: row.id,
        dataCategory: row.data_category,
        countryCode: row.country_code,
        versionNo: Number(row.version_no),
        legalBasis: row.legal_basis,
        keepForMonths: row.keep_for_months === null ? null : Number(row.keep_for_months),
        triggerEvent: row.trigger_event,
        action: row.action,
        legalReview: row.legal_review,
        validFrom:
          typeof row.valid_from === 'string' ? row.valid_from : iso(row.valid_from).slice(0, 10),
        status: row.status,
      })),
    };
  });
}
