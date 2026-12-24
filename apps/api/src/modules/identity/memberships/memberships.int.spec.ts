import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  LOGIN_ROLES,
  loadCallerAccess,
  withTransactionContext,
  type DatabaseClients,
  type TransactionContext,
} from '../../../platform/index.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import { checkCrossTenantIsolation } from '../../../platform/db/testing/cross-tenant-kit.js';
import {
  bootstrapGrant,
  createFakeStaffPerson,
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
  type SeededOperator,
} from '../../../platform/db/testing/identity-fixtures.js';
import { hqGlobalScope } from '../../../platform/db/testing/tenancy-fixtures.js';
import { createTestClients } from '../../../platform/db/testing/test-database.js';
import {
  acceptInvitation,
  endMembership,
  findPersonsByEmail,
  inviteMember,
  revokeInvitation,
} from '../index.js';
import { emailed } from './testing/emailed-invitation.js';

// Staff memberships need the person's consent and an authorized caller
// (database design D3 "Protected write paths", D4; data model 2.19.3;
// threat model PG-6, TOP-3, IDN-12; V-N1; reviews S1, S3, S4, N1, N5;
// Milestone 0 task 12). A membership comes only from an invitation accepted
// in the invitee's own verified session or from a brand-new staff person,
// only a caller holding `core.membership.manage` may start either, and a
// franchise administrator can never pull another tenant's person into their
// scope to read their personal data.

const DB = 'scratch_memberships';

/** True when the error chain holds SQLSTATE 42501 (no grant, or refused by RLS). */
function refused(error: unknown): boolean {
  let current: unknown = error;
  while (current instanceof Error) {
    if ((current as { code?: unknown }).code === '42501') return true;
    current = current.cause;
  }
  return false;
}

type Member = FakePerson & { membershipId: string };

describe('staff memberships only with consent (D3, V-N1, TOP-3)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let hq: DatabaseClients;
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let franchiseA: string;
  let franchiseB: string;
  let seeded: SeededOperator;
  let adminA: Member;
  let staffB: Member;

  /**
   * The HQ staff administrator's real context: tenants from their grants
   * (loadCallerAccess), on the app_api pool. Never all-tenant scope: the
   * role does not allow it (review R3-5).
   */
  async function operatorContext(): Promise<TransactionContext> {
    const access = await loadCallerAccess(api.writer, seeded.operator.personId);
    return staffContext(seeded.operator.personId, access.tenantIds);
  }

  /** The HQ pool with an all-tenant authorization but no person (only to show inserts are refused). */
  function hqPool(): TransactionContext {
    return { tenantIds: [], personId: null, scopeAll: true, globalScope: hqGlobalScope() };
  }

  const asAdminA = (): TransactionContext => staffContext(adminA.personId, [franchiseA]);

  /** Person ids whose personal data the caller can read, by email blind index. */
  function visibleByEmail(context: TransactionContext, email: string): Promise<string[]> {
    return withTransactionContext(api.writer, context, (tx) =>
      findPersonsByEmail(tx, keyStore, email),
    );
  }

  /** Reason codes of the audit events with this action and target. */
  async function auditReasons(action: string, targetId: string): Promise<string[]> {
    const sealer = createTestClients('app_audit_sealer', DB);
    try {
      const { rows } = await sealer.writerPool.query<{ reason: string }>(
        `SELECT reason_code AS reason FROM audit.events WHERE action = $1 AND target_id = $2::uuid`,
        [action, targetId],
      );
      return rows.map((row) => row.reason);
    } finally {
      await sealer.close();
    }
  }

  /** A self-registered person who joined the tenant through an invitation, without any role. */
  async function plainMember(tenantId: string): Promise<Member & { subject: string }> {
    const person = await registerFakePerson(api, keyStore, fakeEmail('member'));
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

  /** A franchise administrator of the tenant (granted as the bootstrap runbook would). */
  async function adminOf(tenantId: string): Promise<Member> {
    const admin = await createFakeStaffPerson(api, await operatorContext(), keyStore, tenantId);
    await bootstrapGrant(DB, {
      tenantId,
      membershipId: admin.membershipId,
      roleCode: 'franchise_admin',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    return admin;
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    hq = createTestClients('app_api_hq', DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    seeded = await seedOperator(DB, api, keyStore);
    adminA = await adminOf(franchiseA);
    staffB = await createFakeStaffPerson(api, await operatorContext(), keyStore, franchiseB);
  });

  afterAll(async () => {
    await Promise.all([hq.close(), api.close(), worker.close()]);
  });

  describe('no app role inserts a membership directly', () => {
    it.each([
      ['app_api', () => asAdminA()],
      ['app_api_hq', () => hqPool()],
    ] as const)('%s gets permission denied', async (role, context) => {
      const clients = role === 'app_api' ? api : hq;
      const failure = await failureOf(
        withTransactionContext(clients.writer, context(), (tx) =>
          tx.execute(sql`INSERT INTO core.memberships (tenant_id, person_id, kind, origin,
                                                       valid_from)
                         VALUES (${franchiseA}::uuid, ${staffB.personId}::uuid, 'staff',
                                 'new_person', now())`),
        ),
      );

      expect(failure.code).toBe('42501');
    });
  });

  describe('invitations (2.19.3, IDN-12)', () => {
    it("is accepted only in the invitee's own session, then opens the tenant's view of them", async () => {
      const invitee = await registerFakePerson(api, keyStore, fakeEmail('invitee'));
      expect(await visibleByEmail(asAdminA(), invitee.email)).toEqual([]);

      const invitation = await emailed(
        worker.writer,
        franchiseA,
        withTransactionContext(api.writer, asAdminA(), (tx) =>
          inviteMember(tx, keyStore, { tenantId: franchiseA, kind: 'staff', email: invitee.email }),
        ),
      );
      const membershipId = await withTransactionContext(
        api.writer,
        selfContext(invitee.personId),
        (tx) => acceptInvitation(tx, invitation.token),
      );

      expect(await visibleByEmail(asAdminA(), invitee.email)).toEqual([invitee.personId]);
      const access = await loadCallerAccess(api.writer, invitee.personId);
      expect(access.memberships.map((m) => [m.tenantId, m.membershipId])).toEqual([
        [franchiseA, membershipId],
      ]);
      expect(access.tenantIds).toEqual([franchiseA]);
    });

    it('builds the token from the lower-case tenant id and stores only its hash (N8)', async () => {
      const invitee = await registerFakePerson(api, keyStore, fakeEmail('hash'));
      const invitation = await emailed(
        worker.writer,
        franchiseA.toUpperCase(),
        withTransactionContext(api.writer, asAdminA(), (tx) =>
          inviteMember(tx, keyStore, {
            tenantId: franchiseA.toUpperCase(),
            kind: 'staff',
            email: invitee.email,
          }),
        ),
      );

      const stored = await withTransactionContext(api.writer, asAdminA(), async (tx) => {
        const result = await tx.execute<{ hash: string; text: string }>(
          sql`SELECT encode(token_sha256, 'hex') AS hash, i::text AS text FROM core.invitations i
               WHERE i.tenant_id = ${franchiseA}::uuid AND i.id = ${invitation.invitationId}::uuid`,
        );
        return result.rows[0]!;
      });
      expect(invitation.token.startsWith(`${franchiseA}.`)).toBe(true);
      expect(stored.text).not.toContain(invitation.token.split('.')[1]);
      expect(stored.hash).toHaveLength(64);
      await expect(
        withTransactionContext(api.writer, selfContext(invitee.personId), (tx) =>
          acceptInvitation(tx, invitation.token),
        ),
      ).resolves.toBeDefined();
    });

    it('refuses a used, altered or foreign-tenant token', async () => {
      const invitee = await registerFakePerson(api, keyStore, fakeEmail('reuse'));
      const invitation = await emailed(
        worker.writer,
        franchiseA,
        withTransactionContext(api.writer, asAdminA(), (tx) =>
          inviteMember(tx, keyStore, { tenantId: franchiseA, kind: 'staff', email: invitee.email }),
        ),
      );
      const accept = (token: string) =>
        withTransactionContext(api.writer, selfContext(invitee.personId), (tx) =>
          acceptInvitation(tx, token),
        );
      const secret = invitation.token.split('.')[1]!;

      const altered = await failureOf(accept(`${franchiseA}.${'A'.repeat(43)}`));
      const otherTenant = await failureOf(accept(`${franchiseB}.${secret}`));
      await accept(invitation.token);
      const reused = await failureOf(accept(invitation.token));

      for (const failure of [altered, otherTenant, reused]) {
        expect(failure.code).toBe('42501');
        expect(failure.message).toContain('core.invitation_invalid');
      }
    });

    it('cannot be accepted without a signed-in person', async () => {
      const failure = await failureOf(
        withTransactionContext(
          api.writer,
          { tenantIds: [], personId: null, scopeAll: false },
          (tx) => acceptInvitation(tx, `${franchiseA}.${'B'.repeat(43)}`),
        ),
      );

      expect(failure.message).toContain('core.sign_in_required');
    });

    it('cannot be accepted with an email an administrator typed in (S3)', async () => {
      // The staff person of franchise B was created by an administrator: their
      // email was never verified by the identity provider.
      const invitation = await emailed(
        worker.writer,
        franchiseA,
        withTransactionContext(api.writer, asAdminA(), (tx) =>
          inviteMember(tx, keyStore, { tenantId: franchiseA, kind: 'staff', email: staffB.email }),
        ),
      );
      const membership = await withTransactionContext(
        api.writer,
        selfContext(staffB.personId),
        (tx) => acceptInvitation(tx, invitation.token),
      );

      expect(membership).toBeUndefined();
      expect((await loadCallerAccess(api.writer, staffB.personId)).tenantIds).toEqual([franchiseB]);
    });

    it("cannot be created for a tenant outside the inviter's scope", async () => {
      const failure = await failureOf(
        emailed(
          worker.writer,
          franchiseB,
          withTransactionContext(api.writer, asAdminA(), (tx) =>
            inviteMember(tx, keyStore, {
              tenantId: franchiseB,
              kind: 'staff',
              email: fakeEmail('elsewhere'),
            }),
          ),
        ),
      );

      expect(failure.message).toContain('core.tenant_out_of_scope');
    });

    it('invites an owner only with the permission on the HQ tenant', async () => {
      const email = fakeEmail('owner');
      const franchiseAdmin = await failureOf(
        emailed(
          worker.writer,
          franchiseA,
          withTransactionContext(api.writer, asAdminA(), (tx) =>
            inviteMember(tx, keyStore, { tenantId: franchiseA, kind: 'owner', email }),
          ),
        ),
      );
      const hqStaffAdmin = await emailed(
        worker.writer,
        franchiseA,
        withTransactionContext(api.writer, await operatorContext(), (tx) =>
          inviteMember(tx, keyStore, { tenantId: franchiseA, kind: 'owner', email }),
        ),
      );

      expect(franchiseAdmin.message).toContain('core.permission_denied');
      expect(hqStaffAdmin.invitationId).toBeDefined();
    });

    it('can be revoked, and is revoked when the inviter leaves (N5)', async () => {
      const inviter = await adminOf(franchiseA);
      const asInviter = staffContext(inviter.personId, [franchiseA]);
      const first = await emailed(
        worker.writer,
        franchiseA,
        withTransactionContext(api.writer, asInviter, (tx) =>
          inviteMember(tx, keyStore, {
            tenantId: franchiseA,
            kind: 'staff',
            email: fakeEmail('a'),
          }),
        ),
      );
      const second = await emailed(
        worker.writer,
        franchiseA,
        withTransactionContext(api.writer, asInviter, (tx) =>
          inviteMember(tx, keyStore, {
            tenantId: franchiseA,
            kind: 'staff',
            email: fakeEmail('b'),
          }),
        ),
      );

      await withTransactionContext(api.writer, asAdminA(), (tx) =>
        revokeInvitation(tx, { tenantId: franchiseA, invitationId: first.invitationId }),
      );
      // A franchise admin's membership can only be ended by someone who may
      // remove that role (target protection): the HQ staff administrator.
      await withTransactionContext(api.writer, await operatorContext(), (tx) =>
        endMembership(tx, {
          tenantId: franchiseA,
          membershipId: inviter.membershipId,
          reasonCode: 'contract_ended',
        }),
      );

      const statuses = await withTransactionContext(api.writer, asAdminA(), async (tx) => {
        const result = await tx.execute<{ id: string; status: string }>(
          sql`SELECT id::text, status FROM core.invitations
               WHERE tenant_id = ${franchiseA}::uuid AND invited_by = ${inviter.personId}::uuid
               ORDER BY id`,
        );
        return result.rows.map((row) => [row.id, row.status]);
      });
      expect(statuses).toEqual([
        [first.invitationId, 'revoked'],
        [second.invitationId, 'revoked'],
      ]);
      // One audit event for the invitation revoked with its inviter (R2-D3).
      expect(await auditReasons('core.invitation.revoked', second.invitationId)).toEqual([
        'inviter_left',
      ]);
    });

    it('cannot be accepted once the inviter lost the permission to invite (P2-2)', async () => {
      const inviter = await createFakeStaffPerson(
        api,
        await operatorContext(),
        keyStore,
        franchiseA,
      );
      const grantId = await bootstrapGrant(DB, {
        tenantId: franchiseA,
        membershipId: inviter.membershipId,
        roleCode: 'franchise_admin',
        requestedBy: seeded.runbookA.personId,
        approvedBy: seeded.runbookB.personId,
      });
      const invitee = await registerFakePerson(api, keyStore, fakeEmail('late'));
      const invitation = await emailed(
        worker.writer,
        franchiseA,
        withTransactionContext(api.writer, staffContext(inviter.personId, [franchiseA]), (tx) =>
          inviteMember(tx, keyStore, { tenantId: franchiseA, kind: 'staff', email: invitee.email }),
        ),
      );
      await withTransactionContext(api.writer, await operatorContext(), (tx) =>
        tx.execute(sql`SELECT * FROM core.revoke_role_grant(${franchiseA}::uuid, ${grantId}::uuid,
                                                            'left_the_role')`),
      );

      const failure = await failureOf(
        withTransactionContext(api.writer, selfContext(invitee.personId), (tx) =>
          acceptInvitation(tx, invitation.token),
        ),
      );

      expect(failure.message).toContain('core.invitation_invalid');
    });
  });

  describe('a member without the permission is refused (S1)', () => {
    let plain: Member & { subject: string };
    const asPlain = (): TransactionContext => staffContext(plain.personId, [franchiseA]);

    beforeAll(async () => {
      plain = await plainMember(franchiseA);
    });

    it('cannot invite', async () => {
      const failure = await failureOf(
        emailed(
          worker.writer,
          franchiseA,
          withTransactionContext(api.writer, asPlain(), (tx) =>
            inviteMember(tx, keyStore, {
              tenantId: franchiseA,
              kind: 'staff',
              email: fakeEmail('x'),
            }),
          ),
        ),
      );

      expect(failure.message).toContain('core.permission_denied');
    });

    it('cannot create a staff person', async () => {
      const failure = await failureOf(createFakeStaffPerson(api, asPlain(), keyStore, franchiseA));

      expect(failure.message).toContain('core.permission_denied');
    });

    it('cannot end a membership', async () => {
      const failure = await failureOf(
        withTransactionContext(api.writer, asPlain(), (tx) =>
          endMembership(tx, {
            tenantId: franchiseA,
            membershipId: adminA.membershipId,
            reasonCode: 'contract_ended',
          }),
        ),
      );

      expect(failure.message).toContain('core.permission_denied');
    });

    it('cannot revoke an invitation', async () => {
      const invitation = await emailed(
        worker.writer,
        franchiseA,
        withTransactionContext(api.writer, asAdminA(), (tx) =>
          inviteMember(tx, keyStore, {
            tenantId: franchiseA,
            kind: 'staff',
            email: fakeEmail('r'),
          }),
        ),
      );
      const failure = await failureOf(
        withTransactionContext(api.writer, asPlain(), (tx) =>
          revokeInvitation(tx, { tenantId: franchiseA, invitationId: invitation.invitationId }),
        ),
      );

      expect(failure.message).toContain('core.permission_denied');
    });

    it("cannot end another person's sessions, but can end their own", async () => {
      const other = await failureOf(
        withTransactionContext(api.writer, asPlain(), (tx) =>
          tx.execute(sql`SELECT core.revoke_account_tokens(${adminA.personId}::uuid)`),
        ),
      );
      await withTransactionContext(api.writer, asPlain(), (tx) =>
        tx.execute(sql`SELECT core.revoke_account_tokens(${plain.personId}::uuid)`),
      );

      expect(other.message).toContain('core.permission_denied');
    });

    it('cannot offboard anyone', async () => {
      const failure = await failureOf(
        withTransactionContext(worker.writer, selfContext(plain.personId), (tx) =>
          tx.execute(sql`SELECT * FROM core.offboard_person(${adminA.personId}::uuid,
                                                            'contract_ended')`),
        ),
      );

      expect(failure.message).toContain('core.person_out_of_scope');
    });
  });

  describe('protected targets (review round 2: P2-1, R2-S2, R2-N4)', () => {
    it('ends or offboards an owner membership only with the HQ permission (P2-1)', async () => {
      const owner = await createFakeStaffPerson(
        api,
        await operatorContext(),
        keyStore,
        franchiseA,
        {
          kind: 'owner',
        },
      );

      const end = await failureOf(
        withTransactionContext(api.writer, asAdminA(), (tx) =>
          endMembership(tx, {
            tenantId: franchiseA,
            membershipId: owner.membershipId,
            reasonCode: 'contract_ended',
          }),
        ),
      );
      const offboard = await failureOf(
        withTransactionContext(worker.writer, selfContext(adminA.personId), (tx) =>
          tx.execute(sql`SELECT * FROM core.offboard_person(${owner.personId}::uuid,
                                                            'contract_ended')`),
        ),
      );
      expect(end.message).toContain('core.permission_denied');
      expect(offboard.message).toContain('core.permission_denied');

      await withTransactionContext(api.writer, await operatorContext(), (tx) =>
        endMembership(tx, {
          tenantId: franchiseA,
          membershipId: owner.membershipId,
          reasonCode: 'contract_ended',
        }),
      );
    });

    it('never lets the staff administrator end, offboard or sign out a security auditor (R2-S2)', async () => {
      const auditor = await plainMember(HQ_TENANT_ID);
      await bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId: auditor.membershipId,
        roleCode: 'security_auditor',
        requestedBy: seeded.runbookA.personId,
        approvedBy: seeded.runbookB.personId,
      });
      const operatorOnApi = staffContext(seeded.operator.personId, [HQ_TENANT_ID]);

      const end = await failureOf(
        withTransactionContext(api.writer, operatorOnApi, (tx) =>
          endMembership(tx, {
            tenantId: HQ_TENANT_ID,
            membershipId: auditor.membershipId,
            reasonCode: 'contract_ended',
          }),
        ),
      );
      const offboard = await failureOf(
        withTransactionContext(worker.writer, selfContext(seeded.operator.personId), (tx) =>
          tx.execute(sql`SELECT * FROM core.offboard_person(${auditor.personId}::uuid,
                                                            'contract_ended')`),
        ),
      );
      const signOut = await failureOf(
        withTransactionContext(api.writer, operatorOnApi, (tx) =>
          tx.execute(sql`SELECT core.revoke_account_tokens(${auditor.personId}::uuid)`),
        ),
      );

      expect(end.message).toContain('core.target_protected');
      expect(offboard.message).toContain('core.target_protected');
      expect(signOut.message).toContain('core.permission_denied');
    });

    it('lets a franchise end its own membership of a person who holds roles elsewhere (R3-1)', async () => {
      const shared = await plainMember(franchiseA);
      const inB = await joinTenant(api, await operatorContext(), api, keyStore, shared, franchiseB);
      await bootstrapGrant(DB, {
        tenantId: franchiseB,
        membershipId: inB,
        roleCode: 'counsellor',
        requestedBy: seeded.runbookA.personId,
        approvedBy: seeded.runbookB.personId,
      });

      await withTransactionContext(api.writer, asAdminA(), (tx) =>
        endMembership(tx, {
          tenantId: franchiseA,
          membershipId: shared.membershipId,
          reasonCode: 'contract_ended',
        }),
      );

      expect((await loadCallerAccess(api.writer, shared.personId)).tenantIds).toEqual([franchiseB]);
    });

    it('refuses to end a membership that carries a role the caller may not remove (R3-1, R3-3)', async () => {
      const coAdmin = await adminOf(franchiseA);

      const failure = await failureOf(
        withTransactionContext(api.writer, asAdminA(), (tx) =>
          endMembership(tx, {
            tenantId: franchiseA,
            membershipId: coAdmin.membershipId,
            reasonCode: 'contract_ended',
          }),
        ),
      );

      expect(failure.message).toContain('core.target_protected');
    });

    it("lets the HQ staff admin end a registrar's franchise membership, never offboard them (R3-1)", async () => {
      const registrar = await plainMember(HQ_TENANT_ID);
      await bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId: registrar.membershipId,
        roleCode: 'registrar',
        requestedBy: seeded.runbookA.personId,
        approvedBy: seeded.runbookB.personId,
      });
      const temporary = await joinTenant(
        api,
        await operatorContext(),
        api,
        keyStore,
        registrar,
        franchiseA,
      );

      await withTransactionContext(api.writer, await operatorContext(), (tx) =>
        endMembership(tx, {
          tenantId: franchiseA,
          membershipId: temporary,
          reasonCode: 'visit_ended',
        }),
      );
      const offboard = await failureOf(
        withTransactionContext(worker.writer, selfContext(seeded.operator.personId), (tx) =>
          tx.execute(sql`SELECT * FROM core.offboard_person(${registrar.personId}::uuid,
                                                            'contract_ended')`),
        ),
      );

      expect(offboard.message).toContain('core.target_protected');
      expect(
        (await loadCallerAccess(api.writer, registrar.personId)).memberships.map((m) => m.tenantId),
      ).toEqual([HQ_TENANT_ID]);
    });

    it('lets the HQ staff admin remove academic staff it may not appoint (R3-3)', async () => {
      const reviewer = await plainMember(HQ_TENANT_ID);
      await bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId: reviewer.membershipId,
        roleCode: 'academic_reviewer',
        requestedBy: seeded.runbookA.personId,
        approvedBy: seeded.runbookB.personId,
      });

      await withTransactionContext(api.writer, await operatorContext(), (tx) =>
        endMembership(tx, {
          tenantId: HQ_TENANT_ID,
          membershipId: reviewer.membershipId,
          reasonCode: 'contract_ended',
        }),
      );

      expect((await loadCallerAccess(api.writer, reviewer.personId)).memberships).toEqual([]);
    });

    it('signs someone out only when all their staff links are in permitted tenants (R2-N4)', async () => {
      const shared = await plainMember(franchiseA);
      await joinTenant(api, await operatorContext(), api, keyStore, shared, franchiseB);
      const signOut = (context: TransactionContext) =>
        withTransactionContext(api.writer, context, (tx) =>
          tx.execute(sql`SELECT core.revoke_account_tokens(${shared.personId}::uuid)`),
        );

      const byFranchiseAdmin = await failureOf(signOut(asAdminA()));
      await signOut(staffContext(seeded.operator.personId, [HQ_TENANT_ID]));

      expect(byFranchiseAdmin.message).toContain('core.permission_denied');
    });
  });

  describe("a franchise admin cannot make another tenant's person visible (V-N1)", () => {
    async function staffBStaysHidden(): Promise<void> {
      expect(await visibleByEmail(asAdminA(), staffB.email)).toEqual([]);
      const rows = await withTransactionContext(api.writer, asAdminA(), async (tx) => {
        const result = await tx.execute<{ one: number }>(
          sql`SELECT 1 AS one FROM core.person_pii WHERE person_id = ${staffB.personId}::uuid`,
        );
        return result.rows.length;
      });
      expect(rows).toBe(0);
    }

    it('(1) a direct membership insert is refused', async () => {
      const failure = await failureOf(
        withTransactionContext(api.writer, asAdminA(), (tx) =>
          tx.execute(sql`INSERT INTO core.memberships (tenant_id, person_id, kind, origin,
                                                       valid_from)
                         VALUES (${franchiseA}::uuid, ${staffB.personId}::uuid, 'staff',
                                 'new_person', now())`),
        ),
      );

      expect(failure.code).toBe('42501');
      await staffBStaysHidden();
    });

    it('(2) a direct call of core.apply_person_link() is refused', async () => {
      const failure = await failureOf(
        withTransactionContext(api.writer, asAdminA(), (tx) =>
          tx.execute(sql`SELECT core.apply_person_link(${franchiseA}::uuid,
                                                       ${staffB.personId}::uuid, 'staff',
                                                       ${staffB.membershipId}::uuid, NULL, now(),
                                                       NULL)`),
        ),
      );

      expect(failure.code).toBe('42501');
      await staffBStaysHidden();
    });

    it("(3) accepting an invitation for someone else's email is refused and audited (N1)", async () => {
      const invitation = await emailed(
        worker.writer,
        franchiseA,
        withTransactionContext(api.writer, asAdminA(), (tx) =>
          inviteMember(tx, keyStore, { tenantId: franchiseA, kind: 'staff', email: staffB.email }),
        ),
      );
      const membership = await withTransactionContext(
        api.writer,
        selfContext(adminA.personId),
        (tx) => acceptInvitation(tx, invitation.token),
      );

      // The API answers as for an invalid token: nothing about the invitation leaks.
      expect(membership).toBeUndefined();
      const sealer = createTestClients('app_audit_sealer', DB);
      try {
        const { rows } = await sealer.writerPool.query<{ outcome: string; reason: string }>(
          `SELECT outcome, reason_code AS reason FROM audit.events
            WHERE action = 'core.invitation.refused' AND target_id = $1::uuid`,
          [invitation.invitationId],
        );
        expect(rows).toEqual([{ outcome: 'denied', reason: 'other_person' }]);
      } finally {
        await sealer.close();
      }
      await staffBStaysHidden();
    });

    it('(4) a forged or mismatched source event through the worker is refused', async () => {
      const forged = await failureOf(
        withTransactionContext(worker.writer, asAdminA(), (tx) =>
          tx.execute(sql`SELECT core.apply_person_link(${franchiseA}::uuid,
                                                       ${staffB.personId}::uuid, 'student',
                                                       ${staffB.personId}::uuid,
                                                       app.uuidv7(), now(), NULL)`),
        ),
      );
      // The real membership of the person in franchise B, claimed for A.
      const mismatched = await failureOf(
        withTransactionContext(worker.writer, asAdminA(), (tx) =>
          tx.execute(sql`SELECT core.apply_person_link(${franchiseA}::uuid,
                                                       ${staffB.personId}::uuid, 'staff',
                                                       ${staffB.membershipId}::uuid, NULL, now(),
                                                       NULL)`),
        ),
      );

      expect(forged.code).toBe('42501');
      expect(forged.message).toContain('core.link_source_unavailable');
      expect(mismatched.code).toBe('42501');
      expect(mismatched.message).toContain('core.link_source_invalid');
      await staffBStaysHidden();
    });

    it("(5) a new staff person cannot be created in another tenant's scope", async () => {
      const failure = await failureOf(createFakeStaffPerson(api, asAdminA(), keyStore, franchiseB));

      expect(failure.message).toContain('core.tenant_out_of_scope');
    });
  });

  describe('ending access (TEN-04)', () => {
    it('an expired membership loses access even while the person is signed in', async () => {
      const temp = await createFakeStaffPerson(api, await operatorContext(), keyStore, franchiseA, {
        validTo: new Date(Date.now() + 2_000),
      });
      expect((await loadCallerAccess(api.writer, temp.personId)).tenantIds).toEqual([franchiseA]);
      expect(await visibleByEmail(asAdminA(), temp.email)).toEqual([temp.personId]);

      // The database clock decides expiry; waiting is the only honest way
      // to let it pass.
      await sleep(2_500);

      const access = await loadCallerAccess(api.writer, temp.personId);
      expect(access.tenantIds).toEqual([]);
      expect(access.memberships).toEqual([]);
      expect(await visibleByEmail(asAdminA(), temp.email)).toEqual([]);
    });

    it('an ended membership closes the person link in the same transaction', async () => {
      const leaver = await createFakeStaffPerson(
        api,
        await operatorContext(),
        keyStore,
        franchiseA,
      );
      await sleep(5);

      await withTransactionContext(api.writer, asAdminA(), (tx) =>
        endMembership(tx, {
          tenantId: franchiseA,
          membershipId: leaver.membershipId,
          reasonCode: 'contract_ended',
        }),
      );

      expect((await loadCallerAccess(api.writer, leaver.personId)).tenantIds).toEqual([]);
      expect(await visibleByEmail(asAdminA(), leaver.email)).toEqual([]);
      // The person still sees their own data (self scope).
      expect(await visibleByEmail(selfContext(leaver.personId), leaver.email)).toEqual([
        leaver.personId,
      ]);
    });

    it('a membership of another tenant cannot be ended', async () => {
      const failure = await failureOf(
        withTransactionContext(api.writer, asAdminA(), (tx) =>
          endMembership(tx, {
            tenantId: franchiseB,
            membershipId: staffB.membershipId,
            reasonCode: 'contract_ended',
          }),
        ),
      );

      expect(failure.message).toContain('core.permission_denied');
    });
  });

  describe('isolation as every login role (TEN-01, TEN-02; S4)', () => {
    it.each([
      ['core.memberships', 'title'],
      ['core.invitations', 'status'],
      ['core.person_tenant_links', 'valid_to'],
    ])('tenant walls on %s', async (table, updateColumn) => {
      const violations = await checkCrossTenantIsolation({
        database: DB,
        table,
        tenantColumn: 'tenant_id',
        own: franchiseA,
        other: franchiseB,
        updateColumn,
        roles: LOGIN_ROLES,
        readers: ['app_api'],
      });

      expect(violations).toEqual([]);
    });

    it.each([
      ['core.persons', 'id'],
      ['core.person_pii', 'person_id'],
      ['core.accounts', 'person_id'],
    ])(
      'person walls on %s: only the person themselves, nothing without context',
      async (table, column) => {
        const me = await plainMember(franchiseB);
        const violations: string[] = [];
        for (const role of LOGIN_ROLES) {
          const clients = createTestClients(role, DB);
          try {
            for (const context of [
              selfContext(me.personId),
              { tenantIds: [], personId: null, scopeAll: false },
            ] satisfies TransactionContext[]) {
              const outcome = await withTransactionContext(clients.writer, context, async (tx) => {
                const result = await tx.execute<{ person: string }>(
                  sql`SELECT ${sql.identifier(column)}::text AS person FROM ${sql.raw(table)}`,
                );
                const update = await tx
                  .execute(
                    sql`UPDATE ${sql.raw(table)} SET ${sql.identifier(column)} = ${sql.identifier(column)}
                       WHERE ${sql.identifier(column)} <> ${me.personId}::uuid`,
                  )
                  .then((done) => (done as { rowCount?: number | null }).rowCount ?? 0)
                  .catch(() => 0);
                return { persons: result.rows.map((row) => row.person), updated: update };
              }).catch((error: unknown) =>
                refused(error) ? { persons: [], updated: 0 } : Promise.reject(error),
              );
              const others = outcome.persons.filter((person) => person !== me.personId);
              if (others.length > 0)
                violations.push(`${role} reads ${others.length} other person(s)`);
              if (context.personId === null && outcome.persons.length > 0) {
                violations.push(`${role} reads rows without context`);
              }
              if (outcome.updated > 0) violations.push(`${role} updates another person's row`);
            }
          } finally {
            await clients.close();
          }
        }

        expect(violations).toEqual([]);
      },
    );
  });
});
