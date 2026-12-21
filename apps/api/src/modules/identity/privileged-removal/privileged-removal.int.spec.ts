import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  loadCallerAccess,
  withTransactionContext,
  type DatabaseClients,
} from '../../../platform/index.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  failureOf,
  fakeEmail,
  joinTenant,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  staffContext,
  type FakePerson,
  type SeededOperator,
} from '../../../platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from '../../../platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from '../../../platform/db/roles.js';
import { requestRoleGrant } from '../index.js';

// Two-person removal of HQ privileged holders against the real database
// (Milestone 1 task 4 "Tests"; decision log 2026-12-19, owner decision
// "removing HQ privileged holders"; OPS-05, SEC-02, TEN-05; threat model
// IDN-4, TOP-5, TOP-6). The rules live in core.request_privileged_removal(),
// core.approve_privileged_removal() and core.reject_privileged_removal()
// (migration 20261221040000); the fresh phishing-resistant step-up of the
// approval route is proven in src/staff-admin-slice.int.spec.ts and the
// alert email in src/modules/notifications/notifications.int.spec.ts.
// scratch_privileged_removal is used only by this file.

const DB = 'scratch_privileged_removal';

type Holder = FakePerson & { readonly membershipId: string; readonly grantIds: string[] };

describe('two-person removal of HQ privileged holders (Milestone 1 task 4)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let owner: pg.Client;
  let seeded: SeededOperator;
  let franchise: string;
  /** The HQ staff administrator who asks (seedOperator). */
  let requester: FakePerson;
  let privacyOfficer: Holder;
  let auditorA: Holder;
  let auditorB: Holder;
  let secondStaffAdmin: Holder;
  /** Holds privacy_officer and hq_staff_admin: may ask, never approve. */
  let staffAdminOfficer: Holder;
  /** Holds privacy_officer and academic_board, paired as a conflict after the grants. */
  let conflictedOfficer: Holder;

  /** A person with a seed membership on HQ and approved grants (the bootstrap runbook). */
  async function hqHolder(roles: readonly string[], label = 'holder'): Promise<Holder> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(label));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now())`,
        [HQ_TENANT_ID, membershipId, person.personId],
      ),
    );
    const grantIds: string[] = [];
    for (const roleCode of roles) {
      grantIds.push(
        await bootstrapGrant(DB, {
          tenantId: HQ_TENANT_ID,
          membershipId,
          roleCode,
          requestedBy: seeded.runbookA.personId,
          approvedBy: seeded.runbookB.personId,
        }),
      );
    }
    return { ...person, membershipId, grantIds };
  }

  /**
   * An approved break-glass privacy_officer grant on HQ. The guard never
   * allows break-glass on an inheriting HQ role, so it is written with the
   * guard off (test-only, this scratch copy): the removal checks must
   * refuse it even if one ever existed.
   */
  async function breakGlassOfficer(membershipId: string): Promise<string> {
    return grantWithGuardOff(membershipId, 'privacy_officer', { breakGlass: true });
  }

  /** An approved grant on an HQ membership, written with the role-grant guards off (test-only). */
  async function grantWithGuardOff(
    membershipId: string,
    roleCode: string,
    options: { readonly breakGlass?: boolean } = {},
  ): Promise<string> {
    const breakGlass = options.breakGlass === true;
    await owner.query('BEGIN');
    try {
      // Both grant guards: the approver rules and the catalog's scope rules.
      await owner.query('ALTER TABLE core.role_grants DISABLE TRIGGER role_grants_guard');
      await owner.query('ALTER TABLE core.role_grants DISABLE TRIGGER role_grants_catalog_guard');
      await owner.query('SET ROLE fn_core_grants');
      const { rows } = await owner.query<{ id: string }>(
        `INSERT INTO core.role_grants (tenant_id, membership_id, role_id, valid_from, valid_to,
                                       requested_by, kind, purpose, status, approved_by,
                                       approved_at, second_approver_id)
         SELECT $1, $2, r.id, now(), CASE WHEN $6 THEN now() + interval '1 hour' END, $3,
                CASE WHEN $6 THEN 'break_glass' ELSE 'standard' END,
                CASE WHEN $6 THEN 'Example incident response' END, 'approved', $4, now(),
                CASE WHEN $6 THEN $5::uuid END
           FROM core.roles r WHERE r.code = $7
         RETURNING id::text`,
        [
          HQ_TENANT_ID,
          membershipId,
          seeded.runbookA.personId,
          seeded.runbookB.personId,
          requester.personId,
          breakGlass,
          roleCode,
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

  async function requestRemoval(
    by: FakePerson,
    personId: string,
    reasonCode = 'left_hq',
  ): Promise<string> {
    return withTransactionContext(api.writer, await contextOf(by), async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT core.request_privileged_removal(${personId}::uuid, ${reasonCode})::text AS id`,
      );
      return result.rows[0]!.id;
    });
  }

  async function decide(by: FakePerson, requestId: string, action: 'approve' | 'reject') {
    return withTransactionContext(api.writer, await contextOf(by), (tx) =>
      action === 'approve'
        ? tx.execute(sql`SELECT core.approve_privileged_removal(${requestId}::uuid)`)
        : tx.execute(sql`SELECT core.reject_privileged_removal(${requestId}::uuid)`),
    );
  }

  /** The fixed code of a refused call (`core.<code>`). */
  async function refusal(call: Promise<unknown>): Promise<string | undefined> {
    return /(core\.[a-z_]+):/.exec((await failureOf(call)).message)?.[1];
  }

  /** Reads as fn_core_identity, whose policies see every row of these tables. */
  function asIdentity<T extends pg.QueryResultRow>(text: string, values: unknown[]) {
    return asOwnerRole(
      DB,
      'fn_core_identity',
      async (client) => (await client.query<T>(text, values)).rows,
    );
  }

  async function grantStates(personId: string) {
    return asIdentity<{ id: string; status: string; revoked_by: string | null }>(
      `SELECT g.id::text, g.status, g.revoked_by::text FROM core.role_grants g
         JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
        WHERE m.person_id = $1 ORDER BY g.id`,
      [personId],
    );
  }

  async function account(personId: string) {
    const [row] = await asIdentity<{ status: string; cutoff: Date | null }>(
      `SELECT status, tokens_revoked_before AS cutoff FROM core.accounts WHERE person_id = $1`,
      [personId],
    );
    return row!;
  }

  async function membershipStates(personId: string) {
    return asIdentity<{ tenant_id: string; status: string }>(
      `SELECT tenant_id::text, status FROM core.memberships WHERE person_id = $1 ORDER BY tenant_id`,
      [personId],
    );
  }

  async function auditActions(filter: { subject?: string; target?: string }) {
    const sealer = await connect('app_audit_sealer', DB);
    try {
      const result = await sealer.query<{
        action: string;
        actor_id: string | null;
        reason_code: string | null;
      }>(
        `SELECT action, actor_id::text, reason_code FROM audit.events
          WHERE ($1::uuid IS NULL OR subject_person_id = $1) AND ($2::uuid IS NULL OR target_id = $2)
          ORDER BY occurred_at, id`,
        [filter.subject ?? null, filter.target ?? null],
      );
      return result.rows;
    } finally {
      await sealer.end();
    }
  }

  async function outboxEvents(eventType: string, aggregateIds: readonly string[]) {
    const relay = await connect('app_outbox_relay', DB);
    try {
      const result = await relay.query<{ aggregate_id: string }>(
        `SELECT aggregate_id::text FROM core.outbox
          WHERE event_type = $1 AND aggregate_id = ANY ($2::uuid[]) ORDER BY id`,
        [eventType, aggregateIds],
      );
      return result.rows.map((row) => row.aggregate_id);
    } finally {
      await relay.end();
    }
  }

  async function accountIdsOf(personId: string): Promise<string[]> {
    const rows = await asIdentity<{ id: string }>(
      `SELECT id::text FROM core.accounts WHERE person_id = $1`,
      [personId],
    );
    return rows.map((row) => row.id);
  }

  async function alertRecipients(requestId: string) {
    const rows = await asIdentity<{ id: string; recipient: string }>(
      `SELECT id::text, recipient_person_id::text AS recipient
         FROM core.privileged_removal_alerts WHERE request_id = $1 ORDER BY recipient_person_id`,
      [requestId],
    );
    return rows;
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    owner = await connect(MIGRATOR_ROLE, DB);
    seeded = await seedOperator(DB, api, keyStore);
    requester = seeded.operator;
    franchise = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise');
    privacyOfficer = await hqHolder(['privacy_officer'], 'privacy-officer');
    auditorA = await hqHolder(['security_auditor'], 'auditor-a');
    auditorB = await hqHolder(['security_auditor'], 'auditor-b');
    secondStaffAdmin = await hqHolder(['hq_staff_admin'], 'staff-admin-2');
    staffAdminOfficer = await hqHolder(['privacy_officer', 'hq_staff_admin'], 'staff-officer');
    conflictedOfficer = await hqHolder(['privacy_officer', 'academic_board'], 'conflicted');
    // The catalog later pairs the two roles (as a control-plane change would,
    // test-only in this scratch copy): the grants already exist, so only the
    // approval check can catch it.
    const sync = await connect('app_refdata_sync', DB);
    try {
      await sync.query(
        `INSERT INTO core.role_conflicts (role_a_id, role_b_id, reason)
         SELECT LEAST(a.id, b.id), GREATEST(a.id, b.id), 'test_privacy_and_board'
           FROM core.roles a, core.roles b
          WHERE a.code = 'privacy_officer' AND b.code = 'academic_board'`,
      );
    } finally {
      await sync.end();
    }
  });

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  it('signs the target out at once, before any approval, and keeps their grants until then', async () => {
    const target = await hqHolder(['registrar'], 'registrar');
    const before = Date.now();

    const requestId = await requestRemoval(requester, target.personId, 'suspected_takeover');

    const state = await account(target.personId);
    expect(state.status).toBe('active');
    expect(state.cutoff!.getTime()).toBeGreaterThanOrEqual(before - 1_000);
    // The sign-out job starts from this event (it ends the Keycloak sessions).
    expect(
      await outboxEvents('core.account.tokens_revoked', await accountIdsOf(target.personId)),
    ).toHaveLength(1);
    expect((await grantStates(target.personId)).map((grant) => grant.status)).toEqual(['approved']);
    expect(await auditActions({ target: requestId })).toEqual([
      {
        action: 'core.privileged_removal.requested',
        actor_id: requester.personId,
        reason_code: 'suspected_takeover',
      },
    ]);
    expect(
      (await auditActions({ subject: target.personId })).filter(
        (event) => event.action === 'core.account.tokens_revoked',
      ),
    ).toEqual([
      {
        action: 'core.account.tokens_revoked',
        actor_id: requester.personId,
        reason_code: 'privileged_removal_requested',
      },
    ]);
    await decide(privacyOfficer, requestId, 'reject');
  });

  it('alerts every security auditor once per request, never the target', async () => {
    const target = await hqHolder(['platform_admin'], 'platform-admin');

    const requestId = await requestRemoval(requester, target.personId);
    // A second request while the first is open is refused and alerts nobody.
    expect(await refusal(requestRemoval(requester, target.personId))).toBe(
      'core.removal_already_requested',
    );

    const alerts = await alertRecipients(requestId);
    expect(alerts.map((alert) => alert.recipient).sort()).toEqual(
      [auditorA.personId, auditorB.personId].sort(),
    );
    expect(
      await outboxEvents(
        'core.privileged_removal.alert',
        alerts.map((alert) => alert.id),
      ),
    ).toHaveLength(2);

    // A security auditor under removal is not told about their own removal.
    const auditorTarget = await hqHolder(['security_auditor'], 'auditor-target');
    // Another staff administrator asks: one open request per requester.
    const own = await requestRemoval(staffAdminOfficer, auditorTarget.personId);
    expect((await alertRecipients(own)).map((alert) => alert.recipient)).not.toContain(
      auditorTarget.personId,
    );
    await decide(privacyOfficer, own, 'reject');
    await decide(privacyOfficer, requestId, 'reject');
  });

  it('never lets the target ask for or approve their own removal', async () => {
    // A staff administrator is an HQ privileged holder too.
    const requestId = await requestRemoval(requester, secondStaffAdmin.personId);
    expect(await refusal(requestRemoval(secondStaffAdmin, secondStaffAdmin.personId))).toBe(
      'core.removal_self',
    );
    // While their own removal is open they ask for nobody's.
    const other = await hqHolder(['examiner'], 'examiner');
    expect(await refusal(requestRemoval(secondStaffAdmin, other.personId))).toBe(
      'core.removal_actor_under_removal',
    );
    await decide(privacyOfficer, requestId, 'reject');

    const officerTarget = await hqHolder(['privacy_officer'], 'officer-target');
    const officerRequest = await requestRemoval(requester, officerTarget.personId);
    expect(await refusal(decide(officerTarget, officerRequest, 'approve'))).toBe(
      'core.removal_approver_is_target',
    );
    expect(await refusal(decide(officerTarget, officerRequest, 'reject'))).toBe(
      'core.removal_approver_is_target',
    );
    await decide(auditorA, officerRequest, 'reject');
  });

  it('never lets the requester approve', async () => {
    const target = await hqHolder(['registrar'], 'registrar');
    const requestId = await requestRemoval(staffAdminOfficer, target.personId);

    expect(await refusal(decide(staffAdminOfficer, requestId, 'approve'))).toBe(
      'core.removal_approver_is_requester',
    );
    expect(await refusal(decide(requester, requestId, 'approve'))).toBe(
      'core.removal_approver_not_allowed',
    );
    await decide(auditorB, requestId, 'reject');
  });

  it('refuses an approver without privacy_officer or security_auditor, another staff administrator included', async () => {
    const target = await hqHolder(['academic_board'], 'board');
    const registrar = await hqHolder(['registrar'], 'registrar');
    const requestId = await requestRemoval(requester, target.personId);

    for (const approver of [secondStaffAdmin, registrar]) {
      expect(await refusal(decide(approver, requestId, 'approve'))).toBe(
        'core.removal_approver_not_allowed',
      );
    }
    expect((await grantStates(target.personId)).map((grant) => grant.status)).toEqual(['approved']);
    await decide(privacyOfficer, requestId, 'reject');
  });

  it('refuses a conflicting approver: a staff administrator, or a role the catalog pairs', async () => {
    const target = await hqHolder(['registrar'], 'registrar');
    const requestId = await requestRemoval(requester, target.personId);

    expect(await refusal(decide(staffAdminOfficer, requestId, 'approve'))).toBe(
      'core.removal_approver_conflict',
    );
    expect(await refusal(decide(conflictedOfficer, requestId, 'approve'))).toBe(
      'core.removal_approver_conflict',
    );
    expect(await refusal(decide(conflictedOfficer, requestId, 'reject'))).toBe(
      'core.removal_approver_conflict',
    );
    await decide(privacyOfficer, requestId, 'reject');
  });

  it('does nothing for an expired request, and a new request replaces it', async () => {
    const target = await hqHolder(['examiner'], 'examiner');
    const requestId = await requestRemoval(requester, target.personId);
    // 24 hours pass (test-only: the table owner moves the end back).
    await owner.query(
      `UPDATE core.privileged_removal_requests SET expires_at = now() - interval '1 second'
        WHERE id = $1`,
      [requestId],
    );

    expect(await refusal(decide(privacyOfficer, requestId, 'approve'))).toBe(
      'core.removal_expired',
    );
    expect(await refusal(decide(privacyOfficer, requestId, 'reject'))).toBe('core.removal_expired');
    expect((await grantStates(target.personId)).map((grant) => grant.status)).toEqual(['approved']);
    expect((await account(target.personId)).status).toBe('active');
    expect((await membershipStates(target.personId)).map((row) => row.status)).toEqual(['active']);

    // The same requester waits 24 hours; another one may ask at once, and the
    // old request is marked expired with its audit event.
    expect(await refusal(requestRemoval(requester, target.personId))).toBe(
      'core.removal_cooling_down',
    );
    const second = await requestRemoval(staffAdminOfficer, target.personId);
    const [old] = await asIdentity<{ status: string }>(
      `SELECT status FROM core.privileged_removal_requests WHERE id = $1`,
      [requestId],
    );
    expect(old!.status).toBe('expired');
    expect((await auditActions({ target: requestId })).map((event) => event.action)).toEqual([
      'core.privileged_removal.requested',
      'core.privileged_removal.expired',
    ]);
    await decide(privacyOfficer, second, 'reject');
  });

  it('refuses a decision that waited on the locks past the request end (expiry checked by the clock after the locks)', async () => {
    // The order of events is fixed by the locks, not by timing: the
    // decision's transaction starts and waits on the requests' advisory lock
    // (738685, 12), the end then passes, and only then does it get the lock.
    const decideAfterLockWait = async (requestId: string, call: () => Promise<unknown>) => {
      const holder = await connect(MIGRATOR_ROLE, DB);
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(738685, 12)');
        const outcome = refusal(call());
        for (;;) {
          const { rows } = await owner.query<{ waiting: number }>(
            `SELECT count(*)::int AS waiting FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                AND classid = 738685 AND objid = 12 AND objsubid = 2`,
          );
          if (rows[0]!.waiting > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        // The request ends now, after the waiting transaction started, so its
        // now() is still before the end (test-only: the table owner moves it;
        // the waiter holds no row lock yet).
        await owner.query(
          `UPDATE core.privileged_removal_requests SET expires_at = clock_timestamp()
            WHERE id = $1`,
          [requestId],
        );
        await holder.query('COMMIT');
        return await outcome;
      } finally {
        await holder.end();
      }
    };

    const target = await hqHolder(['examiner'], 'examiner');
    const asker = await hqHolder(['hq_staff_admin'], 'asker');
    const requestId = await requestRemoval(asker, target.personId);
    expect(
      await decideAfterLockWait(requestId, () => decide(privacyOfficer, requestId, 'approve')),
    ).toBe('core.removal_expired');
    expect((await grantStates(target.personId)).map((grant) => grant.status)).toEqual(['approved']);
    expect((await account(target.personId)).status).toBe('active');
    expect((await membershipStates(target.personId)).map((row) => row.status)).toEqual(['active']);

    const rejected = await hqHolder(['registrar'], 'registrar');
    const otherAsker = await hqHolder(['hq_staff_admin'], 'asker');
    const rejectId = await requestRemoval(otherAsker, rejected.personId);
    expect(
      await decideAfterLockWait(rejectId, () => decide(privacyOfficer, rejectId, 'reject')),
    ).toBe('core.removal_expired');

    // A suspected takeover of an approver is never confirmed after its end.
    const officer = await hqHolder(['privacy_officer'], 'suspected-officer');
    const takeoverAsker = await hqHolder(['hq_staff_admin'], 'asker');
    const takeover = await requestRemoval(takeoverAsker, officer.personId, 'suspected_takeover');
    expect(
      await decideAfterLockWait(takeover, async () =>
        withTransactionContext(api.writer, await contextOf(auditorA), (tx) =>
          tx.execute(sql`SELECT core.confirm_privileged_removal_suspension(${takeover}::uuid)`),
        ),
      ),
    ).toBe('core.removal_expired');

    const rows = await asIdentity<{
      status: string;
      decided_by: string | null;
      confirmed: boolean;
    }>(
      `SELECT status, decided_by::text, suspension_confirmed_at IS NOT NULL AS confirmed
         FROM core.privileged_removal_requests WHERE id = ANY ($1::uuid[]) ORDER BY id`,
      [[requestId, rejectId, takeover]],
    );
    expect(rows).toEqual([
      { status: 'pending', decided_by: null, confirmed: false },
      { status: 'pending', decided_by: null, confirmed: false },
      { status: 'pending', decided_by: null, confirmed: false },
    ]);
  });

  it('limits a requester: one open request, and 24 hours after a refusal for the same person (S1)', async () => {
    const asker = await hqHolder(['hq_staff_admin'], 'asker');
    const first = await hqHolder(['registrar'], 'registrar');
    const second = await hqHolder(['academic_board'], 'board');

    const requestId = await requestRemoval(asker, first.personId);
    expect(await refusal(requestRemoval(asker, second.personId))).toBe(
      'core.removal_requester_busy',
    );
    await decide(privacyOfficer, requestId, 'reject');

    expect(await refusal(requestRemoval(asker, first.personId))).toBe('core.removal_cooling_down');
    const other = await requestRemoval(asker, second.personId);
    await decide(privacyOfficer, other, 'reject');
  });

  it('flags a person named again within 7 days in the audit trail (S1)', async () => {
    const target = await hqHolder(['registrar'], 'registrar');
    const firstRequest = await requestRemoval(requester, target.personId);
    await decide(privacyOfficer, firstRequest, 'reject');

    const again = await requestRemoval(staffAdminOfficer, target.personId);

    expect(
      (await auditActions({ target: firstRequest })).map((event) => event.action),
    ).not.toContain('core.privileged_removal.repeated');
    expect(
      (await auditActions({ target: again })).find(
        (event) => event.action === 'core.privileged_removal.repeated',
      ),
    ).toEqual({
      action: 'core.privileged_removal.repeated',
      actor_id: staffAdminOfficer.personId,
      reason_code: 'repeated_within_7_days',
    });
    await decide(privacyOfficer, again, 'reject');
  });

  it('lets a decider under an open request decide other requests (S1: no lockout of approvers)', async () => {
    const officer = await hqHolder(['privacy_officer'], 'officer-under-request');
    const target = await hqHolder(['examiner'], 'examiner');
    const againstOfficer = await requestRemoval(requester, officer.personId, 'left_hq');
    const againstTarget = await requestRemoval(staffAdminOfficer, target.personId, 'left_hq');

    await decide(officer, againstTarget, 'reject');

    const [row] = await asIdentity<{ status: string; decided_by: string }>(
      `SELECT status, decided_by::text FROM core.privileged_removal_requests WHERE id = $1`,
      [againstTarget],
    );
    expect(row).toEqual({ status: 'rejected', decided_by: officer.personId });
    await decide(auditorA, againstOfficer, 'reject');
  });

  it('suspends the grants of a suspected takeover while pending, and restores them on refusal (S4)', async () => {
    const suspect = await hqHolder(['hq_staff_admin'], 'suspect');
    // One suspected-takeover request per requester per 24 hours: a fresh one.
    const asker = await hqHolder(['hq_staff_admin'], 'asker');
    const holds = async () => {
      const [row] = await asIdentity<{ allowed: boolean }>(
        `SELECT core.has_permission($1, $2, 'core.person.offboard') AS allowed`,
        [suspect.personId, HQ_TENANT_ID],
      );
      return row!.allowed;
    };
    const liveGrants = async () =>
      (await loadCallerAccess(api.writer, suspect.personId)).grants.map((grant) => grant.id);
    expect(await holds()).toBe(true);

    const takeover = await requestRemoval(asker, suspect.personId, 'suspected_takeover');
    expect(await holds()).toBe(false);
    expect(await liveGrants()).toEqual([]);
    // Nor can the suspect ask for anyone's removal meanwhile.
    expect(await refusal(requestRemoval(suspect, privacyOfficer.personId))).toBe(
      'core.permission_denied',
    );
    await decide(privacyOfficer, takeover, 'reject');
    expect(await holds()).toBe(true);
    expect(await liveGrants()).toEqual(suspect.grantIds);

    // Any other reason only signs the person out: the grants still count.
    const leaving = await requestRemoval(staffAdminOfficer, suspect.personId, 'left_hq');
    expect(await holds()).toBe(true);
    expect(await liveGrants()).toEqual(suspect.grantIds);
    await decide(privacyOfficer, leaving, 'reject');
  });

  it('suspends every non-learner grant of a suspected takeover: HQ, franchise, privileged or not (round 2)', async () => {
    // A registrar who is also an academic reviewer, a franchise
    // administrator and a student. Learner roles (scope self) are never
    // granted through the grant functions today (their access comes from
    // person links), so the student grant is written with the guards off
    // (test-only): the suspension must still leave such a grant alone.
    const suspect = await hqHolder(['registrar', 'academic_reviewer'], 'registrar-reviewer');
    const studentGrant = await grantWithGuardOff(suspect.membershipId, 'student');
    const franchiseMembership = await joinTenant(
      api,
      await contextOf(requester),
      api,
      keyStore,
      suspect,
      franchise,
    );
    const franchiseGrant = await bootstrapGrant(DB, {
      tenantId: franchise,
      membershipId: franchiseMembership,
      roleCode: 'franchise_admin',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    const asker = await hqHolder(['hq_staff_admin'], 'asker');
    const allowed = async (tenantId: string, code: string) => {
      const [row] = await asIdentity<{ allowed: boolean }>(
        `SELECT core.has_permission($1, $2, $3) AS allowed`,
        [suspect.personId, tenantId, code],
      );
      return row!.allowed;
    };
    const liveGrants = async () =>
      (await loadCallerAccess(api.writer, suspect.personId)).grants.map((grant) => grant.id).sort();
    const allGrants = [...suspect.grantIds, franchiseGrant, studentGrant].sort();
    expect(await liveGrants()).toEqual(allGrants);
    expect(await allowed(franchise, 'core.person.offboard')).toBe(true);
    expect(await allowed(HQ_TENANT_ID, 'curriculum.version.review')).toBe(true);

    const takeover = await requestRemoval(asker, suspect.personId, 'suspected_takeover');

    // Learner grants stay (FMS-08, REG-06); every staff grant drops.
    expect(await liveGrants()).toEqual([studentGrant]);
    expect(await allowed(HQ_TENANT_ID, 'sis.record.read_own')).toBe(true);
    expect(await allowed(franchise, 'core.person.offboard')).toBe(false);
    expect(await allowed(HQ_TENANT_ID, 'curriculum.version.review')).toBe(false);
    expect(await allowed(HQ_TENANT_ID, 'sis.record.manage')).toBe(false);
    await decide(privacyOfficer, takeover, 'reject');
    expect(await liveGrants()).toEqual(allGrants);
    expect(await allowed(franchise, 'core.person.offboard')).toBe(true);
  });

  it('suspends a suspected approver only after a second approver confirms, and alerts (round 2)', async () => {
    const officer = await hqHolder(['privacy_officer'], 'suspected-officer');
    const asker = await hqHolder(['hq_staff_admin'], 'asker');
    const holds = async () => {
      const [row] = await asIdentity<{ allowed: boolean }>(
        `SELECT core.has_permission($1, $2, 'privacy.dsr.manage') AS allowed`,
        [officer.personId, HQ_TENANT_ID],
      );
      return row!.allowed;
    };

    const takeover = await requestRemoval(asker, officer.personId, 'suspected_takeover');

    // Until confirmed only the cut-off applies: the officer still decides.
    expect(await holds()).toBe(true);
    expect(
      (await auditActions({ target: takeover })).find(
        (event) => event.action === 'core.privileged_removal.approver_named',
      ),
    ).toEqual({
      action: 'core.privileged_removal.approver_named',
      actor_id: asker.personId,
      reason_code: 'suspension_needs_confirmation',
    });
    const confirm = async (by: FakePerson) =>
      withTransactionContext(api.writer, await contextOf(by), (tx) =>
        tx.execute(sql`SELECT core.confirm_privileged_removal_suspension(${takeover}::uuid)`),
      );
    expect(await refusal(confirm(asker))).toBe('core.removal_approver_is_requester');
    expect(await refusal(confirm(officer))).toBe('core.removal_approver_is_target');
    expect(await refusal(confirm(secondStaffAdmin))).toBe('core.removal_approver_not_allowed');

    const cutoffBefore = (await account(officer.personId)).cutoff!;
    await confirm(auditorA);

    expect(await holds()).toBe(false);
    // Confirming signs the officer out again (round 3, R2-N2).
    expect((await account(officer.personId)).cutoff!.getTime()).toBeGreaterThan(
      cutoffBefore.getTime(),
    );
    expect(
      (await auditActions({ subject: officer.personId })).filter(
        (event) => event.reason_code === 'suspension_confirmed',
      ),
    ).toEqual([
      {
        action: 'core.account.tokens_revoked',
        actor_id: auditorA.personId,
        reason_code: 'suspension_confirmed',
      },
    ]);
    expect(await refusal(confirm(auditorB))).toBe('core.removal_suspension_not_pending');
    expect((await auditActions({ target: takeover })).map((event) => event.action)).toContain(
      'core.privileged_removal.suspension_confirmed',
    );
    // A suspended approver decides nothing (round 2, test 3).
    const target = await hqHolder(['examiner'], 'examiner');
    const other = await requestRemoval(requester, target.personId);
    expect(await refusal(decide(officer, other, 'approve'))).toBe(
      'core.removal_approver_not_allowed',
    );
    await decide(auditorB, other, 'reject');
    await decide(auditorB, takeover, 'reject');
    expect(await holds()).toBe(true);
  });

  it('suspends a non-approver at once, and allows one suspected-takeover request per requester per 24 hours (round 2)', async () => {
    const asker = await hqHolder(['hq_staff_admin'], 'asker');
    const first = await hqHolder(['registrar'], 'registrar');
    const second = await hqHolder(['academic_board'], 'board');
    const takeover = await requestRemoval(asker, first.personId, 'suspected_takeover');
    const [row] = await asIdentity<{ needs: boolean }>(
      `SELECT suspension_needs_confirmation AS needs FROM core.privileged_removal_requests
        WHERE id = $1`,
      [takeover],
    );
    expect(row!.needs).toBe(false);
    await decide(privacyOfficer, takeover, 'reject');

    expect(await refusal(requestRemoval(asker, second.personId, 'suspected_takeover'))).toBe(
      'core.removal_takeover_limit',
    );
    const leaving = await requestRemoval(asker, second.personId, 'left_hq');
    await decide(privacyOfficer, leaving, 'reject');
  });

  it('delays a suspension only for an approver who could decide: not for a break-glass, not-yet-valid or conflicted approver (round 3, P4)', async () => {
    const breakGlassHolder = await hqHolder([], 'break-glass-holder');
    await breakGlassOfficer(breakGlassHolder.membershipId);
    const futureHolder = await hqHolder([], 'future-holder');
    await asOwnerRole(DB, 'fn_core_grants', async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO core.role_grants (tenant_id, membership_id, role_id, valid_from, requested_by)
         SELECT $1, $2, r.id, now() + interval '1 day', $3 FROM core.roles r
          WHERE r.code = 'privacy_officer'
         RETURNING id::text`,
        [HQ_TENANT_ID, futureHolder.membershipId, seeded.runbookA.personId],
      );
      await client.query(
        `UPDATE core.role_grants SET status = 'approved', approved_by = $3, approved_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [HQ_TENANT_ID, rows[0]!.id, seeded.runbookB.personId],
      );
    });
    const needs = async (requestId: string) => {
      const [row] = await asIdentity<{ needs: boolean }>(
        `SELECT suspension_needs_confirmation AS needs FROM core.privileged_removal_requests
          WHERE id = $1`,
        [requestId],
      );
      return row!.needs;
    };

    // A privacy officer who also holds a duty in conflict (staff
    // administration, or a role the catalog pairs) could never decide, so
    // they are suspended at once too (final review).
    const staffAdminAndOfficer = await hqHolder(
      ['privacy_officer', 'hq_staff_admin'],
      'officer-admin',
    );
    for (const holder of [
      breakGlassHolder,
      futureHolder,
      staffAdminAndOfficer,
      conflictedOfficer,
    ]) {
      const asker = await hqHolder(['hq_staff_admin'], 'asker');
      const takeover = await requestRemoval(asker, holder.personId, 'suspected_takeover');
      expect(await needs(takeover)).toBe(false);
      await decide(privacyOfficer, takeover, 'reject');
    }
  });

  it('never expires an unanswered suspected takeover silently on the request path (round 3, R2-S1)', async () => {
    const target = await hqHolder(['examiner'], 'examiner');
    const asker = await hqHolder(['hq_staff_admin'], 'asker');
    const takeover = await requestRemoval(asker, target.personId, 'suspected_takeover');
    await owner.query(
      `UPDATE core.privileged_removal_requests SET expires_at = now() - interval '1 second'
        WHERE id = $1`,
      [takeover],
    );

    // Another requester names the same person: the old request expires here.
    const next = await requestRemoval(staffAdminOfficer, target.personId, 'left_hq');

    expect(await outboxEvents('core.privileged_removal.expired_unanswered', [takeover])).toEqual([
      takeover,
    ]);
    const worker = await connect('app_worker', DB);
    try {
      const { rows } = await worker.query<{ unanswered_out: boolean }>(
        'SELECT unanswered_out FROM core.privileged_removal_unanswered($1)',
        [takeover],
      );
      expect(rows).toEqual([{ unanswered_out: true }]);
    } finally {
      await worker.end();
    }
    expect(await outboxEvents('core.privileged_removal.expired_unanswered', [next])).toEqual([]);
    await decide(privacyOfficer, next, 'reject');
  });

  it('the worker sweep expires requests past their end, audited as the system (round 2)', async () => {
    const target = await hqHolder(['examiner'], 'examiner');
    const asker = await hqHolder(['hq_staff_admin'], 'asker');
    const requestId = await requestRemoval(asker, target.personId, 'suspected_takeover');
    await owner.query(
      `UPDATE core.privileged_removal_requests SET expires_at = now() - interval '1 second'
        WHERE id = $1`,
      [requestId],
    );
    const worker = await connect('app_worker', DB);
    let swept: { request_id_out: string; reason_code_out: string }[];
    try {
      swept = (
        await worker.query<{ request_id_out: string; reason_code_out: string }>(
          'SELECT request_id_out::text, reason_code_out FROM core.expire_privileged_removals(100)',
        )
      ).rows;
    } finally {
      await worker.end();
    }

    expect(swept).toContainEqual({
      request_id_out: requestId,
      reason_code_out: 'suspected_takeover',
    });
    const [row] = await asIdentity<{ status: string }>(
      `SELECT status FROM core.privileged_removal_requests WHERE id = $1`,
      [requestId],
    );
    expect(row!.status).toBe('expired');
    expect(
      (await auditActions({ target: requestId })).find(
        (event) => event.action === 'core.privileged_removal.expired',
      ),
    ).toEqual({
      action: 'core.privileged_removal.expired',
      actor_id: null,
      reason_code: 'expired_unanswered',
    });
    // The suspension ended with it.
    expect((await loadCallerAccess(api.writer, target.personId)).grants).toHaveLength(1);
  });

  it('closes the open requests a removed person filed, and refuses an approval once the requester lost the duty (S3)', async () => {
    const leaver = await hqHolder(['hq_staff_admin'], 'leaving-staff-admin');
    const named = await hqHolder(['registrar'], 'registrar');
    const filedByLeaver = await requestRemoval(leaver, named.personId);
    const removal = await requestRemoval(requester, leaver.personId);

    await decide(auditorB, removal, 'approve');

    const [closed] = await asIdentity<{
      status: string;
      decided_by: string | null;
      decision_reason: string;
    }>(
      `SELECT status, decided_by::text, decision_reason FROM core.privileged_removal_requests
        WHERE id = $1`,
      [filedByLeaver],
    );
    expect(closed).toEqual({
      status: 'rejected',
      decided_by: null,
      decision_reason: 'requester_removed',
    });
    expect(
      (await auditActions({ target: filedByLeaver })).map((event) => event.reason_code),
    ).toEqual(['left_hq', 'requester_removed']);
    expect((await grantStates(named.personId)).map((grant) => grant.status)).toEqual(['approved']);

    // A requester whose permission ends before the decision.
    const asker = await hqHolder(['hq_staff_admin'], 'asker');
    const target = await hqHolder(['academic_board'], 'board');
    const pending = await requestRemoval(asker, target.personId);
    await asOwnerRole(DB, 'fn_core_grants', (client) =>
      client.query(
        `UPDATE core.role_grants SET status = 'revoked', revoked_at = now(), revoked_by = $2,
                                     revoke_reason = 'role_changed'
          WHERE tenant_id = $1 AND id = $3`,
        [HQ_TENANT_ID, seeded.runbookA.personId, asker.grantIds[0]],
      ),
    );
    expect(await refusal(decide(privacyOfficer, pending, 'approve'))).toBe(
      'core.removal_requester_not_allowed',
    );
    await decide(privacyOfficer, pending, 'reject');
  });

  it('never counts a break-glass grant of an approving role', async () => {
    const officer = await hqHolder([], 'break-glass-officer');
    await breakGlassOfficer(officer.membershipId);
    const target = await hqHolder(['registrar'], 'registrar');
    const requestId = await requestRemoval(requester, target.personId);

    expect(await refusal(decide(officer, requestId, 'approve'))).toBe(
      'core.removal_approver_not_allowed',
    );
    await decide(privacyOfficer, requestId, 'reject');
  });

  it('keeps a learner account active: grants and memberships go, tokens are cut off (FMS-08, REG-06)', async () => {
    const learner = await hqHolder(['examiner'], 'examiner-and-student');
    // A student link in a franchise (test-only, as the link owner: the SIS
    // source of student links comes in a later task).
    await asOwnerRole(DB, 'fn_core_person_links', (client) =>
      client.query(
        `INSERT INTO core.person_tenant_links (tenant_id, person_id, reason, source_ref_id,
                                               source_event_id, valid_from)
         VALUES ($1, $2, 'student', $3, $4, now())`,
        [franchise, learner.personId, randomUUID(), randomUUID()],
      ),
    );
    const requestId = await requestRemoval(requester, learner.personId, 'left_hq');
    const cutoffAtRequest = (await account(learner.personId)).cutoff!;

    await decide(privacyOfficer, requestId, 'approve');

    const after = await account(learner.personId);
    expect(after.status).toBe('active');
    expect(after.cutoff!.getTime()).toBeGreaterThanOrEqual(cutoffAtRequest.getTime());
    expect((await grantStates(learner.personId)).map((grant) => grant.status)).toEqual(['revoked']);
    expect((await membershipStates(learner.personId)).map((row) => row.status)).toEqual(['ended']);
    const actions = (await auditActions({ subject: learner.personId })).map(
      (event) => event.action,
    );
    expect(actions.filter((action) => action === 'core.account.tokens_revoked')).toHaveLength(2);
    expect(actions).not.toContain('core.account.locked');
    const studentLinks = await asIdentity<{ open: boolean }>(
      `SELECT (valid_to IS NULL OR valid_to > now()) AS open FROM core.person_tenant_links
        WHERE person_id = $1 AND reason = 'student'`,
      [learner.personId],
    );
    expect(studentLinks).toEqual([{ open: true }]);
  });

  it('shows approvers every request and a requester only their own', async () => {
    const asker = await hqHolder(['hq_staff_admin'], 'asker');
    const target = await hqHolder(['registrar'], 'registrar');
    const mine = await requestRemoval(asker, target.personId);
    const view = async (person: FakePerson) =>
      withTransactionContext(
        api.writer,
        await contextOf(person),
        async (tx) =>
          (
            await tx.execute<{ id: string; requested_by: string }>(
              sql`SELECT id_out::text AS id, requested_by_out::text AS requested_by
                  FROM core.privileged_removal_requests_view(NULL, NULL, 101)`,
            )
          ).rows,
      );

    const own = await view(asker);
    const all = await view(auditorA);

    expect(own.map((row) => row.id)).toEqual([mine]);
    expect(all.map((row) => row.id)).toContain(mine);
    expect(new Set(all.map((row) => row.requested_by)).size).toBeGreaterThan(1);
    await decide(privacyOfficer, mine, 'reject');
  });

  it('approval revokes the grants, locks the accounts and ends every membership, each with its audit event', async () => {
    const target = await hqHolder(['registrar'], 'registrar');
    // The target also works for a franchise (invitation: a staff link), and
    // has a grant request of their own in flight.
    const franchiseMembership = await joinTenant(
      api,
      await contextOf(requester),
      api,
      keyStore,
      target,
      franchise,
    );
    const colleague = await hqHolder([], 'colleague');
    const pendingGrant = await withTransactionContext(api.writer, await contextOf(target), (tx) =>
      requestRoleGrant(tx, {
        tenantId: HQ_TENANT_ID,
        membershipId: colleague.membershipId,
        roleCode: 'academic_reviewer',
      }),
    );
    const requestId = await requestRemoval(requester, target.personId, 'left_hq');

    await decide(auditorA, requestId, 'approve');

    expect(await grantStates(target.personId)).toEqual([
      { id: target.grantIds[0], status: 'revoked', revoked_by: auditorA.personId },
    ]);
    expect((await account(target.personId)).status).toBe('locked');
    expect((await membershipStates(target.personId)).map((row) => row.status)).toEqual([
      'ended',
      'ended',
    ]);
    const links = await asIdentity<{ open: boolean }>(
      `SELECT (valid_to IS NULL OR valid_to > now()) AS open FROM core.person_tenant_links
        WHERE person_id = $1 AND reason = 'staff'`,
      [target.personId],
    );
    expect(links.every((link) => !link.open)).toBe(true);
    // Nothing the target started can be finished later (runbook step 4).
    const [pending] = await asIdentity<{ status: string }>(
      `SELECT status FROM core.role_grants WHERE id = $1`,
      [pendingGrant],
    );
    expect(pending!.status).toBe('rejected');
    const actions = (await auditActions({ subject: target.personId })).map((event) => event.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'core.privileged_removal.approved',
        'core.role_grant.revoked',
        'core.account.locked',
        'core.membership.ended',
      ]),
    );
    expect(actions.filter((action) => action === 'core.membership.ended')).toHaveLength(2);
    expect(
      (await auditActions({ target: target.grantIds[0]! })).find(
        (event) => event.action === 'core.role_grant.revoked',
      ),
    ).toEqual({
      action: 'core.role_grant.revoked',
      actor_id: auditorA.personId,
      reason_code: 'left_hq',
    });
    expect(
      (await auditActions({ target: franchiseMembership })).map((event) => event.action),
    ).toContain('core.membership.ended');
    // The login-policy sync and the OpenFGA sync follow from these events.
    expect(await outboxEvents('core.role_grant.revoked', target.grantIds)).toHaveLength(1);

    // Approved once: a second decision changes nothing.
    expect(await refusal(decide(privacyOfficer, requestId, 'approve'))).toBe(
      'core.removal_not_pending',
    );
  });

  it('a refusal keeps the grants, and the request cannot be approved afterwards', async () => {
    const target = await hqHolder(['examiner'], 'examiner');
    const requestId = await requestRemoval(requester, target.personId);

    await decide(privacyOfficer, requestId, 'reject');

    expect((await grantStates(target.personId)).map((grant) => grant.status)).toEqual(['approved']);
    expect((await account(target.personId)).status).toBe('active');
    expect(await refusal(decide(auditorA, requestId, 'approve'))).toBe('core.removal_not_pending');
    expect((await auditActions({ target: requestId })).map((event) => event.action)).toEqual([
      'core.privileged_removal.requested',
      'core.privileged_removal.rejected',
    ]);
  });

  it('keeps tenant walls: only HQ staff administrators ask, only for HQ privileged holders', async () => {
    const admin = await registerFakePerson(api, keyStore, fakeEmail('franchise-admin'));
    const membershipId = await joinTenant(
      api,
      await contextOf(requester),
      api,
      keyStore,
      admin,
      franchise,
    );
    await bootstrapGrant(DB, {
      tenantId: franchise,
      membershipId,
      roleCode: 'franchise_admin',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    const target = await hqHolder(['registrar'], 'registrar');

    // A franchise administrator holds core.person.offboard on the franchise only.
    expect(await refusal(requestRemoval(admin, target.personId))).toBe('core.permission_denied');
    // A franchise administrator is privileged, but not at HQ: the normal
    // offboarding path removes them.
    expect(await refusal(requestRemoval(requester, admin.personId))).toBe(
      'core.removal_target_not_privileged',
    );
    expect(await refusal(requestRemoval(requester, randomUUID()))).toBe(
      'core.removal_target_not_privileged',
    );
    // Only the people who ask or decide read the requests.
    expect(
      await refusal(
        withTransactionContext(api.writer, await contextOf(admin), (tx) =>
          tx.execute(sql`SELECT * FROM core.privileged_removal_requests_view(NULL, NULL, 10)`),
        ),
      ),
    ).toBe('core.permission_denied');
  });

  it('gives app roles no direct access to the requests, the alerts or the helpers', async () => {
    const client = await connect('app_api', DB);
    try {
      for (const statement of [
        'SELECT 1 FROM core.privileged_removal_requests',
        'SELECT 1 FROM core.privileged_removal_alerts',
        `SELECT core.privileged_removal_grants('${randomUUID()}')`,
        `SELECT core.privileged_removal_memberships('${randomUUID()}', true)`,
        `SELECT * FROM core.privileged_removal_alert('${randomUUID()}')`,
      ]) {
        expect((await failureOf(client.query(statement))).code).toBe('42501');
      }
    } finally {
      await client.end();
    }
  });
});
