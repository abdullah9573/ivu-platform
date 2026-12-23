import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  loadCallerAccess,
  withTransactionContext,
  type ContextTransaction,
  type DatabaseClients,
} from '../../../platform/index.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  failureOf,
  fakeEmail,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  staffContext,
  type FakePerson,
  type SeededOperator,
} from '../../../platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from '../../../platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from '../../../platform/db/roles.js';
import { releaseDataExport, requestDataExport } from '../index.js';
import { openBreakGlassReviews } from './hq-access-jobs.js';

// HQ emergency access review and bulk-export limits against the real
// database (Milestone 1 task 57 "Tests"; SRS TEN-05; threat model TOP-6,
// Q-6). The rules live in migration 20261223170000. Grant windows in the
// past are written with the role-grant guards off (test-only, this scratch
// copy), so no test waits for the real clock. scratch_hq_access is used only
// by this file.

const DB = 'scratch_hq_access';
const HOUR = 3_600_000;

type Member = FakePerson & { readonly membershipId: string };

describe('HQ emergency access review and bulk-export limits (Milestone 1 task 57)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let owner: pg.Client;
  let seeded: SeededOperator;
  let franchise: string;
  let auditorA: Member;
  let auditorB: Member;
  let privacyOfficer: Member;
  let financeOfficer: Member;
  let networkAdmin: Member;

  async function member(tenantId: string, label: string): Promise<Member> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(label));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now() - interval '1 day')`,
        [tenantId, membershipId, person.personId],
      ),
    );
    return { ...person, membershipId };
  }

  /** An HQ person with approved standard grants (the bootstrap runbook). */
  async function hqHolder(roles: readonly string[], label: string): Promise<Member> {
    const holder = await member(HQ_TENANT_ID, label);
    for (const roleCode of roles) {
      await bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId: holder.membershipId,
        roleCode,
        requestedBy: seeded.runbookA.personId,
        approvedBy: seeded.runbookB.personId,
      });
    }
    return holder;
  }

  /**
   * A break-glass grant of `counsellor` on a franchise membership with any
   * window and status, written with the guards off (test-only).
   */
  async function breakGlassGrant(
    grantee: Member,
    options: {
      readonly fromMs: number;
      readonly toMs: number;
      readonly secondApprover?: string | null;
      readonly status?: 'approved' | 'revoked' | 'requested';
      readonly revokedAtMs?: number;
      readonly requestedBy?: string;
    },
  ): Promise<string> {
    const status = options.status ?? 'approved';
    await owner.query('BEGIN');
    try {
      await owner.query('ALTER TABLE core.role_grants DISABLE TRIGGER role_grants_guard');
      await owner.query('ALTER TABLE core.role_grants DISABLE TRIGGER role_grants_catalog_guard');
      await owner.query('SET ROLE fn_core_grants');
      const { rows } = await owner.query<{ id: string }>(
        `INSERT INTO core.role_grants (tenant_id, membership_id, role_id, valid_from, valid_to,
                                       requested_by, kind, purpose, status, approved_by,
                                       approved_at, second_approver_id, revoked_at, revoked_by,
                                       revoke_reason)
         SELECT $1, $2, r.id, to_timestamp($3 / 1000.0), to_timestamp($4 / 1000.0), $5,
                'break_glass', 'Example incident response', $6,
                CASE WHEN $6 = 'requested' THEN NULL ELSE $7::uuid END,
                CASE WHEN $6 = 'requested' THEN NULL ELSE to_timestamp($3 / 1000.0) END,
                $8::uuid,
                CASE WHEN $6 = 'revoked' THEN to_timestamp($9 / 1000.0) END,
                CASE WHEN $6 = 'revoked' THEN $5::uuid END,
                CASE WHEN $6 = 'revoked' THEN 'incident_closed' END
           FROM core.roles r WHERE r.code = 'counsellor'
         RETURNING id::text`,
        [
          franchise,
          grantee.membershipId,
          options.fromMs,
          options.toMs,
          options.requestedBy ?? seeded.runbookA.personId,
          status,
          seeded.runbookB.personId,
          options.secondApprover === undefined ? auditorB.personId : options.secondApprover,
          options.revokedAtMs ?? null,
        ],
      );
      await owner.query('RESET ROLE');
      await owner.query('ALTER TABLE core.role_grants ENABLE TRIGGER role_grants_guard');
      await owner.query('ALTER TABLE core.role_grants ENABLE TRIGGER role_grants_catalog_guard');
      await owner.query('COMMIT');
      return rows[0]!.id;
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    }
  }

  async function contextOf(person: FakePerson) {
    const access = await loadCallerAccess(api.writer, person.personId);
    return staffContext(person.personId, access.tenantIds);
  }

  async function asPerson<T>(
    person: FakePerson,
    work: (tx: ContextTransaction) => Promise<T>,
  ): Promise<T> {
    return withTransactionContext(api.writer, await contextOf(person), work);
  }

  /**
   * An HQ person holding both roles of a catalog conflict, written with the
   * role-grant guards off (test-only): only the export rule can stop them.
   */
  async function conflictedHolder(roles: readonly string[], label: string): Promise<Member> {
    const holder = await member(HQ_TENANT_ID, label);
    await owner.query('BEGIN');
    try {
      await owner.query('ALTER TABLE core.role_grants DISABLE TRIGGER role_grants_guard');
      await owner.query('ALTER TABLE core.role_grants DISABLE TRIGGER role_grants_catalog_guard');
      await owner.query('SET ROLE fn_core_grants');
      for (const roleCode of roles) {
        await owner.query(
          `INSERT INTO core.role_grants (tenant_id, membership_id, role_id, valid_from,
                                         requested_by, status, approved_by, approved_at)
           SELECT $1, $2, r.id, now() - interval '1 hour', $3, 'approved', $4, now()
             FROM core.roles r WHERE r.code = $5`,
          [
            HQ_TENANT_ID,
            holder.membershipId,
            seeded.runbookA.personId,
            seeded.runbookB.personId,
            roleCode,
          ],
        );
      }
      await owner.query('RESET ROLE');
      await owner.query('ALTER TABLE core.role_grants ENABLE TRIGGER role_grants_guard');
      await owner.query('ALTER TABLE core.role_grants ENABLE TRIGGER role_grants_catalog_guard');
      await owner.query('COMMIT');
      return holder;
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    }
  }

  /** The current security auditors on HQ, sorted. */
  async function currentAuditors(): Promise<string[]> {
    const rows = await asIdentity<{ person_id: string }>(
      'SELECT a::text AS person_id FROM core.current_security_auditors() a ORDER BY 1',
      [],
    );
    return rows.map((row) => row.person_id);
  }

  /** The fixed code of a refused call (`core.<code>`). */
  async function refusal(call: Promise<unknown>): Promise<string | undefined> {
    return /(core\.[a-z_]+):/.exec((await failureOf(call)).message)?.[1];
  }

  /** Runs the worker sweep as app_worker; returns the reviews it opened. */
  async function sweep(): Promise<{ review_id_out: string; alerts_out: number }[]> {
    const worker = await connect('app_worker', DB);
    try {
      const { rows } = await worker.query<{ review_id_out: string; alerts_out: number }>(
        'SELECT review_id_out::text, alerts_out FROM core.open_break_glass_reviews(1000)',
      );
      return rows;
    } finally {
      await worker.end();
    }
  }

  function asIdentity<T extends pg.QueryResultRow>(text: string, values: unknown[]) {
    return asOwnerRole(
      DB,
      'fn_core_identity',
      async (client) => (await client.query<T>(text, values)).rows,
    );
  }

  async function reviewOf(grantId: string) {
    const [row] = await asIdentity<{ id: string; status: string; end_reason: string }>(
      `SELECT id::text, status, end_reason FROM core.break_glass_reviews WHERE grant_id = $1`,
      [grantId],
    );
    return row;
  }

  async function alertRecipients(column: 'review_id' | 'export_id', id: string) {
    const rows = await asIdentity<{ recipient: string }>(
      `SELECT recipient_person_id::text AS recipient FROM core.hq_access_alerts
        WHERE ${column} = $1 ORDER BY recipient_person_id`,
      [id],
    );
    return rows.map((row) => row.recipient);
  }

  async function auditOf(targetId: string) {
    const sealer = await connect('app_audit_sealer', DB);
    try {
      const result = await sealer.query<{
        action: string;
        severity: string;
        reason_code: string | null;
        actor_id: string | null;
      }>(
        `SELECT action, severity, reason_code, actor_id::text FROM audit.events
          WHERE target_id = $1 ORDER BY occurred_at, id`,
        [targetId],
      );
      return result.rows;
    } finally {
      await sealer.end();
    }
  }

  async function outboxCount(eventType: string, aggregateIds: readonly string[]) {
    const relay = await connect('app_outbox_relay', DB);
    try {
      const { rows } = await relay.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM core.outbox
          WHERE event_type = $1 AND aggregate_id = ANY ($2::uuid[])`,
        [eventType, aggregateIds],
      );
      return rows[0]!.n;
    } finally {
      await relay.end();
    }
  }

  /** core.has_permission() as fn_core_identity, whose policy sees every grant. */
  async function ownerHasPermission(personId: string, tenantId: string, code: string) {
    const [row] = await asIdentity<{ ok: boolean }>(
      'SELECT core.has_permission($1, $2, $3) AS ok',
      [personId, tenantId, code],
    );
    return row!.ok;
  }

  function record(by: FakePerson, reviewId: string, outcome: string, finding: string | null) {
    return asPerson(by, (tx) =>
      tx.execute(
        sql`SELECT core.record_break_glass_review(${reviewId}::uuid, ${outcome}, ${finding})`,
      ),
    );
  }

  function exportOf(
    by: FakePerson,
    overrides: Partial<Parameters<typeof requestDataExport>[1]> = {},
  ): Promise<string> {
    return asPerson(by, (tx) =>
      requestDataExport(tx, {
        tenantId: HQ_TENANT_ID,
        kind: 'finance_report',
        purposeCode: 'monthly_report',
        subjectCount: 10,
        tenantCount: 1,
        rowCount: 100,
        containsPersonalData: true,
        ...overrides,
      }),
    );
  }

  function decide(by: FakePerson, exportId: string, approve: boolean) {
    return asPerson(by, (tx) =>
      tx.execute(sql`SELECT core.decide_data_export(${exportId}::uuid, ${approve})`),
    );
  }

  async function exportStatus(exportId: string) {
    const [row] = await asIdentity<{ status: string }>(
      'SELECT status FROM core.data_exports WHERE id = $1',
      [exportId],
    );
    return row!.status;
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    owner = await connect(MIGRATOR_ROLE, DB);
    seeded = await seedOperator(DB, api, keyStore);
    franchise = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise');
    auditorA = await hqHolder(['security_auditor'], 'auditor-a');
    auditorB = await hqHolder(['security_auditor'], 'auditor-b');
    privacyOfficer = await hqHolder(['privacy_officer'], 'privacy-officer');
    financeOfficer = await hqHolder(['hq_finance_officer'], 'finance-officer');
    networkAdmin = await hqHolder(['hq_network_admin'], 'network-admin');
  });

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  describe('break-glass review (TEN-05)', () => {
    it('stops an expired break-glass grant from working, while a current one still works', async () => {
      const expired = await member(franchise, 'responder-expired');
      const current = await member(franchise, 'responder-current');
      const now = Date.now();
      await breakGlassGrant(expired, { fromMs: now - 2 * HOUR, toMs: now - HOUR });
      await breakGlassGrant(current, { fromMs: now - HOUR, toMs: now + HOUR });

      expect((await loadCallerAccess(api.writer, expired.personId)).grants).toEqual([]);
      expect(await ownerHasPermission(expired.personId, franchise, 'admissions.lead.manage')).toBe(
        false,
      );
      expect(
        (await loadCallerAccess(api.writer, current.personId)).grants.map((g) => g.kind),
      ).toEqual(['break_glass']);
      expect(await ownerHasPermission(current.personId, franchise, 'admissions.lead.manage')).toBe(
        true,
      );
    });

    it('opens one review per ended grant and alerts each independent security auditor once', async () => {
      const grantee = await member(franchise, 'responder');
      const now = Date.now();
      // auditorB is the grant's second approver, so it is never told.
      const grantId = await breakGlassGrant(grantee, { fromMs: now - 2 * HOUR, toMs: now - HOUR });

      const opened = await sweep();
      const review = await reviewOf(grantId);

      expect(review).toMatchObject({ status: 'pending', end_reason: 'expired' });
      const mine = opened.find((row) => row.review_id_out === review!.id);
      const expected = (await currentAuditors()).filter((id) => id !== auditorB.personId);
      expect(expected).toContain(auditorA.personId);
      expect(mine?.alerts_out).toBe(expected.length);
      expect(await alertRecipients('review_id', review!.id)).toEqual(expected);
      const alertIds = (
        await asIdentity<{ id: string }>(
          'SELECT id::text FROM core.hq_access_alerts WHERE review_id = $1',
          [review!.id],
        )
      ).map((row) => row.id);
      expect(await outboxCount('core.break_glass.review_due', alertIds)).toBe(expected.length);
      expect(await auditOf(grantId)).toEqual([
        {
          action: 'core.break_glass.review_opened',
          severity: 'high',
          reason_code: 'expired',
          actor_id: null,
        },
      ]);

      // The alert fires once: a second sweep opens nothing for this grant.
      const again = await sweep();
      expect(again.some((row) => row.review_id_out === review!.id)).toBe(false);
      expect(await alertRecipients('review_id', review!.id)).toEqual(expected);
    });

    it('reviews a revoked grant from its revocation, and never one that is still running or was never active', async () => {
      const revokedGrantee = await member(franchise, 'responder-revoked');
      const runningGrantee = await member(franchise, 'responder-running');
      const unapprovedGrantee = await member(franchise, 'responder-unapproved');
      const now = Date.now();
      const revoked = await breakGlassGrant(revokedGrantee, {
        fromMs: now - HOUR,
        toMs: now + HOUR,
        status: 'revoked',
        revokedAtMs: now - 60_000,
      });
      const running = await breakGlassGrant(runningGrantee, {
        fromMs: now - HOUR,
        toMs: now + HOUR,
      });
      const neverActive = await breakGlassGrant(unapprovedGrantee, {
        fromMs: now - 2 * HOUR,
        toMs: now - HOUR,
        status: 'requested',
        secondApprover: null,
      });

      await sweep();

      expect(await reviewOf(revoked)).toMatchObject({ end_reason: 'revoked' });
      expect(await reviewOf(running)).toBeUndefined();
      expect(await reviewOf(neverActive)).toBeUndefined();
    });

    it('raises an operational alert when no independent auditor can be told', async () => {
      const alerts: { code: string; subject?: string }[] = [];
      const pool = {
        query: async () => ({ rows: [{ review_id_out: randomUUID(), alerts_out: 0 }] }),
      } as unknown as Pick<pg.Pool, 'query'>;

      await openBreakGlassReviews(pool, (alert) => alerts.push(alert), 5);

      expect(alerts.map((alert) => alert.code)).toEqual(['identity-break-glass-unreviewed']);
    });

    it('lets only an independent security auditor record the review, once', async () => {
      const grantee = await member(franchise, 'responder-reviewed');
      const now = Date.now();
      const grantId = await breakGlassGrant(grantee, { fromMs: now - 2 * HOUR, toMs: now - HOUR });
      await sweep();
      const reviewId = (await reviewOf(grantId))!.id;

      // The second approver holds security_auditor but approved the grant.
      expect(await refusal(record(auditorB, reviewId, 'justified', null))).toBe(
        'core.review_by_approver',
      );
      expect(await refusal(record(grantee, reviewId, 'justified', null))).toBe(
        'core.permission_denied',
      );
      expect(await refusal(record(privacyOfficer, reviewId, 'justified', null))).toBe(
        'core.permission_denied',
      );
      expect(await refusal(record(auditorA, reviewId, 'not_justified', null))).toBe(
        'core.review_finding_required',
      );

      await record(auditorA, reviewId, 'not_justified', 'purpose_exceeded');

      expect(await refusal(record(auditorA, reviewId, 'justified', null))).toBe(
        'core.review_not_pending',
      );
      const [row] = await asIdentity<{ outcome: string; reviewed_by: string }>(
        'SELECT outcome, reviewed_by::text FROM core.break_glass_reviews WHERE id = $1',
        [reviewId],
      );
      expect(row).toEqual({ outcome: 'not_justified', reviewed_by: auditorA.personId });
      expect((await auditOf(grantId)).at(-1)).toEqual({
        action: 'core.break_glass.reviewed',
        severity: 'high',
        reason_code: 'purpose_exceeded',
        actor_id: auditorA.personId,
      });
    });

    it('never tells or lets review a security auditor who held or requested the access', async () => {
      // An HQ security auditor who also works in the franchise holds the
      // emergency access; another security auditor requested it.
      const grantee = await hqHolder(['security_auditor'], 'auditor-grantee');
      const requester = await hqHolder(['security_auditor'], 'auditor-requester');
      const franchiseSeat = randomUUID();
      await asOwnerRole(DB, 'fn_core_memberships', (client) =>
        client.query(
          `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
           VALUES ($1, $2, $3, 'staff', 'seed', now() - interval '1 day')`,
          [franchise, franchiseSeat, grantee.personId],
        ),
      );
      const now = Date.now();
      const grantId = await breakGlassGrant(
        { ...grantee, membershipId: franchiseSeat },
        { fromMs: now - 2 * HOUR, toMs: now - HOUR, requestedBy: requester.personId },
      );

      await sweep();
      const reviewId = (await reviewOf(grantId))!.id;

      const recipients = await alertRecipients('review_id', reviewId);
      expect(recipients).toContain(auditorA.personId);
      for (const excluded of [grantee, requester, auditorB]) {
        expect(recipients).not.toContain(excluded.personId);
      }
      expect(await refusal(record(grantee, reviewId, 'justified', null))).toBe(
        'core.review_by_grantee',
      );
      expect(await refusal(record(requester, reviewId, 'justified', null))).toBe(
        'core.review_by_approver',
      );
      expect(await refusal(record(auditorA, reviewId, 'justified', 'minor_overreach'))).toBe(
        'core.review_finding_unexpected',
      );
    });

    it('refuses a reviewer who was the grantee or an approver, even from the owner role', async () => {
      const grantee = await member(franchise, 'responder-check');
      const now = Date.now();
      const grantId = await breakGlassGrant(grantee, { fromMs: now - 2 * HOUR, toMs: now - HOUR });
      await sweep();
      const reviewId = (await reviewOf(grantId))!.id;

      for (const reviewer of [grantee.personId, seeded.runbookA.personId, auditorB.personId]) {
        const failure = await failureOf(
          asIdentity(
            `UPDATE core.break_glass_reviews SET status = 'reviewed', outcome = 'justified',
                    reviewed_by = $2, reviewed_at = now() WHERE id = $1`,
            [reviewId, reviewer],
          ),
        );
        expect(failure.message).toContain('break_glass_reviews_independent');
      }
    });

    it('shows the reviewer the purpose of the grant, and nobody else the reviews', async () => {
      const grantee = await member(franchise, 'responder-view');
      const now = Date.now();
      const grantId = await breakGlassGrant(grantee, { fromMs: now - 2 * HOUR, toMs: now - HOUR });
      await sweep();
      const reviewId = (await reviewOf(grantId))!.id;

      const rows = await asPerson(
        auditorA,
        async (tx) =>
          (
            await tx.execute<{ purpose_out: string; role_code_out: string }>(
              sql`SELECT purpose_out, role_code_out
                  FROM core.break_glass_reviews_view(${reviewId}::uuid, NULL, NULL, 1)`,
            )
          ).rows,
      );
      expect(rows).toEqual([
        { purpose_out: 'Example incident response', role_code_out: 'counsellor' },
      ]);
      expect(
        await refusal(
          asPerson(privacyOfficer, (tx) =>
            tx.execute(sql`SELECT * FROM core.break_glass_reviews_view(NULL, NULL, NULL, 10)`),
          ),
        ),
      ).toBe('core.permission_denied');
    });
  });

  describe('restricted exports (TEN-05, threat model Q-6)', () => {
    it('refuses to release an export without the second approval, then releases it within its size', async () => {
      const exportId = await exportOf(financeOfficer);

      expect(
        await refusal(
          asPerson(financeOfficer, (tx) =>
            releaseDataExport(tx, { exportId, subjectCount: 10, tenantCount: 1, rowCount: 100 }),
          ),
        ),
      ).toBe('core.export_not_approved');

      await decide(privacyOfficer, exportId, true);

      expect(
        await refusal(
          asPerson(financeOfficer, (tx) =>
            releaseDataExport(tx, { exportId, subjectCount: 11, tenantCount: 1, rowCount: 100 }),
          ),
        ),
      ).toBe('core.export_larger_than_approved');
      await asPerson(financeOfficer, (tx) =>
        releaseDataExport(tx, { exportId, subjectCount: 9, tenantCount: 1, rowCount: 90 }),
      );
      expect(await exportStatus(exportId)).toBe('ready');
      expect((await auditOf(exportId)).map((event) => event.action)).toEqual([
        'core.data_export.requested',
        'core.data_export.approved',
        'core.data_export.released',
      ]);
    });

    it('refuses to release a bulk export without the second approval (TEN-05 acceptance)', async () => {
      const requester = await hqHolder(['hq_finance_officer'], 'finance-bulk');
      const exportId = await exportOf(requester, { subjectCount: 501, rowCount: 501 });
      const release = () =>
        asPerson(requester, (tx) =>
          releaseDataExport(tx, { exportId, subjectCount: 501, tenantCount: 1, rowCount: 501 }),
        );

      expect(await refusal(release())).toBe('core.export_not_approved');
      await decide(auditorA, exportId, true);
      await release();
      expect(await exportStatus(exportId)).toBe('ready');
    });

    it('refuses a bulk export when no independent security auditor can be told (Q-6)', async () => {
      // Every security auditor grant is revoked inside one transaction that
      // is rolled back (test-only, guards off), and the request runs in it
      // as the function owner with the requester as the acting person.
      await owner.query('BEGIN');
      try {
        await owner.query('ALTER TABLE core.role_grants DISABLE TRIGGER role_grants_guard');
        await owner.query('ALTER TABLE core.role_grants DISABLE TRIGGER role_grants_catalog_guard');
        await owner.query('SET ROLE fn_core_grants');
        await owner.query(
          `UPDATE core.role_grants g
              SET status = 'revoked', revoked_at = now(), revoked_by = $1,
                  revoke_reason = 'test_only'
             FROM core.roles r
            WHERE r.id = g.role_id AND r.code = 'security_auditor' AND g.status = 'approved'`,
          [seeded.runbookA.personId],
        );
        await owner.query('RESET ROLE');
        await owner.query('SET ROLE fn_core_identity');
        await owner.query("SELECT set_config('app.person_id', $1, true)", [
          financeOfficer.personId,
        ]);
        const failure = await failureOf(
          owner.query(
            `SELECT core.request_data_export($1, 'finance_report', 'annual_report', 600, 1, 600,
                                             true)`,
            [HQ_TENANT_ID],
          ),
        );
        expect(failure.message).toContain('core.export_no_auditor');
      } finally {
        await owner.query('ROLLBACK');
      }
    });

    it('never lets the requester approve their own export (four-eyes)', async () => {
      const both = await conflictedHolder(['hq_network_admin', 'security_auditor'], 'both');
      const exportId = await exportOf(both, {
        kind: 'tenant_offboarding',
        tenantId: franchise,
        purposeCode: 'offboarding_handover',
      });

      expect(await refusal(decide(both, exportId, true))).toBe('core.export_approver_is_requester');
      expect(await refusal(decide(financeOfficer, exportId, true))).toBe('core.permission_denied');
      await decide(auditorA, exportId, false);
      expect(await exportStatus(exportId)).toBe('rejected');
      expect(await refusal(decide(auditorB, exportId, true))).toBe('core.export_not_pending');
    });

    it('keeps the decided_by <> requested_by rule for every writer', async () => {
      const exportId = await exportOf(financeOfficer);
      const failure = await failureOf(
        asIdentity(
          `UPDATE core.data_exports SET status = 'approved', decided_by = requested_by,
                  decided_at = now() WHERE id = $1`,
          [exportId],
        ),
      );
      expect(failure.message).toContain('data_exports_second_person');
    });

    it('audits a bulk export as high and alerts every security auditor except the requester', async () => {
      const exportId = await exportOf(networkAdmin, {
        kind: 'tenant_offboarding',
        tenantId: franchise,
        purposeCode: 'offboarding_handover',
        subjectCount: 501,
        rowCount: 501,
      });

      expect(await alertRecipients('export_id', exportId)).toEqual(await currentAuditors());
      expect(await auditOf(exportId)).toEqual([
        {
          action: 'core.data_export.requested',
          severity: 'high',
          reason_code: 'offboarding_handover',
          actor_id: networkAdmin.personId,
        },
      ]);
      // One open bulk export per requester at a time.
      expect(
        await refusal(
          exportOf(networkAdmin, {
            kind: 'tenant_offboarding',
            tenantId: franchise,
            purposeCode: 'offboarding_handover',
            subjectCount: 600,
          }),
        ),
      ).toBe('core.export_bulk_open');
    });

    it('limits the size of an export and the requests per requester (TEN-05)', async () => {
      const requester = await hqHolder(['hq_finance_officer'], 'finance-busy');

      expect(await refusal(exportOf(requester, { subjectCount: 50_001 }))).toBe(
        'core.export_too_large',
      );
      expect(await refusal(exportOf(requester, { rowCount: 500_001 }))).toBe(
        'core.export_too_large',
      );
      expect(await refusal(exportOf(requester, { tenantCount: 2, tenantId: franchise }))).toBe(
        'core.export_scope_invalid',
      );
      for (let index = 0; index < 10; index += 1) await exportOf(requester);
      expect(await refusal(exportOf(requester))).toBe('core.export_rate_limited');
    });

    it('needs the kind permission on the data tenant through a standard grant', async () => {
      expect(await refusal(exportOf(auditorA))).toBe('core.permission_denied');
      expect(
        await refusal(exportOf(financeOfficer, { kind: 'tenant_offboarding' as 'finance_report' })),
      ).toBe('core.permission_denied');
      expect(await refusal(exportOf(financeOfficer, { purposeCode: 'Monthly report' }))).toBe(
        'core.reason_invalid',
      );
    });

    it('expires a request nobody decided, and refuses a decision after its end', async () => {
      const exportId = await exportOf(financeOfficer);
      await asIdentity(
        `UPDATE core.data_exports SET expires_at = now() - interval '1 minute' WHERE id = $1`,
        [exportId],
      );

      expect(await refusal(decide(privacyOfficer, exportId, true))).toBe('core.export_expired');
      const worker = await connect('app_worker', DB);
      try {
        await worker.query('SELECT core.expire_data_exports(1000)');
      } finally {
        await worker.end();
      }
      expect(await exportStatus(exportId)).toBe('expired');
      expect((await auditOf(exportId)).at(-1)).toMatchObject({
        action: 'core.data_export.expired',
        reason_code: 'expired_unanswered',
        actor_id: null,
      });
    });

    it('shows approvers every export and others only their own', async () => {
      const exportId = await exportOf(financeOfficer);
      const read = (person: FakePerson) =>
        asPerson(person, async (tx) =>
          (
            await tx.execute<{ id_out: string }>(
              sql`SELECT id_out::text FROM core.data_exports_view(${exportId}::uuid, NULL, NULL, 1)`,
            )
          ).rows.map((row) => row.id_out),
        );

      expect(await read(privacyOfficer)).toEqual([exportId]);
      expect(await read(financeOfficer)).toEqual([exportId]);
      expect(await read(auditorA)).toEqual([exportId]);
      const other = await hqHolder(['hq_finance_officer'], 'finance-other');
      expect(await read(other)).toEqual([]);
    });
  });
});
