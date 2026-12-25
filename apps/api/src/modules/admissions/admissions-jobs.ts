import type pg from 'pg';
import { publishApplicantNotices } from './offers/application/applicant-notices.js';
import { depositConditionTask } from './offers/application/deposit-conditions.js';
import { expireOffers } from './offers/application/offer-expiry.js';
import type {
  AlertSink,
  ModuleJobSet,
  PersonalDataKeyStore,
  ScheduledTask,
} from '../../platform/index.js';

// The admissions module's work in the worker (Milestone 1 task 24, commit
// security review; module-jobs.ts): no event jobs, scheduled tasks only.
// `admissions-applicant-links` closes every applicant person link whose
// application was withdrawn or is handled by another tenant now, through
// core.reconcile_applicant_links() (owner fn_core_person_links, the same
// per-application lock as core.link_applicant()), so a link a failed or
// interleaved call left behind never outlives its reason for long.
// `admissions-duplicate-persons` matches again every open application, so a
// duplicate-person flag the submission's own step missed, or one that
// waited for a legal hold's release, is raised, after clearing the fingerprints of withdrawn applicants
// a legal hold no longer covers (Milestone 1 task 25).
// `admissions-converted-lead-shred` completes the shred of converted leads
// whose consent was withdrawn while their person was under a legal hold,
// once the hold is released (SEC-08; commit security review of task 24),
// through admissions.shred_released_converted_leads(), then destroys every
// pending lead key (also those of erasures and normal withdrawals), each in
// its own transaction under the privacy holds lock.
// `admissions-catalog-listings` repairs the public catalog read model
// (Milestone 1 task 22c) through admissions.reconcile_public_catalog_listings()
// (owner fn_admissions_listing): the sync trigger keeps it in step in the
// publishing or withdrawing transaction, and this idempotent repair adds
// entries published before the read model existed (the backfill) and
// removes listings whose window has ended.
// `admissions-offer-expiry` expires issued offers whose response window has
// passed (Milestone 1 task 27, CMS-ADM-04; admissions.expire_offers(), each
// expiry audited as a system event), and `admissions-applicant-notices`
// publishes each queued applicant notice as a core outbox event in its own
// transaction (D9), so task 7's triggers tell the applicant of every offer,
// decision and appeal transition.

/** The tenant job queue of the admissions module (no event jobs yet). */
export const ADMISSIONS_QUEUE = 'admissions';

/** Links closed per call; the task repeats until a call closes fewer. */
export const APPLICANT_LINK_BATCH = 500;

/** At most this many batches per run, so one run stays short. */
const MAX_BATCHES = 20;

/** Closes stale applicant links in batches; returns how many it closed. */
export async function reconcileApplicantLinks(
  pool: Pick<pg.Pool, 'query'>,
  batchSize = APPLICANT_LINK_BATCH,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const { rows } = await pool.query<{ closed: number }>(
      'SELECT core.reconcile_applicant_links($1::int) AS closed',
      [batchSize],
    );
    const closed = rows[0]?.closed ?? 0;
    total += closed;
    if (closed < batchSize) break;
  }
  return total;
}

/**
 * Listings changed per call of the catalog read-model repair (task 22c).
 * Small, because each changed row holds an advisory lock until its call
 * commits (security review of task 22c).
 */
export const CATALOG_LISTING_BATCH = 100;

/** At most this many repair calls per run, so a backfill of 10,000 entries ends in one run. */
const MAX_LISTING_BATCHES = 100;

/**
 * Repairs the public catalog read model in batches, each call its own
 * transaction, until a call changes fewer than a batch or MAX_LISTING_BATCHES
 * calls ran; returns how many listings changed. Running it again changes
 * nothing (task 22c).
 */
export async function reconcileCatalogListings(
  pool: Pick<pg.Pool, 'query'>,
  batchSize = CATALOG_LISTING_BATCH,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_LISTING_BATCHES; batch += 1) {
    const { rows } = await pool.query<{ changed: number }>(
      'SELECT admissions.reconcile_public_catalog_listings($1::int) AS changed',
      [batchSize],
    );
    const changed = Number(rows[0]?.changed ?? 0);
    total += changed;
    if (changed < batchSize) break;
  }
  return total;
}

/**
 * Recent applications matched per call of the duplicate-person sweep: one
 * call holds the privacy holds lock (24) to commit, so it stays small
 * (security review of task 25).
 */
export const DUPLICATE_SWEEP_BATCH = 100;

/** At most this many pages of open applications per sweep run. */
export const MAX_SWEEP_PAGES = 100;

/** What one sweep run did. */
export interface DuplicateSweepResult {
  readonly raised: number;
  /** True when the run stopped at the page cap; the next run continues from the saved cursor. */
  readonly capped: boolean;
}

/**
 * Matches again the open applications page by page, each page its own
 * transaction, from the cursor the database keeps between runs
 * (admissions.flag_open_duplicate_persons(), Milestone 1 task 25), until an
 * empty page ends the pass (the cursor then starts over) or the page cap is
 * reached; so a flag the submission's own step missed, or one that waited
 * for a legal hold's release, is raised, and every application is reached
 * in turn however many there are. Alerts when a run ends at the cap.
 */
export async function flagOpenDuplicatePersons(
  pool: Pick<pg.Pool, 'query'>,
  alert?: AlertSink,
  batchSize = DUPLICATE_SWEEP_BATCH,
  maxPages = MAX_SWEEP_PAGES,
): Promise<DuplicateSweepResult> {
  let raised = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const result: pg.QueryResult<{ raised: number; page_size: number }> = await pool.query(
      'SELECT raised, page_size FROM admissions.flag_open_duplicate_persons($1::int)',
      [batchSize],
    );
    raised += Number(result.rows[0]?.raised ?? 0);
    if (Number(result.rows[0]?.page_size ?? 0) === 0) return { raised, capped: false };
  }
  alert?.({
    source: 'admissions',
    code: 'duplicate-person-sweep-capped',
    message: `the duplicate-person sweep stopped at ${maxPages} pages; it continues on the next run`,
  });
  return { raised, capped: true };
}

/**
 * Clears the identity fingerprints of active persons with no live
 * application and no legal hold (core.unindex_withdrawn_applicants(),
 * Milestone 1 task 25): a withdrawal under a hold leaves the fingerprint,
 * and this clears it after the release. Returns how many it cleared.
 */
export async function unindexWithdrawnApplicants(
  pool: Pick<pg.Pool, 'query'>,
  batchSize = DUPLICATE_SWEEP_BATCH,
): Promise<number> {
  const { rows } = await pool.query<{ cleared: number }>(
    'SELECT core.unindex_withdrawn_applicants($1::int) AS cleared',
    [batchSize],
  );
  return Number(rows[0]?.cleared ?? 0);
}

/** Leads shredded, or keys destroyed, per call of the deferred shred. */
export const DEFERRED_SHRED_BATCH = 200;

/** What one run of the deferred shred did. */
export interface DeferredShredResult {
  readonly shredded: number;
  readonly keysDestroyed: number;
  readonly keysFailed: number;
}

/** At most this many pages of pending keys per run. */
const MAX_PENDING_PAGES = 50;

/**
 * Destroys one pending lead key in its own transaction: the claim takes the
 * privacy holds lock (738685/24) and answers the key only while no hold
 * covers the lead; the key store call and the mark follow in the same
 * transaction, as erasure.ts does. A failure rolls back and leaves the key
 * pending for the next run.
 */
async function destroyOneKey(
  pool: pg.Pool,
  keyStore: Pick<PersonalDataKeyStore, 'destroyDataKey'>,
  tenantId: string,
  leadId: string,
): Promise<'destroyed' | 'skipped' | 'failed'> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await client.query<{ dek_id: string | null }>(
      'SELECT admissions.claim_lead_key_destruction($1::uuid, $2::uuid)::text AS dek_id',
      [tenantId, leadId],
    );
    const dekId = claimed.rows[0]?.dek_id ?? null;
    // Null: a hold covers it now (it waits for the release) or another run
    // did it.
    if (dekId !== null) {
      await keyStore.destroyDataKey(dekId);
      await client.query('SELECT admissions.mark_lead_key_destroyed($1::uuid, $2::uuid)', [
        tenantId,
        leadId,
      ]);
    }
    await client.query('COMMIT');
    return dekId === null ? 'skipped' : 'destroyed';
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    return 'failed';
  } finally {
    client.release();
  }
}

/**
 * Shreds the converted leads no legal hold covers any more, then destroys
 * every pending lead key (D14; commit security review of task 24), one per
 * transaction (destroyOneKey()). It pages through the whole pending set on
 * every run (keyset pages), so keys a hold covers never keep the others
 * waiting; a failure never stops the others and raises one alert.
 */
export async function shredReleasedConvertedLeads(
  pool: pg.Pool,
  keyStore: Pick<PersonalDataKeyStore, 'destroyDataKey'>,
  alert?: AlertSink,
  batchSize = DEFERRED_SHRED_BATCH,
): Promise<DeferredShredResult> {
  const shred = await pool.query<{ shredded: number }>(
    'SELECT admissions.shred_released_converted_leads($1::int) AS shredded',
    [batchSize],
  );
  let keysDestroyed = 0;
  let keysFailed = 0;
  // The cursor's time stays text: a JavaScript Date would drop the
  // microseconds and repeat the page.
  let after: { readonly at: string; readonly id: string } | null = null;
  for (let page = 0; page < MAX_PENDING_PAGES; page += 1) {
    const pending: pg.QueryResult<{ tenant_id: string; lead_id: string; shredded_at: string }> =
      await pool.query(
        `SELECT p.tenant_id::text, p.lead_id::text, p.shredded_at::text
           FROM admissions.pending_lead_key_destructions($1::timestamptz, $2::uuid, $3::int) p`,
        [after?.at ?? null, after?.id ?? null, batchSize],
      );
    for (const row of pending.rows) {
      const result = await destroyOneKey(pool, keyStore, row.tenant_id, row.lead_id);
      if (result === 'destroyed') keysDestroyed += 1;
      if (result === 'failed') keysFailed += 1;
    }
    const last = pending.rows.at(-1);
    if (last === undefined || pending.rows.length < batchSize) break;
    after = { at: last.shredded_at, id: last.lead_id };
  }
  if (keysFailed > 0) {
    alert?.({
      source: 'admissions',
      code: 'lead-key-destruction-failed',
      message: `${keysFailed} lead key destruction(s) failed; retried on the next run`,
    });
  }
  return { shredded: Number(shred.rows[0]?.shredded ?? 0), keysDestroyed, keysFailed };
}

/** What one run of the deferred offboarding deletion did. */
export interface OffboardedLeadDeletionResult {
  readonly deleted: number;
  readonly failed: number;
}

/**
 * Deletes the leads an offboarding kept under a legal hold, once no hold
 * covers their franchise (Milestone 1 task 52, TEN-09, D14; migration
 * 20261230800500): per lead, in one transaction, the claim takes the holds
 * lock (738685/24) and answers the key only while no hold covers the exit
 * set; the key is destroyed and the shred recorded before the commit. A
 * failure rolls back and leaves the lead pending for the next run.
 */
export async function deleteOffboardedLeadsAfterHold(
  pool: pg.Pool,
  keyStore: Pick<PersonalDataKeyStore, 'destroyDataKey'>,
  alert?: AlertSink,
  batchSize = DEFERRED_SHRED_BATCH,
): Promise<OffboardedLeadDeletionResult> {
  const pending = await pool.query<{ tenant_id: string; lead_id: string }>(
    'SELECT p.tenant_id::text, p.lead_id::text FROM admissions.pending_offboarded_leads($1::int) p',
    [batchSize],
  );
  let deleted = 0;
  let failed = 0;
  for (const row of pending.rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const claimed = await client.query<{ dek_id: string | null }>(
        'SELECT admissions.claim_offboarded_lead($1::uuid, $2::uuid)::text AS dek_id',
        [row.tenant_id, row.lead_id],
      );
      const dekId = claimed.rows[0]?.dek_id ?? null;
      // Null: a hold still covers the franchise, or another run did it.
      if (dekId !== null) {
        await keyStore.destroyDataKey(dekId);
        await client.query('SELECT admissions.mark_offboarded_lead_shredded($1::uuid, $2::uuid)', [
          row.tenant_id,
          row.lead_id,
        ]);
        deleted += 1;
      }
      await client.query('COMMIT');
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      failed += 1;
    } finally {
      client.release();
    }
  }
  if (failed > 0) {
    alert?.({
      source: 'admissions',
      code: 'offboarded-lead-deletion-failed',
      message: `${failed} offboarded lead deletion(s) failed; retried on the next run`,
    });
  }
  return { deleted, failed };
}

/** The duplicate-person sweeps: each step on its own, so one failing never stops the other. */
async function runDuplicatePersonSweeps(
  context: Parameters<ModuleJobSet['build']>[0],
): Promise<void> {
  let failed = false;
  for (const sweep of [
    () => unindexWithdrawnApplicants(context.pool),
    () => flagOpenDuplicatePersons(context.pool, context.alert),
  ]) {
    try {
      await sweep();
    } catch {
      failed = true;
    }
  }
  if (failed) {
    context.alert({
      source: 'admissions',
      code: 'duplicate-person-sweep-failed',
      message: 'a duplicate-person sweep step failed; retried on the next run',
    });
  }
}

/**
 * The admissions module's job set for WorkerModule.forRoot(): the link
 * repair and, with the process's key store, the deferred lead shred.
 */
export function admissionsJobSet(keyStore?: PersonalDataKeyStore): ModuleJobSet {
  return {
    queueName: ADMISSIONS_QUEUE,
    build: (context) => {
      const scheduledTasks: ScheduledTask[] = [
        {
          name: 'admissions-applicant-links',
          everyMs: 15 * 60 * 1000,
          run: async () => {
            await reconcileApplicantLinks(context.pool);
          },
        },
        {
          name: 'admissions-catalog-listings',
          everyMs: 5 * 60 * 1000,
          run: async () => {
            await reconcileCatalogListings(context.pool);
          },
        },
        {
          name: 'admissions-offer-expiry',
          everyMs: 5 * 60 * 1000,
          run: async () => {
            await expireOffers(context.db);
          },
        },
        {
          name: 'admissions-applicant-notices',
          everyMs: 60 * 1000,
          run: async () => {
            await publishApplicantNotices(context.db);
          },
        },
        {
          name: 'admissions-duplicate-persons',
          everyMs: 15 * 60 * 1000,
          run: () => runDuplicatePersonSweeps(context),
        },
        // Milestone 2 task 5: deposits paid through hosted checkout.
        depositConditionTask(context),
      ];
      if (keyStore !== undefined) {
        scheduledTasks.push({
          name: 'admissions-converted-lead-shred',
          everyMs: 60 * 60 * 1000,
          run: async () => {
            await shredReleasedConvertedLeads(context.pool, keyStore, context.alert);
            await deleteOffboardedLeadsAfterHold(context.pool, keyStore, context.alert);
          },
        });
      }
      return { handlers: [], subscriptions: () => [], scheduledTasks };
    },
  };
}
