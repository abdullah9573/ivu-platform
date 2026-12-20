import { randomUUID } from 'node:crypto';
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
} from '../../../platform/db/testing/identity-fixtures.js';
import { createTestClients } from '../../../platform/db/testing/test-database.js';
import { approveRoleGrant, requestRoleGrant } from '../index.js';

// The Milestone 1 HQ-only roles from the reference data (task 1; owner
// decisions 2026-12-19, milestone Decisions 9 and 12): franchise_director,
// due_diligence_reviewer and admissions_officer are never granted on a
// franchise tenant, and a franchise_director grant needs a second approver
// who is neither the requester nor the first approver, holds a current HQ
// privileged grant and no role in conflict with it (migration
// 20261221000400, core.role_grants_catalog_guard(); fix round 1, D3).

const DB = 'scratch_m1_roles';

type Staff = FakePerson & { membershipId: string };

describe('HQ-only Milestone 1 roles (task 1, Decisions 9 and 12)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let franchise: string;
  let operator: FakePerson;
  let runbookA: FakePerson;
  let runbookB: FakePerson;
  /** An HQ privacy officer: a valid second approver. */
  let runbookC: FakePerson;
  /** A person without any HQ grant. */
  let outsider: FakePerson;
  /** An HQ privacy officer who also reviews due diligence (conflicts with the director). */
  let conflicted: FakePerson;

  /** A seed HQ membership with one approved grant, as the bootstrap runbook sets up. */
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
      });
    }
    return person;
  }

  async function contextOf(person: FakePerson) {
    const access = await loadCallerAccess(api.writer, person.personId);
    return staffContext(person.personId, access.tenantIds);
  }

  async function newStaff(tenantId: string): Promise<Staff> {
    const person = await registerFakePerson(api, keyStore, fakeEmail('staff'));
    const membershipId = await joinTenant(
      api,
      await contextOf(operator),
      api,
      keyStore,
      person,
      tenantId,
    );
    return { ...person, membershipId };
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    franchise = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise');
    ({ operator, runbookA, runbookB } = await seedOperator(DB, api, keyStore));
    runbookC = await hqHolder(['privacy_officer']);
    outsider = await registerFakePerson(api, keyStore, fakeEmail('outsider'));
    conflicted = await hqHolder(['privacy_officer', 'due_diligence_reviewer']);
  });

  afterAll(async () => {
    await api.close();
  });

  it.each(['franchise_director', 'due_diligence_reviewer', 'admissions_officer'])(
    'refuses %s on a franchise tenant, through the grant function and from the owner role',
    async (roleCode) => {
      const worker = await newStaff(franchise);

      const requested = await failureOf(
        withTransactionContext(api.writer, await contextOf(operator), (tx) =>
          requestRoleGrant(tx, {
            tenantId: franchise,
            membershipId: worker.membershipId,
            roleCode,
          }),
        ),
      );
      const direct = await failureOf(
        bootstrapGrant(DB, {
          tenantId: franchise,
          membershipId: worker.membershipId,
          roleCode,
          requestedBy: runbookA.personId,
          approvedBy: runbookB.personId,
        }),
      );

      expect(requested.message).toContain('core.role_scope_mismatch');
      expect(direct.message).toContain('core.role_scope_mismatch');
    },
  );

  it('lets the HQ staff administrator appoint an admissions officer on HQ', async () => {
    const officer = await newStaff(HQ_TENANT_ID);
    const grantId = await withTransactionContext(api.writer, await contextOf(operator), (tx) =>
      requestRoleGrant(tx, {
        tenantId: HQ_TENANT_ID,
        membershipId: officer.membershipId,
        roleCode: 'admissions_officer',
      }),
    );

    // Not privileged and no approval needed: the requester may approve.
    await withTransactionContext(api.writer, await contextOf(operator), (tx) =>
      approveRoleGrant(tx, { tenantId: HQ_TENANT_ID, grantId }),
    );
    const access = await loadCallerAccess(api.writer, officer.personId);
    expect(access.grants.map((grant) => grant.role.code)).toEqual(['admissions_officer']);
  });

  it('refuses a franchise_director grant without a second approver, even from the owner role', async () => {
    const director = await newStaff(HQ_TENANT_ID);

    const failure = await failureOf(
      bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId: director.membershipId,
        roleCode: 'franchise_director',
        requestedBy: runbookA.personId,
        approvedBy: runbookB.personId,
      }),
    );

    expect(failure.code).toBe('42501');
    expect(failure.message).toContain('core.grant_needs_second_approver');
  });

  it('refuses a second approver who is the first approver or the requester', async () => {
    const director = await newStaff(HQ_TENANT_ID);

    for (const second of [runbookB, runbookA]) {
      const failure = await failureOf(
        bootstrapGrant(DB, {
          tenantId: HQ_TENANT_ID,
          membershipId: director.membershipId,
          roleCode: 'franchise_director',
          requestedBy: runbookA.personId,
          approvedBy: runbookB.personId,
          secondApprovedBy: second.personId,
        }),
      );
      expect(failure.message).toContain('core.grant_needs_second_approver');
    }
  });

  it.each([
    ['holds no HQ privileged grant', () => outsider, 'core.grant_second_approver_not_authorized'],
    [
      'holds a role in conflict with franchise_director',
      () => conflicted,
      'core.grant_second_approver_conflict',
    ],
  ])('refuses a second approver who %s (D3)', async (_label, second, message) => {
    const director = await newStaff(HQ_TENANT_ID);

    const failure = await failureOf(
      bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId: director.membershipId,
        roleCode: 'franchise_director',
        requestedBy: runbookA.personId,
        approvedBy: runbookB.personId,
        secondApprovedBy: second().personId,
      }),
    );

    expect(failure.code).toBe('42501');
    expect(failure.message).toContain(message);
  });

  it('approves a franchise_director grant with two distinct approvers', async () => {
    const director = await newStaff(HQ_TENANT_ID);

    await bootstrapGrant(DB, {
      tenantId: HQ_TENANT_ID,
      membershipId: director.membershipId,
      roleCode: 'franchise_director',
      requestedBy: runbookA.personId,
      approvedBy: runbookB.personId,
      secondApprovedBy: runbookC.personId,
    });

    const access = await loadCallerAccess(api.writer, director.personId);
    expect(access.grants.map((grant) => grant.role.code)).toEqual(['franchise_director']);
  });

  it('checks the object scope and the approver rules of an object-scoped grant in core.request_role_grant() and core.approve_role_grant()', async () => {
    // Function level only: the routes refuse object-scoped grants until task 22.
    const [first, second] = [await hqHolder(['registrar']), await hqHolder(['registrar'])];
    const examiner = await newStaff(HQ_TENANT_ID);
    const offering = randomUUID();
    const scopeObject = { type: 'course_offering', id: offering };

    // A wrong object type is refused by core.request_role_grant().
    const wrongType = await failureOf(
      withTransactionContext(api.writer, await contextOf(first!), (tx) =>
        requestRoleGrant(tx, {
          tenantId: HQ_TENANT_ID,
          membershipId: examiner.membershipId,
          roleCode: 'examiner',
          scopeObject: { type: 'section', id: offering },
        }),
      ),
    );
    expect(wrongType.message).toContain('core.role_object_scope');

    const grantId = await withTransactionContext(api.writer, await contextOf(first!), (tx) =>
      requestRoleGrant(tx, {
        tenantId: HQ_TENANT_ID,
        membershipId: examiner.membershipId,
        roleCode: 'examiner',
        scopeObject,
      }),
    );
    // The requester may not approve an examiner (it needs approval).
    const selfApproval = await failureOf(
      withTransactionContext(api.writer, await contextOf(first!), (tx) =>
        approveRoleGrant(tx, { tenantId: HQ_TENANT_ID, grantId }),
      ),
    );
    expect(selfApproval.message).toContain('core.grant_approver_is_requester');

    const change = await withTransactionContext(api.writer, await contextOf(second!), (tx) =>
      approveRoleGrant(tx, { tenantId: HQ_TENANT_ID, grantId }),
    );
    expect(change).toMatchObject({ personId: examiner.personId, levelAfter: 'phishing_resistant' });
  });

  it('refuses a second approver on an ordinary grant', async () => {
    const officer = await newStaff(HQ_TENANT_ID);

    const failure = await failureOf(
      bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId: officer.membershipId,
        roleCode: 'due_diligence_reviewer',
        requestedBy: runbookA.personId,
        approvedBy: runbookB.personId,
        secondApprovedBy: runbookC.personId,
      }),
    );

    expect(failure.message).toContain('core.grant_second_approver_unexpected');
  });

  it('refuses the in-app one-step approval of a franchise_director grant', async () => {
    const director = await newStaff(HQ_TENANT_ID);
    // A requested grant as the runbook writes it; the in-app approval sets
    // one approver only, so the guard refuses it.
    const grantId = await asOwnerRole(DB, 'fn_core_grants', async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO core.role_grants (tenant_id, membership_id, role_id, valid_from, requested_by)
         SELECT $1, $2, r.id, now(), $3 FROM core.roles r WHERE r.code = 'franchise_director'
         RETURNING id::text`,
        [HQ_TENANT_ID, director.membershipId, runbookA.personId],
      );
      return rows[0]!.id;
    });

    const failure = await failureOf(
      asOwnerRole(DB, 'fn_core_grants', (client) =>
        client.query(
          `UPDATE core.role_grants SET status = 'approved', approved_by = $3, approved_at = now()
            WHERE tenant_id = $1 AND id = $2`,
          [HQ_TENANT_ID, grantId, runbookB.personId],
        ),
      ),
    );

    expect(failure.message).toContain('core.grant_needs_second_approver');
  });
});
