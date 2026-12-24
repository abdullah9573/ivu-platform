import { randomUUID } from 'node:crypto';
import type { TenantStatus } from '@ivu/contracts';
import { sql, type SQL } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  LOGIN_ROLES,
  idempotencyRequestHash,
  loadCallerAccess,
  validateOutboxPayload,
  withTransactionContext,
  type DatabaseClients,
  type TransactionContext,
} from '../../../platform/index.js';
import { checkCrossTenantIsolation } from '../../../platform/db/testing/cross-tenant-kit.js';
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
} from '../../../platform/db/testing/identity-fixtures.js';
import { hqContext } from '../../../platform/db/testing/tenancy-fixtures.js';
import { createTestClients } from '../../../platform/db/testing/test-database.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import {
  TENANT_STATUSES,
  TenantLifecycleRefusedError,
  approveTenantStatusChange,
  assertTenantMayEnrol,
  assertTenantMayRecruit,
  listPendingLifecycleChanges,
  readTenantStatusChange,
  rejectTenantStatusChange,
  requestTenantStatusChange,
  reviewTenantSuspension,
  tenantLifecycleDecision,
  transitionRule,
  type LifecycleCaller,
} from '../index.js';
import { signedAgreementFor } from '../../../platform/db/testing/agreement-fixtures.js';
import { lifecycleReadyFor } from '../../../platform/db/testing/onboarding-fixtures.js';
import { moveExitStudents, openExitCase, removeExitAccess } from '../../franchise/index.js';

// The franchise lifecycle rules (Milestone 1 task 15; FMS-07, FMS-08,
// REG-06, FINF-07; milestone Decisions 9 and 12; migration 20261221150000),
// against the migrated database: the transition table, who may do what, the
// two-person and review rules, the status wall, student protection, the
// recruit and enrol reads, idempotency and the tenant wall.

const DB = 'scratch_lifecycle';

describe('franchise lifecycle (task 15, FMS-08)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let relay: DatabaseClients;
  let sealer: DatabaseClients;
  let runbookA: FakePerson;
  let runbookB: FakePerson;
  /** An HQ privacy officer: the second approver of the director grants. */
  let privacyOfficer: FakePerson;
  /** Three franchise directors (HQ, privileged). */
  let directorA: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
  /** The HQ staff administrator: no lifecycle permission. */
  let staffAdmin: FakePerson;
  let tenantCounter = 0;

  /** A seed HQ membership with approved grants, as the bootstrap runbook sets up. */
  async function hqHolder(roleCodes: readonly string[]): Promise<FakePerson> {
    const person = await registerFakePerson(api, keyStore, fakeEmail('hq-holder'));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now())`,
        [HQ_TENANT_ID, membershipId, person.personId],
      ),
    );
    for (const roleCode of roleCodes) {
      await bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId,
        roleCode,
        requestedBy: runbookA.personId,
        approvedBy: runbookB.personId,
        ...(roleCode === 'franchise_director' ? { secondApprovedBy: privacyOfficer.personId } : {}),
      });
    }
    return person;
  }

  async function contextOf(person: FakePerson): Promise<TransactionContext> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return staffContext(person.personId, access.tenantIds);
  }

  async function callerOf(person: FakePerson): Promise<LifecycleCaller> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return { personId: person.personId, tenantIds: access.tenantIds };
  }

  /** Runs one statement as the person, in their own server-side scope, on app_api. */
  async function as(person: FakePerson, query: SQL): Promise<Record<string, unknown>[]> {
    const result = await withTransactionContext(api.writer, await contextOf(person), (tx) =>
      tx.execute<Record<string, unknown>>(query),
    );
    return result.rows;
  }

  /** What a test's own steps added after the setup path (history, audit, outbox rows). */
  const baselines = new Map<string, { history: number; audit: number; outbox: number }>();

  /** The setup path from the birth status `approved`, through the real functions. */
  const SETUP_PATHS: Readonly<Record<string, readonly TenantStatus[]>> = {
    approved: [],
    contracted: ['contracted'],
    onboarding: ['contracted', 'onboarding'],
    active: ['contracted', 'onboarding', 'active'],
    suspended: ['contracted', 'onboarding', 'active', 'suspended'],
    expired: ['contracted', 'onboarding', 'active', 'expired'],
    terminated: ['contracted', 'onboarding', 'active', 'terminated'],
    exited: ['contracted', 'onboarding', 'active', 'terminated', 'exited'],
  };

  /** Statuses a franchise tenant can be in: it is born `approved` (review S3). */
  const REACHABLE = Object.keys(SETUP_PATHS) as TenantStatus[];

  /**
   * A franchise in the given status: born `approved`, then moved by director
   * C (and B as the second person) through the lifecycle functions, so no
   * fixture bypasses the status wall. Later reads show only what the test
   * itself adds.
   */
  async function newFranchise(
    status: TenantStatus,
    parentId: string = HQ_TENANT_ID,
    type: 'franchise' | 'master_franchise' = 'franchise',
  ): Promise<string> {
    tenantCounter += 1;
    const tenantId = await createNetworkTenant(
      DB,
      type,
      parentId,
      `Example Franchise ${tenantCounter}`,
    );
    // Every franchise precondition of contracting and activation (task 21).
    await lifecycleReadyFor(DB, tenantId);
    const path = SETUP_PATHS[status];
    if (path === undefined) throw new Error(`no setup path to ${status}`);
    let from: TenantStatus = 'approved';
    for (const step of path) {
      // A franchise expires only once its agreement has lapsed (task 50).
      if (step === 'expired') await lapseAgreement(tenantId);
      // A franchise exits only once its exit case is done (task 51).
      if (step === 'exited') await completeExitCase(tenantId);
      const changeId = await setStatus(directorC, tenantId, step, 'setup_step');
      if (transitionRule(from, step)?.approval === 'two_person') await approve(directorB, changeId);
      from = step;
    }
    baselines.set(tenantId, {
      history: (await allHistoryOf(tenantId)).length,
      audit: (await allAuditOf(tenantId)).length,
      outbox: (await allOutboxOf(tenantId)).length,
    });
    return tenantId;
  }

  /**
   * A newer signed version that ran from 2021 to 2022 (task 20 fixture): the
   * franchise's current agreement version has expired, so it may expire
   * (Milestone 1 task 50, migration 20261228900300).
   */
  async function lapseAgreement(tenantId: string): Promise<void> {
    await signedAgreementFor(DB, tenantId, {
      programVersionIds: [],
      effectiveFrom: '2021-01-01',
      expiresOn: '2022-12-31',
    });
  }

  /**
   * Works the franchise's exit case through the task 51 application
   * functions (open, remove access, move students), so `-> exited` passes
   * core.check_exit_preconditions() (migration 20261230500400).
   */
  async function completeExitCase(tenantId: string): Promise<void> {
    const write = async (person: FakePerson) => {
      const route = 'POST /test';
      return {
        caller: await callerOf(person),
        tenantId,
        idempotency: {
          key: `test-${randomUUID()}`,
          route,
          requestHash: idempotencyRequestHash({ method: 'POST', route, body: {} }),
        },
      };
    };
    await openExitCase(api.writer, await write(directorC));
    await removeExitAccess(api.writer, await write(directorC));
    await moveExitStudents(api.writer, await write(directorC));
  }

  async function setStatus(
    person: FakePerson,
    tenantId: string,
    status: string,
    reasonCode = 'example_reason',
  ): Promise<string> {
    const rows = await as(
      person,
      sql`SELECT core.set_tenant_status(${tenantId}::uuid, ${status}, ${reasonCode},
                                        'Example reason text')::text AS id`,
    );
    return rows[0]!.id as string;
  }

  async function approve(person: FakePerson, changeId: string): Promise<void> {
    await as(person, sql`SELECT core.approve_tenant_status_change(${changeId}::uuid)`);
  }

  async function statusOf(tenantId: string): Promise<string> {
    const rows = await as(
      directorA,
      sql`SELECT status FROM core.tenants WHERE id = ${tenantId}::uuid`,
    );
    return rows[0]!.status as string;
  }

  async function changeOf(tenantId: string, changeId: string): Promise<Record<string, unknown>> {
    const rows = await as(
      directorA,
      sql`SELECT state, approval, review_state, decided_by::text, reviewed_by::text,
                 requested_by::text
            FROM core.tenant_status_changes
           WHERE tenant_id = ${tenantId}::uuid AND id = ${changeId}::uuid`,
    );
    return rows[0]!;
  }

  async function historyOf(tenantId: string): Promise<Record<string, unknown>[]> {
    return (await allHistoryOf(tenantId)).slice(baselines.get(tenantId)?.history ?? 0);
  }

  async function allHistoryOf(tenantId: string): Promise<Record<string, unknown>[]> {
    return as(
      directorA,
      sql`SELECT from_status, to_status, reason_code, actor_id::text
            FROM core.status_history
           WHERE tenant_id = ${tenantId}::uuid AND entity_type = 'core.tenant'
           ORDER BY effective_at, id`,
    );
  }

  async function auditOf(tenantId: string): Promise<{ action: string; actor: string }[]> {
    return (await allAuditOf(tenantId)).slice(baselines.get(tenantId)?.audit ?? 0);
  }

  async function allAuditOf(tenantId: string): Promise<{ action: string; actor: string }[]> {
    const { rows } = await sealer.writerPool.query<{ action: string; actor: string }>(
      `SELECT action, actor_id::text AS actor FROM audit.events
        WHERE target_type = 'core.tenant' AND target_id = $1 AND tenant_id = $2
          AND action <> 'core.tenant.created'
        ORDER BY recorded_at, id`,
      [tenantId, HQ_TENANT_ID],
    );
    return rows;
  }

  type OutboxRow = {
    event_type: string;
    schema_version: number;
    aggregate_type: string;
    actor_id: string;
    payload: Record<string, string>;
  };

  async function outboxOf(tenantId: string): Promise<OutboxRow[]> {
    return (await allOutboxOf(tenantId)).slice(baselines.get(tenantId)?.outbox ?? 0);
  }

  async function allOutboxOf(tenantId: string): Promise<
    {
      event_type: string;
      schema_version: number;
      aggregate_type: string;
      actor_id: string;
      payload: Record<string, string>;
    }[]
  > {
    const { rows } = await relay.writerPool.query(
      `SELECT event_type, schema_version::int AS schema_version, aggregate_type,
              actor_id::text AS actor_id, payload
         FROM core.outbox WHERE tenant_id = $1 ORDER BY writer_xid, id`,
      [tenantId],
    );
    return rows as never;
  }

  function idempotency(route: string, body: unknown) {
    return {
      key: randomUUID(),
      route,
      requestHash: idempotencyRequestHash({ method: 'POST', route, body }),
    };
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    relay = createTestClients('app_outbox_relay', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    const seeded = await seedOperator(DB, api, keyStore);
    ({ runbookA, runbookB } = seeded);
    staffAdmin = seeded.operator;
    privacyOfficer = await hqHolder(['privacy_officer']);
    directorA = await hqHolder(['franchise_director']);
    directorB = await hqHolder(['franchise_director']);
    directorC = await hqHolder(['franchise_director']);
  });

  afterAll(async () => {
    await Promise.all([api.close(), worker.close(), relay.close(), sealer.close()]);
  });

  describe('the transition table', () => {
    it('holds the same table in the database as in the domain code', async () => {
      const rows = await asOwnerRole(DB, 'fn_core_tenancy', async (client) => {
        const result = await client.query<{ f: string; t: string; a: string; p: string }>(
          `SELECT f, t, core.tenant_status_approval(f, t) AS a,
                  core.tenant_status_permission(f, t) AS p
             FROM unnest($1::text[]) f CROSS JOIN unnest($1::text[]) t
            WHERE core.tenant_status_approval(f, t) IS NOT NULL`,
          [TENANT_STATUSES],
        );
        return result.rows;
      });

      const database = rows.map((row) => `${row.f}>${row.t}:${row.a}:${row.p}`).sort();
      const domain = TENANT_STATUSES.flatMap((from) =>
        TENANT_STATUSES.map((to) => transitionRule(from, to))
          .filter((entry) => entry !== undefined)
          .map((entry) => `${entry.from}>${entry.to}:${entry.approval}:${entry.permission}`),
      ).sort();
      expect(database).toEqual(domain);
    });

    it('refuses every transition FMS-08 does not allow, from every status', async () => {
      const accepted: string[] = [];
      for (const from of REACHABLE) {
        const tenantId = await newFranchise(from);
        for (const to of TENANT_STATUSES) {
          if (transitionRule(from, to) !== undefined) continue;
          const failure = await failureOf(setStatus(directorA, tenantId, to)).catch(() => {
            accepted.push(`${from}>${to}`);
            return undefined;
          });
          if (failure !== undefined) {
            expect(failure.message).toContain('core.tenant_transition_invalid');
          }
        }
        expect(await statusOf(tenantId)).toBe(from);
        expect(await historyOf(tenantId)).toEqual([]);
      }
      expect(accepted).toEqual([]);
    });

    it('requires a reason code', async () => {
      const tenantId = await newFranchise('active');
      for (const reason of ['', 'Has Spaces', 'x'.repeat(65)]) {
        const failure = await failureOf(setStatus(directorA, tenantId, 'suspended', reason));
        expect(failure.message).toContain('core.reason_invalid');
      }
      expect(await statusOf(tenantId)).toBe('active');
    });

    it('creates a franchise tenant only in status approved, never active (review S3)', async () => {
      for (const status of ['prospect', 'applicant', 'due_diligence', 'active', 'onboarding']) {
        for (const type of ['franchise', 'master_franchise'] as const) {
          const failure = await failureOf(
            createNetworkTenant(DB, type, HQ_TENANT_ID, 'Example Born Wrong', status),
          );
          expect(failure.message).toContain('core.tenant_birth_status');
        }
      }
      // core.create_tenant() refuses franchise types until task 19 adds the
      // approved-application source (it would otherwise insert `active`).
      const hq = createTestClients('app_api_hq', DB);
      const viaFunction = await failureOf(
        withTransactionContext(hq.writer, hqContext(), (tx) =>
          tx.execute(
            sql`SELECT core.create_tenant('franchise', ${HQ_TENANT_ID}::uuid, 'Example Direct',
                                          NULL, NULL, NULL, 'XA', 'UTC')`,
          ),
        ),
      );
      await hq.close();
      expect(viaFunction.message).toContain('needs an approved source');
    });

    it('applies only to franchise tenants, never to HQ', async () => {
      const failure = await failureOf(setStatus(directorA, HQ_TENANT_ID, 'suspended'));
      expect(failure.message).toContain('core.tenant_not_lifecycle');
    });
  });

  describe('who may change a status', () => {
    it('refuses a caller without the lifecycle permission (the HQ staff administrator)', async () => {
      const tenantId = await newFranchise('active');
      const failure = await failureOf(setStatus(staffAdmin, tenantId, 'suspended'));
      expect(failure.code).toBe('42501');
      expect(failure.message).toContain('core.permission_denied');
      expect(await statusOf(tenantId)).toBe('active');
    });

    it('refuses a tenant outside the caller scope as if it did not exist (PG-8)', async () => {
      const tenantId = await newFranchise('active');
      const other = await newFranchise('active');
      const failure = await failureOf(
        withTransactionContext(api.writer, staffContext(directorA.personId, [other]), (tx) =>
          tx.execute(
            sql`SELECT core.set_tenant_status(${tenantId}::uuid, 'suspended', 'example', NULL)`,
          ),
        ),
      );
      expect(failure.message).toContain('core.tenant_out_of_scope');
    });

    it('lets one director take the steps before activation, each recorded', async () => {
      const tenantId = await newFranchise('approved');
      const path: TenantStatus[] = ['contracted', 'onboarding'];
      for (const status of path) await setStatus(directorA, tenantId, status);

      expect(await statusOf(tenantId)).toBe('onboarding');
      const history = await historyOf(tenantId);
      expect(history.map((row) => `${String(row.from_status)}>${String(row.to_status)}`)).toEqual([
        'approved>contracted',
        'contracted>onboarding',
      ]);
      expect(history.every((row) => row.actor_id === directorA.personId)).toBe(true);
      expect(
        (await auditOf(tenantId)).filter((row) => row.action === 'core.tenant.status_changed'),
      ).toHaveLength(2);
      expect(
        (await outboxOf(tenantId)).filter((row) => row.event_type === 'core.tenant.status_changed'),
      ).toHaveLength(2);
    });
  });

  describe('activation by two people (Decision 9)', () => {
    it('waits for a second director, never the requester, and refuses outsiders', async () => {
      const tenantId = await newFranchise('onboarding');
      const changeId = await setStatus(directorA, tenantId, 'active', 'go_live_approved');

      expect(await statusOf(tenantId)).toBe('onboarding');
      expect(await changeOf(tenantId, changeId)).toMatchObject({
        state: 'pending',
        approval: 'two_person',
      });
      expect(await historyOf(tenantId)).toEqual([]);

      const self = await failureOf(approve(directorA, changeId));
      expect(self.message).toContain('core.tenant_change_same_person');
      const outsider = await failureOf(approve(staffAdmin, changeId));
      expect(outsider.message).toContain('core.permission_denied');
      expect(await statusOf(tenantId)).toBe('onboarding');

      await approve(directorB, changeId);

      expect(await statusOf(tenantId)).toBe('active');
      expect(await changeOf(tenantId, changeId)).toMatchObject({
        state: 'applied',
        decided_by: directorB.personId,
        requested_by: directorA.personId,
      });
      expect(await historyOf(tenantId)).toEqual([
        {
          from_status: 'onboarding',
          to_status: 'active',
          reason_code: 'go_live_approved',
          actor_id: directorB.personId,
        },
      ]);
      expect((await auditOf(tenantId)).map((row) => row.action)).toEqual([
        'core.tenant.status_change_requested',
        'core.tenant.status_changed',
      ]);
      const events = await outboxOf(tenantId);
      expect(events.map((row) => row.event_type)).toEqual([
        'core.tenant.status_change_requested',
        'core.tenant.status_changed',
        'core.tenant.activated',
      ]);
      for (const event of events) {
        expect(() =>
          validateOutboxPayload(
            event.event_type,
            event.schema_version,
            event.aggregate_type,
            event.payload,
          ),
        ).not.toThrow();
      }
      expect(events[2]!.payload).toEqual({ tenant_id: tenantId, change_id: changeId });

      const twice = await failureOf(approve(directorC, changeId));
      expect(twice.message).toContain('core.tenant_change_not_pending');
    });

    it('returns the same pending request on a repeat and refuses a second request', async () => {
      const tenantId = await newFranchise('onboarding');
      const first = await setStatus(directorA, tenantId, 'active', 'go_live_approved');
      const again = await setStatus(directorA, tenantId, 'active', 'go_live_approved');
      expect(again).toBe(first);

      const other = await failureOf(setStatus(directorB, tenantId, 'active', 'go_live_approved'));
      expect(other.message).toContain('core.tenant_change_pending');
    });

    it('lets the requester withdraw and refuses a rejection by an outsider', async () => {
      const tenantId = await newFranchise('onboarding');
      const changeId = await setStatus(directorA, tenantId, 'active');

      const outsider = await failureOf(
        as(staffAdmin, sql`SELECT core.reject_tenant_status_change(${changeId}::uuid, 'no')`),
      );
      expect(outsider.message).toContain('core.permission_denied');

      await as(
        directorA,
        sql`SELECT core.reject_tenant_status_change(${changeId}::uuid, 'withdrawn')`,
      );
      expect(await changeOf(tenantId, changeId)).toMatchObject({
        state: 'rejected',
        decided_by: directorA.personId,
      });
      expect(await statusOf(tenantId)).toBe('onboarding');
      const late = await failureOf(approve(directorB, changeId));
      expect(late.message).toContain('core.tenant_change_not_pending');
      expect((await auditOf(tenantId)).map((row) => row.action)).toContain(
        'core.tenant.status_change_rejected',
      );
      const rejected = (await outboxOf(tenantId)).find(
        (row) => row.event_type === 'core.tenant.status_change_rejected',
      );
      expect(rejected?.payload).toEqual({
        tenant_id: tenantId,
        change_id: changeId,
        reason_code: 'withdrawn',
      });
    });

    it('refuses a lapsed request and lets a new one replace it', async () => {
      const tenantId = await newFranchise('onboarding');
      const lapsed = randomUUID();
      // A request made 8 days ago, inserted as the function owner (the
      // database clock is not injectable; the rule reads expires_at).
      await asOwnerRole(DB, 'fn_core_tenancy', (client) =>
        client.query(
          `INSERT INTO core.tenant_status_changes (tenant_id, id, from_status, to_status, approval,
                                                   permission_code, reason_code, requested_by,
                                                   requested_at, expires_at, state)
           VALUES ($1, $2, 'onboarding', 'active', 'two_person', 'franchise.lifecycle.activate',
                   'go_live_approved', $3, now() - interval '8 days',
                   now() - interval '1 day', 'pending')`,
          [tenantId, lapsed, directorA.personId],
        ),
      );

      const failure = await failureOf(approve(directorB, lapsed));
      expect(failure.message).toContain('core.tenant_change_expired');
      // Still `pending` in the table, but the read shows it lapsed.
      const read = await withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
        readTenantStatusChange(tx, tenantId, lapsed),
      );
      expect(read?.state).toBe('expired');

      const fresh = await setStatus(directorB, tenantId, 'active', 'go_live_approved');
      expect(await changeOf(tenantId, lapsed)).toMatchObject({ state: 'expired' });
      await approve(directorC, fresh);
      expect(await statusOf(tenantId)).toBe('active');
    });

    it('refuses the approval once the requester no longer holds the permission', async () => {
      const requester = await hqHolder(['franchise_director']);
      const tenantId = await newFranchise('onboarding');
      const changeId = await setStatus(requester, tenantId, 'active');
      await asOwnerRole(DB, 'fn_core_grants', (client) =>
        client.query(
          `UPDATE core.role_grants g
              SET status = 'revoked', revoked_at = now(), revoked_by = $2,
                  revoke_reason = 'example_revocation', row_version = g.row_version + 1
            WHERE g.membership_id IN (SELECT m.id FROM core.memberships m WHERE m.person_id = $1)`,
          [requester.personId, runbookA.personId],
        ),
      );

      const failure = await failureOf(approve(directorB, changeId));
      expect(failure.message).toContain('core.tenant_change_requester_inactive');
      expect(await statusOf(tenantId)).toBe('onboarding');
    });
  });

  describe('suspension by one director, reviewed afterwards (Decision 12)', () => {
    it('takes effect at once and waits for a review by a second director', async () => {
      const tenantId = await newFranchise('active');
      const changeId = await setStatus(directorA, tenantId, 'suspended', 'compliance_breach');

      expect(await statusOf(tenantId)).toBe('suspended');
      expect(await changeOf(tenantId, changeId)).toMatchObject({
        state: 'applied',
        approval: 'single_reviewed',
        review_state: 'pending',
      });
      const events = await outboxOf(tenantId);
      expect(events.map((row) => row.event_type)).toEqual([
        'core.tenant.status_changed',
        'core.tenant.suspended',
      ]);
      expect(events[1]!.payload).toEqual({
        tenant_id: tenantId,
        change_id: changeId,
        reason_code: 'compliance_breach',
      });

      const review = (person: FakePerson, outcome: string) =>
        as(
          person,
          sql`SELECT core.review_tenant_suspension(${changeId}::uuid, ${outcome}, 'reviewed')`,
        );
      expect((await failureOf(review(directorA, 'upheld'))).message).toContain(
        'core.tenant_review_same_person',
      );
      expect((await failureOf(review(staffAdmin, 'upheld'))).message).toContain(
        'core.permission_denied',
      );
      expect((await failureOf(review(directorB, 'reinstate'))).message).toContain(
        'core.review_outcome_invalid',
      );

      await review(directorB, 'upheld');

      expect(await changeOf(tenantId, changeId)).toMatchObject({
        review_state: 'upheld',
        reviewed_by: directorB.personId,
      });
      expect((await failureOf(review(directorC, 'overturned'))).message).toContain(
        'core.tenant_review_not_pending',
      );
      expect((await auditOf(tenantId)).map((row) => row.action)).toEqual([
        'core.tenant.status_changed',
        'core.tenant.suspension_reviewed',
      ]);
    });

    it('changes no status when a review overturns it: reinstatement takes two people', async () => {
      const tenantId = await newFranchise('active');
      const suspension = await setStatus(directorA, tenantId, 'suspended');
      await as(
        directorB,
        sql`SELECT core.review_tenant_suspension(${suspension}::uuid, 'overturned', 'not_justified')`,
      );
      expect(await statusOf(tenantId)).toBe('suspended');

      const reinstate = await setStatus(directorB, tenantId, 'active', 'review_overturned');
      expect(await statusOf(tenantId)).toBe('suspended');
      await approve(directorA, reinstate);

      expect(await statusOf(tenantId)).toBe('active');
      const events = (await outboxOf(tenantId)).map((row) => row.event_type);
      expect(events).toContain('core.tenant.suspension_reviewed');
      // A reinstatement is its own event, not a go-live (review nit).
      expect(events.at(-1)).toBe('core.tenant.reinstated');
      expect(events).not.toContain('core.tenant.activated');
    });

    it('supersedes a pending request whose from status no longer holds', async () => {
      const tenantId = await newFranchise('active');
      const termination = await setStatus(directorA, tenantId, 'terminated', 'contract_breach');
      await setStatus(directorB, tenantId, 'suspended', 'urgent_risk');

      expect(await changeOf(tenantId, termination)).toMatchObject({ state: 'superseded' });
      const failure = await failureOf(approve(directorC, termination));
      expect(failure.message).toContain('core.tenant_change_not_pending');
    });
  });

  describe('ending a franchise by two people (Decision 9)', () => {
    it('terminates and exits with two people each time; a terminated franchise never reopens', async () => {
      const tenantId = await newFranchise('suspended');
      const termination = await setStatus(directorA, tenantId, 'terminated', 'contract_breach');
      expect(await statusOf(tenantId)).toBe('suspended');
      await approve(directorB, termination);
      expect(await statusOf(tenantId)).toBe('terminated');

      const reopen = await failureOf(setStatus(directorA, tenantId, 'active'));
      expect(reopen.message).toContain('core.tenant_transition_invalid');

      // `-> exited` waits for the exit case (task 51).
      expect((await failureOf(setStatus(directorB, tenantId, 'exited'))).message).toContain(
        'franchise.exit_case_missing',
      );
      await completeExitCase(tenantId);
      const exit = await setStatus(directorB, tenantId, 'exited', 'exit_completed');
      expect((await failureOf(approve(directorB, exit))).message).toContain(
        'core.tenant_change_same_person',
      );
      await approve(directorC, exit);
      expect(await statusOf(tenantId)).toBe('exited');
      expect(
        (await historyOf(tenantId)).map(
          (row) => `${String(row.from_status)}>${String(row.to_status)}`,
        ),
      ).toEqual(['suspended>terminated', 'terminated>exited']);
    });

    it('ends a franchise that never went live, with two people and a reason (FMS-07)', async () => {
      for (const from of ['contracted', 'onboarding'] as const) {
        const tenantId = await newFranchise(from);
        const termination = await setStatus(directorA, tenantId, 'terminated', 'onboarding_failed');
        expect(await statusOf(tenantId)).toBe(from);
        expect((await failureOf(approve(directorA, termination))).message).toContain(
          'core.tenant_change_same_person',
        );
        await approve(directorB, termination);
        expect(await statusOf(tenantId)).toBe('terminated');
        expect(await historyOf(tenantId)).toEqual([
          expect.objectContaining({
            from_status: from,
            to_status: 'terminated',
            reason_code: 'onboarding_failed',
          }),
        ]);
      }
    });

    it('expires an agreement with two people, only once it has lapsed (task 50)', async () => {
      const tenantId = await newFranchise('active');
      expect(
        (await failureOf(setStatus(directorA, tenantId, 'expired', 'agreement_ended'))).message,
      ).toContain('franchise.agreement_not_lapsed');
      await lapseAgreement(tenantId);
      const expiry = await setStatus(directorA, tenantId, 'expired', 'agreement_ended');
      await approve(directorB, expiry);
      expect(await statusOf(tenantId)).toBe('expired');
    });
  });

  describe('the status wall on core.tenants', () => {
    it('refuses a direct status write, even by the function owner', async () => {
      const tenantId = await newFranchise('active');
      const unrecorded = await failureOf(
        asOwnerRole(DB, 'fn_core_tenancy', (client) =>
          client.query(`UPDATE core.tenants SET status = 'suspended' WHERE id = $1`, [tenantId]),
        ),
      );
      expect(unrecorded.message).toContain('core.tenant_status_unrecorded');
      const invalid = await failureOf(
        asOwnerRole(DB, 'fn_core_tenancy', (client) =>
          client.query(`UPDATE core.tenants SET status = 'prospect' WHERE id = $1`, [tenantId]),
        ),
      );
      expect(invalid.message).toContain('core.tenant_transition_invalid');
    });

    it('gives no app role a write on tenants, changes or their history', async () => {
      const tenantId = await newFranchise('active');
      for (const role of LOGIN_ROLES) {
        const clients = createTestClients(role, DB);
        try {
          for (const query of [
            sql`UPDATE core.tenants SET status = 'suspended' WHERE id = ${tenantId}::uuid`,
            sql`UPDATE core.tenant_status_changes SET state = 'applied'`,
          ]) {
            const failure = await failureOf(
              withTransactionContext(
                clients.writer,
                { tenantIds: [tenantId], personId: null, scopeAll: false },
                (tx) => tx.execute(query),
              ),
            ).catch(() => ({ code: 'none', message: 'succeeded' }));
            expect(failure.code).toBe('42501');
          }
        } finally {
          await clients.close();
        }
      }
      expect(await statusOf(tenantId)).toBe('active');
    });
  });

  // The milestone's "a suspended franchise's student still reads their
  // record and enrollment": the record and program enrollment read is in
  // modules/sis/students/students.int.spec.ts (task 28), the course
  // registration read in modules/sis/course-registration (task 29).
  describe('student protection (FMS-08, REG-06, FINF-07)', () => {
    it('stops new recruitment and enrollment under a suspended, ended or not-live franchise', async () => {
      const cases: [TenantStatus, string | null][] = [
        ['active', null],
        ['suspended', 'core.tenant_suspended'],
        ['expired', 'core.tenant_ended'],
        ['terminated', 'core.tenant_ended'],
        ['exited', 'core.tenant_ended'],
        ['onboarding', 'core.tenant_not_live'],
        ['approved', 'core.tenant_not_live'],
      ];
      for (const [status, reason] of cases) {
        const tenantId = await newFranchise(status);
        for (const activity of ['recruit', 'enrol'] as const) {
          // An applicant or a worker job has no franchise in its scope; the
          // answer is a code only.
          const decision = await withTransactionContext(
            worker.writer,
            { tenantIds: [], personId: null, scopeAll: false },
            (tx) => tenantLifecycleDecision(tx, tenantId, activity),
          );
          expect(decision).toEqual({ allowed: reason === null, reasonCode: reason });
        }
      }
    });

    it('refuses a new application under a suspended franchise', async () => {
      const tenantId = await newFranchise('active');
      await setStatus(directorA, tenantId, 'suspended', 'compliance_breach');

      const refused = await withTransactionContext(
        api.writer,
        await contextOf(directorA),
        async (tx) =>
          Promise.allSettled([
            assertTenantMayRecruit(tx, tenantId),
            assertTenantMayEnrol(tx, tenantId),
          ]),
      );
      for (const result of refused) {
        expect(result.status).toBe('rejected');
        const reason = (result as PromiseRejectedResult).reason as unknown;
        expect(reason).toBeInstanceOf(TenantLifecycleRefusedError);
        expect((reason as TenantLifecycleRefusedError).code).toBe('core.tenant_suspended');
      }
    });

    it('answers not found for an unknown tenant', async () => {
      const decision = await withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
        tenantLifecycleDecision(tx, randomUUID(), 'enrol'),
      );
      expect(decision).toEqual({ allowed: false, reasonCode: 'core.tenant_not_found' });
    });

    it('refuses recruitment under a suspended parent: a centre under a franchise, a franchise under a master franchise (review S2)', async () => {
      const master = await newFranchise('active', HQ_TENANT_ID, 'master_franchise');
      const child = await newFranchise('active', master);
      const centre = await createNetworkTenant(DB, 'centre', child, 'Example Centre');
      const decide = async (tenantId: string) =>
        withTransactionContext(
          worker.writer,
          { tenantIds: [], personId: null, scopeAll: false },
          (tx) => tenantLifecycleDecision(tx, tenantId, 'recruit'),
        );
      expect(await decide(centre)).toEqual({ allowed: true, reasonCode: null });

      await setStatus(directorA, child, 'suspended');
      expect(await decide(centre)).toEqual({ allowed: false, reasonCode: 'core.tenant_suspended' });

      await setStatus(directorA, master, 'suspended');
      const termination = await setStatus(directorA, master, 'terminated');
      await approve(directorB, termination);
      // The worst code wins: an ended master franchise over a suspended franchise.
      expect(await decide(child)).toEqual({ allowed: false, reasonCode: 'core.tenant_ended' });
      expect(await decide(centre)).toEqual({ allowed: false, reasonCode: 'core.tenant_ended' });
    });

    it('shows franchise staff no change rows and no free-text reason (review S1)', async () => {
      const tenantId = await newFranchise('active');
      const local = await registerFakePerson(api, keyStore, fakeEmail('franchise-staff'));
      await asOwnerRole(DB, 'fn_core_memberships', (client) =>
        client.query(
          `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
           VALUES ($1, $2, $3, 'staff', 'seed', now())`,
          [tenantId, randomUUID(), local.personId],
        ),
      );
      await setStatus(directorA, tenantId, 'suspended');
      await setStatus(directorA, tenantId, 'terminated');

      const changes = await as(
        local,
        sql`SELECT count(*)::int AS n FROM core.tenant_status_changes
             WHERE tenant_id = ${tenantId}::uuid`,
      );
      expect(changes[0]!.n).toBe(0);
      // Even HQ callers on app_api cannot read the free-text reason (round 2).
      const reason = await failureOf(
        as(directorA, sql`SELECT reason FROM core.tenant_status_changes LIMIT 1`),
      );
      expect(reason.code).toBe('42501');
      expect(
        (
          await as(
            directorA,
            sql`SELECT count(*)::int AS n FROM core.tenant_status_changes
             WHERE tenant_id = ${tenantId}::uuid`,
          )
        )[0]!.n,
      ).toBeGreaterThan(0);
      // The timeline stays readable to the franchise, with codes only.
      const history = await as(
        local,
        sql`SELECT reason_code, reason FROM core.status_history
             WHERE tenant_id = ${tenantId}::uuid`,
      );
      expect(history.length).toBeGreaterThan(0);
      expect(history.every((row) => row.reason === null)).toBe(true);
    });

    it('leaves franchise staff access unchanged on suspension and termination (offboarding revokes it later)', async () => {
      // Owner decision 2026-12-21 (PR #47 b): while suspended, staff keep
      // their access and only recruiting and enrolling stop (FMS-08); on
      // termination their identities are revoked at offboarding (TEN-09,
      // tasks 51 and 52), so this task changes no access.
      const tenantId = await newFranchise('active');
      const local = await registerFakePerson(api, keyStore, fakeEmail('franchise-staff'));
      await asOwnerRole(DB, 'fn_core_memberships', (client) =>
        client.query(
          `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
           VALUES ($1, $2, $3, 'staff', 'seed', now())`,
          [tenantId, randomUUID(), local.personId],
        ),
      );
      const before = await loadCallerAccess(api.writer, local.personId);
      expect(before.tenantIds).toContain(tenantId);

      await setStatus(directorA, tenantId, 'suspended');
      const termination = await setStatus(directorA, tenantId, 'terminated');
      await approve(directorB, termination);
      expect((await loadCallerAccess(api.writer, local.personId)).tenantIds).toEqual(
        before.tenantIds,
      );
    });

    it('has no row-level policy or scope function that reads the tenant status', async () => {
      // So no status change can hide a student's records or learning: the
      // academic scope comes from sis.student_tenant_links, never from the
      // franchise status (data model 2.19).
      const { rows } = await relay.writerPool.query<{ name: string }>(
        `SELECT schemaname || '.' || tablename || ':' || policyname AS name
           FROM pg_catalog.pg_policies
          WHERE coalesce(qual, '') ~ 'core\\.tenants\\M'
             OR coalesce(with_check, '') ~ 'core\\.tenants\\M'`,
      );
      expect(rows.map((row) => row.name)).toEqual([]);
      const functions = await relay.writerPool.query<{ name: string }>(
        `SELECT p.oid::regprocedure::text AS name FROM pg_catalog.pg_proc p
           JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app' AND p.prosrc ~ 'core\\.tenants'`,
      );
      expect(functions.rows).toEqual([]);
    });
  });

  describe('idempotency and the application functions (SRS §19)', () => {
    it('replays a retried request without a second change, history row or event', async () => {
      const tenantId = await newFranchise('active');
      const caller = await callerOf(directorA);
      const body = { toStatus: 'suspended' as const, reasonCode: 'compliance_breach' };
      const request = {
        caller,
        tenantId,
        body,
        idempotency: idempotency('POST /v1/franchises/{id}/status-changes', body),
      };

      const first = await requestTenantStatusChange(api.writer, request);
      const replay = await requestTenantStatusChange(api.writer, request);

      expect(first.outcome.replayed).toBe(false);
      expect(replay.outcome.replayed).toBe(true);
      expect(replay.change.id).toBe(first.change.id);
      expect(first.change).toMatchObject({
        tenantId,
        fromStatus: 'active',
        toStatus: 'suspended',
        approval: 'single_reviewed',
        state: 'applied',
        reviewState: 'pending',
        requestedBy: directorA.personId,
      });
      expect(await historyOf(tenantId)).toHaveLength(1);
      expect(await outboxOf(tenantId)).toHaveLength(2);
    });

    it('runs approve, reject and review through the same path with fixed problem codes', async () => {
      const tenantId = await newFranchise('onboarding');
      const route = 'POST /v1/franchises/{id}/status-changes';
      const requested = await requestTenantStatusChange(api.writer, {
        caller: await callerOf(directorA),
        tenantId,
        body: { toStatus: 'active', reasonCode: 'go_live_approved' },
        idempotency: idempotency(route, { a: 1 }),
      });
      expect(requested.change.state).toBe('pending');

      await expect(
        approveTenantStatusChange(api.writer, {
          caller: await callerOf(directorA),
          tenantId,
          changeId: requested.change.id,
          idempotency: idempotency(route, { a: 2 }),
        }),
      ).rejects.toMatchObject({
        status: 403,
        response: { code: 'tenancy.tenant_change_same_person' },
      });

      const approved = await approveTenantStatusChange(api.writer, {
        caller: await callerOf(directorB),
        tenantId,
        changeId: requested.change.id,
        idempotency: idempotency(route, { a: 3 }),
      });
      expect(approved.change).toMatchObject({ state: 'applied', decidedBy: directorB.personId });

      await expect(
        rejectTenantStatusChange(api.writer, {
          caller: await callerOf(directorC),
          tenantId,
          changeId: requested.change.id,
          body: { reasonCode: 'too_late' },
          idempotency: idempotency(route, { a: 4 }),
        }),
      ).rejects.toMatchObject({ status: 409 });

      const suspended = await requestTenantStatusChange(api.writer, {
        caller: await callerOf(directorA),
        tenantId,
        body: { toStatus: 'suspended', reasonCode: 'urgent_risk' },
        idempotency: idempotency(route, { a: 5 }),
      });
      const reviewed = await reviewTenantSuspension(api.writer, {
        caller: await callerOf(directorC),
        tenantId,
        changeId: suspended.change.id,
        body: { outcome: 'upheld', reasonCode: 'confirmed' },
        idempotency: idempotency(route, { a: 6 }),
      });
      expect(reviewed.change).toMatchObject({
        reviewState: 'upheld',
        reviewedBy: directorC.personId,
      });
    });

    it('answers 404 for a change of another tenant or a tenant outside the scope', async () => {
      const tenantId = await newFranchise('onboarding');
      const other = await newFranchise('onboarding');
      const changeId = await setStatus(directorA, other, 'active');
      const route = 'POST /v1/franchises/{id}/status-changes';

      await expect(
        approveTenantStatusChange(api.writer, {
          caller: await callerOf(directorB),
          tenantId,
          changeId,
          idempotency: idempotency(route, { b: 1 }),
        }),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        requestTenantStatusChange(api.writer, {
          caller: { personId: directorB.personId, tenantIds: [other] },
          tenantId,
          body: { toStatus: 'active', reasonCode: 'x' },
          idempotency: idempotency(route, { b: 2 }),
        }),
      ).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('tenant walls (TEN-01, TEN-02)', () => {
    it('keeps every login role inside its scope on core.tenant_status_changes', async () => {
      const own = await newFranchise('active');
      const other = await newFranchise('active');
      await setStatus(directorA, own, 'suspended');
      await setStatus(directorA, other, 'suspended');

      const violations = await checkCrossTenantIsolation({
        database: DB,
        table: 'core.tenant_status_changes',
        tenantColumn: 'tenant_id',
        own,
        other,
        // app_api reads change rows only with HQ in scope (review S1).
        scope: [HQ_TENANT_ID, own],
        updateColumn: 'state',
        readers: ['app_api'],
        insertProbe: (tenantId) =>
          sql`INSERT INTO core.tenant_status_changes (tenant_id, from_status, to_status, approval,
                                                      permission_code, reason_code, requested_by,
                                                      state, applied_at, applied_xid, review_state)
              VALUES (${tenantId}::uuid, 'active', 'suspended', 'single_reviewed',
                      'franchise.lifecycle.suspend', 'example', ${directorA.personId}::uuid,
                      'applied', now(), pg_current_xact_id(), 'pending')`,
      });
      expect(violations).toEqual([]);
    });
  });

  describe('pending changes for HQ approvers (task 15b)', () => {
    const LIST = { status: 'pending' as const, limit: 100 };

    async function pendingOf(person: FakePerson, tenantId: string) {
      const list = await listPendingLifecycleChanges(api.reader, await callerOf(person), LIST);
      return list.items.filter((item) => item.tenantId === tenantId);
    }

    it('lists a pending activation and an unreviewed suspension to approvers, not to the requester', async () => {
      const onboarding = await newFranchise('onboarding');
      const activation = await setStatus(directorA, onboarding, 'active');
      const live = await newFranchise('active');
      const suspension = await setStatus(directorA, live, 'suspended');

      for (const [tenantId, changeId, action] of [
        [onboarding, activation, 'activate'],
        [live, suspension, 'suspension_review'],
      ] as const) {
        expect(await pendingOf(directorB, tenantId)).toEqual([
          expect.objectContaining({
            id: changeId,
            action,
            requestedBy: directorA.personId,
            mayApprove: true,
          }),
        ]);
        // The requester sees it, but may not approve their own change.
        expect(await pendingOf(directorA, tenantId)).toEqual([
          expect.objectContaining({ id: changeId, mayApprove: false }),
        ]);
      }
      // Once decided, a change is no longer pending.
      await approve(directorB, activation);
      expect(await pendingOf(directorB, onboarding)).toEqual([]);
      await as(
        directorB,
        sql`SELECT core.review_tenant_suspension(${suspension}::uuid, 'upheld', 'example_reason')`,
      );
      expect(await pendingOf(directorB, live)).toEqual([]);
    });

    it('shows nothing to an HQ caller without a lifecycle code, or to a franchise caller', async () => {
      const onboarding = await newFranchise('onboarding');
      await setStatus(directorA, onboarding, 'active');
      // The HQ staff administrator holds core.tenant.read but no lifecycle code.
      expect(await pendingOf(staffAdmin, onboarding)).toEqual([]);
      // A caller whose scope holds no HQ gets an empty list.
      const franchiseCaller = { personId: directorA.personId, tenantIds: [onboarding] };
      expect(await listPendingLifecycleChanges(api.reader, franchiseCaller, LIST)).toEqual({
        items: [],
        hasMore: false,
      });
    });

    it('keeps the tenant wall: an HQ caller sees only franchises in their own scope', async () => {
      const own = await newFranchise('onboarding');
      const other = await newFranchise('onboarding');
      await setStatus(directorA, own, 'active');
      await setStatus(directorA, other, 'active');
      // Director B's scope narrowed to HQ and one franchise: the query and
      // the row policy run, and the other franchise's change stays hidden.
      const narrowed = { personId: directorB.personId, tenantIds: [HQ_TENANT_ID, own] };
      const list = await listPendingLifecycleChanges(api.reader, narrowed, LIST);
      const tenants = new Set(list.items.map((item) => item.tenantId));
      expect(tenants.has(own)).toBe(true);
      expect(tenants.has(other)).toBe(false);
    });

    it('pages with limit and says when more are waiting', async () => {
      for (let index = 0; index < 2; index += 1) {
        await setStatus(directorA, await newFranchise('onboarding'), 'active');
      }
      const first = await listPendingLifecycleChanges(api.reader, await callerOf(directorB), {
        status: 'pending',
        limit: 1,
      });
      expect(first.items).toHaveLength(1);
      expect(first.hasMore).toBe(true);
    });
  });
});
