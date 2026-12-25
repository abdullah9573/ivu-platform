import { sql } from 'drizzle-orm';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  HQ_TENANT_ID,
  loadCallerAccess,
  withTransactionContext,
  type DatabaseClients,
  type TransactionContext,
} from '../../../platform/index.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import { checkCrossTenantIsolation } from '../../../platform/db/testing/cross-tenant-kit.js';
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
  selfContext,
  staffContext,
  type FakePerson,
} from '../../../platform/db/testing/identity-fixtures.js';
import { emailed } from '../memberships/testing/emailed-invitation.js';
import { hqGlobalScope } from '../../../platform/db/testing/tenancy-fixtures.js';
import { connect, createTestClients } from '../../../platform/db/testing/test-database.js';
import {
  acceptInvitation,
  approveRoleGrant,
  inviteMember,
  requestRoleGrant,
  revokeRoleGrant,
  type RequestRoleGrantInput,
} from '../index.js';

// Role grants (database design D16; data model 2.19.8, 4.4; FMS-09, TEN-05;
// threat model TOP-6; Milestone 0 task 12): grantability, approver rules
// that fail on NULL, write-once fields, two distinct break-glass approvers,
// and a race-safe, scope-aware separation-of-duties check.

const DB = 'scratch_grants';

type Staff = FakePerson & { membershipId: string };

describe('role grants (D16, 2.19.8, TOP-6)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let hq: DatabaseClients;
  let api: DatabaseClients;
  let workerDb: DatabaseClients;
  let master: string;
  let franchise: string;
  let elsewhere: string;
  let operator: FakePerson;
  let runbookA: FakePerson;
  let runbookB: FakePerson;
  let admins: Staff[];

  /**
   * The HQ staff administrator's real context: tenants from their grants
   * (loadCallerAccess), on the app_api pool. Never all-tenant scope: the
   * role does not allow it (review R3-5).
   */
  async function operatorContext(): Promise<TransactionContext> {
    const access = await loadCallerAccess(api.writer, operator.personId);
    return staffContext(operator.personId, access.tenantIds);
  }

  /** The caller's real context: tenants from their memberships and grants. */
  async function contextOf(person: FakePerson): Promise<TransactionContext> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return staffContext(person.personId, access.tenantIds);
  }

  /** A self-registered person (verified email) who joined the tenant by invitation. */
  async function newStaff(tenantId: string): Promise<Staff> {
    const person = await registerFakePerson(api, keyStore, fakeEmail('staff'));
    const membershipId = await joinTenant(
      api,
      await operatorContext(),
      api,
      keyStore,
      person,
      tenantId,
    );
    return { ...person, membershipId };
  }

  async function request(
    requester: FakePerson,
    input: RequestRoleGrantInput,
    clients: DatabaseClients = api,
  ): Promise<string> {
    return withTransactionContext(clients.writer, await contextOf(requester), (tx) =>
      requestRoleGrant(tx, input),
    );
  }

  async function approve(approver: FakePerson, tenantId: string, grantId: string) {
    return withTransactionContext(api.writer, await contextOf(approver), (tx) =>
      approveRoleGrant(tx, { tenantId, grantId }),
    );
  }

  /**
   * Polls pg_stat_activity until another app_api backend of this database
   * waits on a lock (advisory or row): the race is then set up, whatever the
   * machine's speed (review R4-N4).
   */
  async function waitUntilBlockedOnLock(): Promise<void> {
    const probe = await connect('app_api', DB);
    try {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const { rows } = await probe.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_catalog.pg_stat_activity
            WHERE datname = pg_catalog.current_database() AND wait_event_type = 'Lock'
              AND pid <> pg_catalog.pg_backend_pid()`,
        );
        if ((rows[0]?.waiting ?? 0) > 0) return;
        await sleep(25);
      }
      throw new Error('no backend ever waited on the lock');
    } finally {
      await probe.end();
    }
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    hq = createTestClients('app_api_hq', DB);
    api = createTestClients('app_api', DB);
    workerDb = createTestClients('app_worker', DB);
    master = await createNetworkTenant(DB, 'master_franchise', HQ_TENANT_ID, 'Example Master');
    franchise = await createNetworkTenant(DB, 'franchise', master, 'Example Franchise');
    elsewhere = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Elsewhere');
    ({ operator, runbookA, runbookB } = await seedOperator(DB, api, keyStore));
    // Three franchise admins of the master franchise, set up by the
    // bootstrap runbook (DM-5); franchise_admin inherits down to the franchise.
    admins = [];
    for (let index = 0; index < 3; index += 1) {
      const admin = await newStaff(master);
      await bootstrapGrant(DB, {
        tenantId: master,
        membershipId: admin.membershipId,
        roleCode: 'franchise_admin',
        requestedBy: runbookA.personId,
        approvedBy: runbookB.personId,
      });
      admins.push(admin);
    }
  });

  afterAll(async () => {
    await Promise.all([hq.close(), api.close(), workerDb.close()]);
  });

  describe('who may grant (4.4)', () => {
    it('lets a franchise admin grant a local role in their tenant and below it', async () => {
      const worker = await newStaff(franchise);
      const grantId = await request(admins[0]!, {
        tenantId: franchise,
        membershipId: worker.membershipId,
        roleCode: 'counsellor',
      });
      const change = await approve(admins[1]!, franchise, grantId);

      expect(change).toEqual({
        personId: worker.personId,
        levelBefore: 'password',
        levelAfter: 'mfa',
      });
      const access = await loadCallerAccess(api.writer, worker.personId);
      expect(access.grants.map((grant) => [grant.id, grant.role.code])).toEqual([
        [grantId, 'counsellor'],
      ]);
    });

    it('refuses a role the granter may not grant', async () => {
      const worker = await newStaff(master);
      const failure = await failureOf(
        request(admins[0]!, {
          tenantId: master,
          membershipId: worker.membershipId,
          roleCode: 'franchise_admin',
        }),
      );

      expect(failure.code).toBe('42501');
      expect(failure.message).toContain('core.grant_not_allowed');
    });

    it('refuses a registrar appointing a franchise admin: only the HQ staff admin does (R4-D3)', async () => {
      const registrar = await newStaff(HQ_TENANT_ID);
      await bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId: registrar.membershipId,
        roleCode: 'registrar',
        requestedBy: runbookA.personId,
        approvedBy: runbookB.personId,
      });
      const candidate = await newStaff(master);

      const failure = await failureOf(
        request(registrar, {
          tenantId: master,
          membershipId: candidate.membershipId,
          roleCode: 'franchise_admin',
        }),
      );

      expect(failure.message).toContain('core.grant_not_allowed');
    });

    it('refuses a role whose level does not match the tenant type', async () => {
      const worker = await newStaff(master);
      const failure = await failureOf(
        request(admins[0]!, {
          tenantId: master,
          membershipId: worker.membershipId,
          roleCode: 'centre_manager',
        }),
      );

      expect(failure.message).toContain('core.role_scope_mismatch');
    });

    it("refuses a grant in a tenant outside the granter's scope", async () => {
      const worker = await newStaff(elsewhere);
      const failure = await failureOf(
        request(admins[0]!, {
          tenantId: elsewhere,
          membershipId: worker.membershipId,
          roleCode: 'counsellor',
        }),
      );

      expect(failure.message).toContain('core.tenant_out_of_scope');
    });
  });

  describe('approval rules that fail on NULL (2.19.8)', () => {
    it('refuses a grantee approving a grant to themselves', async () => {
      const grantId = await request(admins[1]!, {
        tenantId: master,
        membershipId: admins[0]!.membershipId,
        roleCode: 'counsellor',
      });
      const failure = await failureOf(approve(admins[0]!, master, grantId));

      expect(failure.code).toBe('42501');
      expect(failure.message).toContain('core.grant_self_approval');
    });

    it('refuses the requester approving a privileged role, and accepts a second person', async () => {
      const worker = await newStaff(master);
      const grantId = await request(admins[0]!, {
        tenantId: master,
        membershipId: worker.membershipId,
        roleCode: 'finance_approver',
      });

      const failure = await failureOf(approve(admins[0]!, master, grantId));
      expect(failure.message).toContain('core.grant_approver_is_requester');
      await expect(approve(admins[1]!, master, grantId)).resolves.toMatchObject({
        personId: worker.personId,
      });
    });

    it('refuses an approved grant without an approver, even from the owner role', async () => {
      const worker = await newStaff(master);
      const grantId = await request(admins[0]!, {
        tenantId: master,
        membershipId: worker.membershipId,
        roleCode: 'counsellor',
      });

      const failure = await failureOf(
        asOwnerRole(DB, 'fn_core_grants', (client) =>
          client.query(
            `UPDATE core.role_grants SET status = 'approved' WHERE tenant_id = $1 AND id = $2`,
            [master, grantId],
          ),
        ),
      );

      expect(failure.code).toBe('23514');
      expect(failure.message).toContain('approved_has_approver');
    });

    it('never changes an approver once written, even from the owner role', async () => {
      const worker = await newStaff(master);
      const grantId = await request(admins[0]!, {
        tenantId: master,
        membershipId: worker.membershipId,
        roleCode: 'counsellor',
      });
      await approve(admins[1]!, master, grantId);

      const failure = await failureOf(
        asOwnerRole(DB, 'fn_core_grants', (client) =>
          client.query(
            `UPDATE core.role_grants SET approved_by = $3 WHERE tenant_id = $1 AND id = $2`,
            [master, grantId, admins[2]!.personId],
          ),
        ),
      );

      expect(failure.message).toContain('core.grant_write_once');
    });

    it('needs two distinct approvers for break-glass, neither the requester (TEN-05)', async () => {
      const worker = await newStaff(master);
      const grantId = await request(admins[0]!, {
        tenantId: master,
        membershipId: worker.membershipId,
        roleCode: 'counsellor',
        kind: 'break_glass',
        purpose: 'Example incident response',
        validTo: new Date(Date.now() + 3_600_000),
      });

      await approve(admins[1]!, master, grantId);
      expect((await loadCallerAccess(api.writer, worker.personId)).grants).toEqual([]);
      const sameApprover = await failureOf(approve(admins[1]!, master, grantId));
      const requester = await failureOf(approve(admins[0]!, master, grantId));
      await approve(admins[2]!, master, grantId);

      expect(sameApprover.message).toContain('break_glass_rules');
      expect(requester.message).toContain('break_glass_rules');
      expect(
        (await loadCallerAccess(api.writer, worker.personId)).grants.map((g) => g.kind),
      ).toEqual(['break_glass']);
    });
  });

  describe('separation of duties (D16)', () => {
    it('lets only one of two concurrent conflicting approvals succeed', async () => {
      const worker = await newStaff(master);
      const officer = await request(admins[0]!, {
        tenantId: master,
        membershipId: worker.membershipId,
        roleCode: 'finance_officer',
      });
      const approver = await request(admins[0]!, {
        tenantId: master,
        membershipId: worker.membershipId,
        roleCode: 'finance_approver',
      });
      const first = createTestClients('app_api', DB);
      const second = createTestClients('app_api', DB);
      try {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let approved!: () => void;
        const firstApproved = new Promise<void>((resolve) => (approved = resolve));
        const firstContext = await contextOf(admins[1]!);
        const secondContext = await contextOf(admins[2]!);

        const one = withTransactionContext(first.writer, firstContext, async (tx) => {
          await approveRoleGrant(tx, { tenantId: master, grantId: officer });
          approved();
          await gate;
        });
        // If the first transaction fails before it approves (for example its
        // connection does not open), fail with its error at once instead of
        // waiting for an approval that never comes until the test times out.
        await Promise.race([
          firstApproved,
          one.then(() => {
            throw new Error('the first approval finished without waiting at the gate');
          }),
        ]);
        const two = withTransactionContext(second.writer, secondContext, (tx) =>
          approveRoleGrant(tx, { tenantId: master, grantId: approver }),
        ).then(
          () => undefined,
          (error: unknown) => error,
        );
        // Release only once the second approval really waits on the
        // role-grant lock, never after a guessed delay.
        try {
          await waitUntilBlockedOnLock();
        } finally {
          // Always let the first transaction finish, so a failed wait never
          // leaves a connection holding the lock.
          release();
        }
        await one;
        const failure = await failureOf(
          two.then((error) => (error === undefined ? undefined : Promise.reject(error))),
        );

        expect(failure.message).toContain('core.grant_conflict');
        const access = await loadCallerAccess(api.writer, worker.personId);
        expect(access.grants.map((grant) => grant.role.code)).toEqual(['finance_officer']);
      } finally {
        await Promise.all([first.close(), second.close()]);
      }
    });

    it('refuses a conflict through an inherited scope (ancestor and descendant tenants)', async () => {
      const worker = await newStaff(master);
      const officer = await request(admins[0]!, {
        tenantId: master,
        membershipId: worker.membershipId,
        roleCode: 'finance_officer',
      });
      await approve(admins[1]!, master, officer);
      // The same person also joins the franchise below the master franchise.
      const invitation = await emailed(
        workerDb.writer,
        franchise,
        withTransactionContext(api.writer, await contextOf(admins[0]!), (tx) =>
          inviteMember(tx, keyStore, { tenantId: franchise, kind: 'staff', email: worker.email }),
        ),
      );
      const below = (await withTransactionContext(api.writer, selfContext(worker.personId), (tx) =>
        acceptInvitation(tx, invitation.token),
      ))!;
      const approverGrant = await request(admins[0]!, {
        tenantId: franchise,
        membershipId: below,
        roleCode: 'finance_approver',
      });

      const failure = await failureOf(approve(admins[1]!, franchise, approverGrant));

      expect(failure.message).toContain('core.grant_conflict');
    });

    it('allows the conflicting role for a different person', async () => {
      const officerPerson = await newStaff(master);
      const approverPerson = await newStaff(franchise);
      const officer = await request(admins[0]!, {
        tenantId: master,
        membershipId: officerPerson.membershipId,
        roleCode: 'finance_officer',
      });
      await approve(admins[1]!, master, officer);
      const approverGrant = await request(admins[0]!, {
        tenantId: franchise,
        membershipId: approverPerson.membershipId,
        roleCode: 'finance_approver',
      });

      await expect(approve(admins[1]!, franchise, approverGrant)).resolves.toMatchObject({
        personId: approverPerson.personId,
      });
    });
  });

  describe('break-glass stays narrow and short (B1, D6; TEN-05)', () => {
    it('refuses break-glass on an inheriting HQ role, even from the owner role', async () => {
      const hqStaff = await newStaff(HQ_TENANT_ID);

      const failure = await failureOf(
        bootstrapGrant(DB, {
          tenantId: HQ_TENANT_ID,
          membershipId: hqStaff.membershipId,
          roleCode: 'registrar',
          requestedBy: runbookA.personId,
          approvedBy: runbookB.personId,
          breakGlass: {
            secondApprovedBy: admins[0]!.personId,
            validTo: new Date(Date.now() + 3_600_000),
          },
        }),
      );

      expect(failure.message).toContain('core.break_glass_too_wide');
    });

    it('gives a break-glass grant on an inheriting role its own tenant only', async () => {
      const responder = await newStaff(master);
      await bootstrapGrant(DB, {
        tenantId: master,
        membershipId: responder.membershipId,
        roleCode: 'franchise_admin',
        requestedBy: runbookA.personId,
        approvedBy: runbookB.personId,
        breakGlass: {
          secondApprovedBy: operator.personId,
          validTo: new Date(Date.now() + 3_600_000),
        },
      });

      const access = await loadCallerAccess(api.writer, responder.personId);
      expect(access.grants.map((grant) => grant.kind)).toEqual(['break_glass']);
      expect(access.tenantIds).toEqual([master]);
      const worker = await newStaff(franchise);
      const below = await failureOf(
        request(responder, {
          tenantId: franchise,
          membershipId: worker.membershipId,
          roleCode: 'counsellor',
        }),
      );
      expect(below.message).toContain('core.tenant_out_of_scope');
      const viaScope = await failureOf(
        withTransactionContext(api.writer, staffContext(responder.personId, [franchise]), (tx) =>
          requestRoleGrant(tx, {
            tenantId: franchise,
            membershipId: worker.membershipId,
            roleCode: 'counsellor',
          }),
        ),
      );
      expect(viaScope.message).toContain('core.grant_not_allowed');
    });

    it('refuses a break-glass grant longer than 24 hours', async () => {
      const worker = await newStaff(master);
      const failure = await failureOf(
        request(admins[0]!, {
          tenantId: master,
          membershipId: worker.membershipId,
          roleCode: 'counsellor',
          kind: 'break_glass',
          purpose: 'Example incident response',
          validTo: new Date(Date.now() + 25 * 3_600_000),
        }),
      );

      expect(failure.code).toBe('23514');
      expect(failure.message).toContain('break_glass_rules');
    });

    it('refuses a break-glass grant that starts later (R2-D4)', async () => {
      const worker = await newStaff(master);
      const failure = await failureOf(
        request(admins[0]!, {
          tenantId: master,
          membershipId: worker.membershipId,
          roleCode: 'counsellor',
          kind: 'break_glass',
          purpose: 'Example incident response',
          validFrom: new Date(Date.now() + 3_600_000),
          validTo: new Date(Date.now() + 7_200_000),
        }),
      );

      expect(failure.message).toContain('core.break_glass_future');
    });

    it('refuses a back-dated grant', async () => {
      const worker = await newStaff(master);
      const failure = await failureOf(
        request(admins[0]!, {
          tenantId: master,
          membershipId: worker.membershipId,
          roleCode: 'counsellor',
          validFrom: new Date(Date.now() - 3_600_000),
        }),
      );

      expect(failure.message).toContain('core.grant_backdated');
    });
  });

  describe('round 3: revocation rights, removability and locking (R3-2, R3-3, R3-8)', () => {
    it('refuses a revocation by a registrar with all-tenant scope who may not grant or remove the role (R3-2)', async () => {
      const registrar = await newStaff(HQ_TENANT_ID);
      await bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId: registrar.membershipId,
        roleCode: 'registrar',
        requestedBy: runbookA.personId,
        approvedBy: runbookB.personId,
      });
      const auditor = await newStaff(HQ_TENANT_ID);
      const auditorGrant = await bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId: auditor.membershipId,
        roleCode: 'security_auditor',
        requestedBy: runbookA.personId,
        approvedBy: runbookB.personId,
      });
      const allTenants: TransactionContext = {
        tenantIds: [],
        personId: registrar.personId,
        scopeAll: true,
        globalScope: hqGlobalScope(),
      };

      const failure = await failureOf(
        withTransactionContext(hq.writer, allTenants, (tx) =>
          revokeRoleGrant(tx, {
            tenantId: HQ_TENANT_ID,
            grantId: auditorGrant,
            reasonCode: 'no_longer_needed',
          }),
        ),
      );

      expect(failure.message).toContain('core.grant_not_allowed');
    });

    it('lets the HQ staff admin appoint local staff but not academic staff (R3-3)', async () => {
      const worker = await newStaff(HQ_TENANT_ID);

      const failure = await failureOf(
        request(operator, {
          tenantId: HQ_TENANT_ID,
          membershipId: worker.membershipId,
          roleCode: 'academic_reviewer',
        }),
      );

      expect(failure.message).toContain('core.grant_not_allowed');
    });

    it('never approves a grant on a membership that is being ended (R3-8)', async () => {
      const worker = await newStaff(master);
      const grantId = await request(admins[0]!, {
        tenantId: master,
        membershipId: worker.membershipId,
        roleCode: 'counsellor',
      });
      const ending = createTestClients('app_api', DB);
      const approving = createTestClients('app_api', DB);
      try {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let locked!: () => void;
        const membershipLocked = new Promise<void>((resolve) => (locked = resolve));
        const end = withTransactionContext(
          ending.writer,
          await contextOf(admins[0]!),
          async (tx) => {
            await tx.execute(sql`SELECT core.end_membership(${master}::uuid,
                                                          ${worker.membershipId}::uuid,
                                                          'contract_ended')`);
            locked();
            await gate;
          },
        );
        await membershipLocked;
        const approveContext = await contextOf(admins[1]!);
        const approval = withTransactionContext(approving.writer, approveContext, (tx) =>
          approveRoleGrant(tx, { tenantId: master, grantId }),
        ).then(
          () => undefined,
          (error: unknown) => error,
        );
        // Release only once the approval really waits on the membership row lock.
        try {
          await waitUntilBlockedOnLock();
        } finally {
          release();
        }
        await end;
        const failure = await failureOf(
          approval.then((error) => (error === undefined ? undefined : Promise.reject(error))),
        );

        expect(failure.message).toContain('core.grant_membership_inactive');
      } finally {
        await Promise.all([ending.close(), approving.close()]);
      }
    });
  });

  describe('revocation and the level change the identity jobs follow', () => {
    // The worker starts the MFA enrolment job and the login-policy sync from
    // the outbox events of these changes (task 14; identity-jobs.int.spec.ts).
    it('reports the level rise of a first MFA-role grant and the fall on revocation', async () => {
      const worker = await newStaff(master);
      const context = await contextOf(admins[1]!);
      const first = await request(admins[0]!, {
        tenantId: master,
        membershipId: worker.membershipId,
        roleCode: 'counsellor',
      });
      const firstChange = await approve(admins[1]!, master, first);
      expect(firstChange).toEqual({
        personId: worker.personId,
        levelBefore: 'password',
        levelAfter: 'mfa',
      });

      const second = await request(admins[0]!, {
        tenantId: master,
        membershipId: worker.membershipId,
        roleCode: 'invigilator',
        scopeObject: { type: 'exam_sitting', id: '01900000-0000-7000-8000-0000000000e1' },
      }).catch(() => undefined);
      // invigilator is a centre role: refused on a master franchise.
      expect(second).toBeUndefined();

      const revoked = await withTransactionContext(api.writer, context, (tx) =>
        revokeRoleGrant(tx, { tenantId: master, grantId: first, reasonCode: 'no_longer_needed' }),
      );
      expect(revoked).toEqual({
        personId: worker.personId,
        levelBefore: 'mfa',
        levelAfter: 'password',
      });
      expect((await loadCallerAccess(api.writer, worker.personId)).grants).toEqual([]);
    });
  });

  describe('cross-tenant isolation as every login role (TEN-01, TEN-02)', () => {
    it('core.role_grants', async () => {
      const other = await newStaff(elsewhere);
      await bootstrapGrant(DB, {
        tenantId: elsewhere,
        membershipId: other.membershipId,
        roleCode: 'franchise_admin',
        requestedBy: runbookA.personId,
        approvedBy: runbookB.personId,
      });

      const violations = await checkCrossTenantIsolation({
        database: DB,
        table: 'core.role_grants',
        tenantColumn: 'tenant_id',
        own: master,
        other: elsewhere,
        updateColumn: 'status',
        readers: ['app_api'],
      });

      expect(violations).toEqual([]);
    });
  });
});
