import { randomUUID } from 'node:crypto';
import type { TenantStatus } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  MIGRATOR_ROLE,
  loadCallerAccess,
  withTransactionContext,
  type DatabaseClients,
  type TransactionContext,
} from '../../../platform/index.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  failureOf,
  fakeEmail,
  registerFakePerson,
  seedOperator,
  selfContext,
  staffContext,
  type FakePerson,
} from '../../../platform/db/testing/identity-fixtures.js';
import { signedAgreementFor } from '../../../platform/db/testing/agreement-fixtures.js';
import { hqContext } from '../../../platform/db/testing/tenancy-fixtures.js';
import { connect, createTestClients } from '../../../platform/db/testing/test-database.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import { transitionRule } from '../../tenancy/index.js';
import {
  EnrollmentRefusedError,
  assertEnrollmentAllowed,
  checkEnrollmentGate,
  type EnrollmentGateCaller,
  type EnrollmentGateRequest,
} from '../index.js';
import { lifecycleReadyFor } from '../../../platform/db/testing/onboarding-fixtures.js';

// The enrollment gate (Milestone 1 task 16; REG-01, REG-02, HEF-01, OPS-03,
// SRS §30, milestone Decisions 20; migration 20261222100000) against the
// migrated database with the fixture reference data: an unapproved
// country, an expired authorization and an unapproved program-country pair
// are each denied and logged; a row without five distinct approvers or a
// country with a legal-review area missing never passes; no franchise or
// HQ role passes a refusal; the database refuses incomplete matrix rows.
//
// Every country here is an ISO user-assigned code (XB to XZ) and every
// signatory a fake handle. Validity windows sit far from today (2020,
// 2099), so the answers do not depend on the date the tests run.

const DB = 'scratch_enrollment_gate';
/** The fixture program EX-CERT v1: level `ce`, awarded by Imperial Virtual University. */
const PROGRAM_VERSION = '019b2a01-0000-7000-8000-000000000402';
const AWARDING_BODY = 'Imperial Virtual University';
const AREAS = [
  'franchise_disclosure',
  'registration',
  'education_licensing',
  'consumer_protection',
  'tax',
  'privacy',
  'employment',
  'ai_delivery',
];
const ROLES = [
  'academic_board',
  'registrar',
  'legal_counsel',
  'security_officer',
  'franchise_director',
];
const AT = new Date('2026-12-22T09:00:00Z');

function signoffs(people: readonly string[] = ['a', 'b', 'c', 'd', 'e']): string {
  return JSON.stringify(
    people.map((person, index) => ({
      role: ROLES[index],
      signatory: `fixture_signatory_${person}`,
      signed_on: '2026-12-20',
    })),
  );
}

function review(areas: readonly string[] = AREAS): string {
  return JSON.stringify(
    areas.map((area) => ({
      area,
      outcome: 'cleared',
      evidence_ref: `fixture/evidence/${area}`,
      reviewed_on: '2026-12-20',
    })),
  );
}

interface PolicyRow {
  readonly country: string;
  readonly status: 'approved' | 'blocked';
  readonly versionNo?: number;
  readonly effectiveFrom?: string;
  readonly legalReview?: string;
  readonly signoffs?: string;
}

interface AuthorizationRow {
  readonly country: string;
  readonly mode: 'online' | 'support_centre' | 'hybrid';
  readonly validFrom?: string;
  readonly validTo?: string | null;
  readonly level?: string;
  readonly awardingBody?: string;
  readonly signoffs?: string;
  readonly locations?: readonly (readonly [string, string])[];
  readonly programVersionId?: string;
}

async function insertPolicy(client: pg.ClientBase, row: PolicyRow): Promise<void> {
  await client.query(
    `INSERT INTO compliance.country_policies (id, country_code, version_no, launch_status,
       residency_rule, effective_from, approved_by, approval_ref, legal_review, signoffs)
     VALUES ($1, $2, $3, $4, 'none', $5, 'test_fixture', 'fixture', $6::jsonb, $7::jsonb)`,
    [
      randomUUID(),
      row.country,
      row.versionNo ?? 1,
      row.status,
      row.effectiveFrom ?? '2020-01-01',
      row.legalReview ?? (row.status === 'approved' ? review() : '[]'),
      row.signoffs ?? (row.status === 'approved' ? signoffs() : '[]'),
    ],
  );
}

async function insertAuthorization(client: pg.ClientBase, row: AuthorizationRow): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO compliance.program_authorizations (id, program_version_id, country_code,
       delivery_mode, awarding_body, qualification_level, valid_from, valid_to, approved_by,
       approval_ref, signoffs)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'test_fixture', 'fixture', $9::jsonb)`,
    [
      id,
      row.programVersionId ?? PROGRAM_VERSION,
      row.country,
      row.mode,
      row.awardingBody ?? AWARDING_BODY,
      row.level ?? 'ce',
      row.validFrom ?? '2020-01-01T00:00:00Z',
      row.validTo ?? null,
      row.signoffs ?? signoffs(),
    ],
  );
  for (const [type, ref] of row.locations ?? [['online', '*']]) {
    await client.query(
      `INSERT INTO compliance.program_authorization_locations
         (program_authorization_id, location_type, location_ref) VALUES ($1, $2, $3)`,
      [id, type, ref],
    );
  }
  return id;
}

/** Runs `work` in one transaction as app_refdata_sync, the only writer of kind R rows. */
async function asRefdataSync<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect('app_refdata_sync', DB);
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

/**
 * Test-only: writes a row the constraints refuse, by dropping the
 * constraint as the table owner and adding it back NOT VALID in the same
 * transaction, to prove the gate checks the matrix again on its own
 * (Decisions 20: "never passes the gate").
 */
async function bypassingConstraint(
  table: 'country_policies' | 'program_authorizations',
  constraint: string,
  work: (client: pg.Client) => Promise<void>,
): Promise<void> {
  const owner = await connect(MIGRATOR_ROLE, DB);
  try {
    const { rows } = await owner.query<{ definition: string }>(
      `SELECT pg_catalog.pg_get_constraintdef(c.oid) AS definition
         FROM pg_catalog.pg_constraint c
        WHERE c.conname = $1 AND c.conrelid = $2::regclass`,
      [constraint, `compliance.${table}`],
    );
    const definition = rows[0]!.definition.replace(/ NOT VALID$/, '');
    await owner.query('BEGIN');
    await owner.query(`ALTER TABLE compliance.${table} DROP CONSTRAINT ${constraint}`);
    await work(owner);
    await owner.query(
      `ALTER TABLE compliance.${table} ADD CONSTRAINT ${constraint} ${definition} NOT VALID`,
    );
    await owner.query('COMMIT');
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  } finally {
    await owner.end();
  }
}

/** The test countries; every test franchise holds a right on each (task 20). */
const TEST_COUNTRIES = ['XB', 'XC', 'XD', 'XE', 'XG', 'XH', 'XJ', 'XK', 'XL', 'XM', 'XN', 'XP'];

describe('enrollment gate (task 16, REG-01, REG-02, HEF-01)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let hq: DatabaseClients;
  let worker: DatabaseClients;
  let sealer: DatabaseClients;
  let runbookA: FakePerson;
  let runbookB: FakePerson;
  let privacyOfficer: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
  /** Active franchises in the approved country XB and in the blocked country XE. */
  let franchiseXb: string;
  let franchiseXe: string;
  let tenantCounter = 0;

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

  /** A franchise moved to `status` through the real lifecycle functions (task 15). */
  async function newFranchise(status: TenantStatus, countryCode: string): Promise<string> {
    tenantCounter += 1;
    const tenantId = await createNetworkTenant(
      DB,
      'franchise',
      HQ_TENANT_ID,
      `Example Franchise ${tenantCounter}`,
      'approved',
      countryCode,
    );
    // A current signed agreement listing the program, with non-exclusive
    // rights on every test country (task 20's commercial step of the gate,
    // FMS-03: a franchise sells only where it holds a right).
    await signedAgreementFor(DB, tenantId, {
      programVersionIds: [PROGRAM_VERSION],
      franchiseType: 'hybrid',
      countries: TEST_COUNTRIES,
      exclusivity: 'non_exclusive',
    });
    // Every franchise precondition of contracting and activation (task 21).
    await lifecycleReadyFor(DB, tenantId);
    const paths: Readonly<Record<string, readonly TenantStatus[]>> = {
      approved: [],
      active: ['contracted', 'onboarding', 'active'],
      suspended: ['contracted', 'onboarding', 'active', 'suspended'],
    };
    let from: TenantStatus = 'approved';
    for (const step of paths[status]!) {
      const { rows } = await withTransactionContext(api.writer, await contextOf(directorC), (tx) =>
        tx.execute<{ id: string }>(
          sql`SELECT core.set_tenant_status(${tenantId}::uuid, ${step}, 'setup_step',
                                            'Example reason text')::text AS id`,
        ),
      );
      if (transitionRule(from, step)?.approval === 'two_person') {
        await withTransactionContext(api.writer, await contextOf(directorB), (tx) =>
          tx.execute(sql`SELECT core.approve_tenant_status_change(${rows[0]!.id}::uuid)`),
        );
      }
      from = step;
    }
    return tenantId;
  }

  /** A franchise staff member acting in the franchise's own scope. */
  function franchiseStaff(tenantId: string): EnrollmentGateCaller {
    const personId = randomUUID();
    return {
      context: staffContext(personId, [tenantId]),
      actor: { type: 'person', id: personId },
    };
  }

  function online(
    tenantId: string,
    country: string,
    change: Partial<EnrollmentGateRequest> = {},
  ): EnrollmentGateRequest {
    return {
      activity: 'enrol',
      tenantId,
      programVersionId: PROGRAM_VERSION,
      deliveryCountryCode: country,
      deliveryMode: 'online',
      location: { type: 'online', ref: '*' },
      ...change,
    };
  }

  async function denials(
    streamTenantId: string,
    targetTenantId: string,
  ): Promise<{ reason: string; actor: string | null; details: Record<string, unknown> }[]> {
    const { rows } = await sealer.writerPool.query<{
      reason: string;
      actor: string | null;
      details: Buffer;
    }>(
      `SELECT reason_code AS reason, actor_id::text AS actor, details
         FROM audit.events
        WHERE action = 'compliance.enrollment.denied' AND tenant_id = $1 AND target_id = $2
        ORDER BY recorded_at, id`,
      [streamTenantId, targetTenantId],
    );
    return rows.map((row) => ({
      reason: row.reason,
      actor: row.actor,
      details: JSON.parse(row.details.toString('utf8')) as Record<string, unknown>,
    }));
  }

  beforeAll(async () => {
    api = createTestClients('app_api', DB);
    hq = createTestClients('app_api_hq', DB);
    worker = createTestClients('app_worker', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    const seeded = await seedOperator(DB, api, keyStore);
    ({ runbookA, runbookB } = seeded);
    privacyOfficer = await hqHolder(['privacy_officer']);
    directorB = await hqHolder(['franchise_director']);
    directorC = await hqHolder(['franchise_director']);

    await asRefdataSync(async (client) => {
      for (const code of TEST_COUNTRIES) {
        await client.query(
          `INSERT INTO ref.countries (code, name, default_currency, default_timezone)
           VALUES ($1, $2, 'XTS', 'UTC') ON CONFLICT DO NOTHING`,
          [code, `Example Country ${code}`],
        );
      }
    });
    await asRefdataSync(async (client) => {
      // XB approved (a blocked first version, then the approved second);
      // XC has no policy; XE is blocked; XM is approved only from 2099.
      await insertPolicy(client, { country: 'XB', status: 'blocked' });
      await insertPolicy(client, { country: 'XB', status: 'approved', versionNo: 2 });
      for (const country of ['XD', 'XG', 'XH', 'XJ', 'XN']) {
        await insertPolicy(client, { country, status: 'approved' });
      }
      await insertPolicy(client, { country: 'XE', status: 'blocked' });
      await insertPolicy(client, { country: 'XM', status: 'blocked' });
      await insertPolicy(client, {
        country: 'XM',
        status: 'approved',
        versionNo: 2,
        effectiveFrom: '2099-01-01',
      });

      await insertAuthorization(client, { country: 'XB', mode: 'online' });
      await insertAuthorization(client, {
        country: 'XB',
        mode: 'support_centre',
        locations: [['territory', 'XB-NORTH']],
      });
      await insertAuthorization(client, {
        country: 'XD',
        mode: 'online',
        validFrom: '2020-01-01T00:00:00Z',
        validTo: '2021-01-01T00:00:00Z',
      });
      await insertAuthorization(client, {
        country: 'XD',
        mode: 'hybrid',
        validFrom: '2099-01-01T00:00:00Z',
        locations: [['country', '*']],
      });
      await insertAuthorization(client, { country: 'XG', mode: 'online', level: 'ug' });
      await insertAuthorization(client, {
        country: 'XH',
        mode: 'online',
        awardingBody: 'Example Partner College',
      });
      await insertAuthorization(client, { country: 'XM', mode: 'online' });
    });

    // Territories (franchise, kind R): XB with two regions, XN with one.
    await asRefdataSync(async (client) => {
      for (const [country, regions] of [
        ['XB', ['XB-NORTH', 'XB-SOUTH']],
        ['XN', ['XN-EAST']],
      ] as const) {
        const root = randomUUID();
        await client.query(
          `INSERT INTO franchise.territories (id, country_code, parent_id, area_code, level, name)
           VALUES ($1, $2, NULL, $2, 'country', $3)`,
          [root, country, `Example Land ${country}`],
        );
        await client.query(
          `INSERT INTO franchise.territory_closure (ancestor_id, descendant_id, depth)
           VALUES ($1, $1, 0)`,
          [root],
        );
        for (const area of regions) {
          const region = randomUUID();
          await client.query(
            `INSERT INTO franchise.territories (id, country_code, parent_id, area_code, level, name)
             VALUES ($1, $2, $3, $4, 'region', $5)`,
            [region, country, root, area, `Example Region ${area}`],
          );
          // The closure, as the reference-data sync writes it (task 20's
          // gate step walks it for territory rights).
          await client.query(
            `INSERT INTO franchise.territory_closure (ancestor_id, descendant_id, depth)
             VALUES ($1, $1, 0), ($2, $1, 1)`,
            [region, root],
          );
        }
      }
    });

    franchiseXb = await newFranchise('active', 'XB');
    franchiseXe = await newFranchise('active', 'XE');
    // XE went live while approved (lifecycleReadyFor() approves a country
    // that may not launch, as activation requires since the task 21
    // follow-up); its launch is withdrawn afterwards by a newer blocked
    // version, the state the blocked-country tests need.
    await asRefdataSync((client) =>
      insertPolicy(client, { country: 'XE', status: 'blocked', versionNo: 3 }),
    );
  });

  afterAll(async () => {
    await Promise.all([api.close(), hq.close(), worker.close(), sealer.close()]);
  });

  describe('teach-out funding (Milestone 1 task 21; HEF-12, Decisions 44)', () => {
    it("refuses a new enrolment after a funding shortfall, never recruiting or an existing student's next course", async () => {
      const tenantId = await newFranchise('active', 'XB');
      // A decided shortfall on the current plan, as the table owner (the
      // HQ check itself is tested in franchise-onboarding.int.spec.ts).
      const owner = await connect(MIGRATOR_ROLE, DB);
      try {
        await owner.query('BEGIN');
        await owner.query(
          'ALTER TABLE franchise.teach_out_funding_checks NO FORCE ROW LEVEL SECURITY',
        );
        await owner.query('ALTER TABLE franchise.teach_out_plans NO FORCE ROW LEVEL SECURITY');
        await owner.query(
          `INSERT INTO franchise.teach_out_funding_checks (tenant_id, plan_id, reason, instrument,
             currency, amount_minor, term_cost_minor, delivery_cost_6m_minor, evidence_file_id,
             enrolled_count, submitted_by, status, checked_by, checked_at, check_reason_code)
           SELECT $1, p.id, 'term_start', 'deposit', 'XTS', 1, 50000, 60000, $2, 0, $3,
                  'shortfall', $4, now() + interval '1 second', 'example_checked'
             FROM franchise.teach_out_plans p
            WHERE p.tenant_id = $1 AND p.status = 'approved'`,
          [tenantId, randomUUID(), randomUUID(), randomUUID()],
        );
        await owner.query('ALTER TABLE franchise.teach_out_plans FORCE ROW LEVEL SECURITY');
        await owner.query(
          'ALTER TABLE franchise.teach_out_funding_checks FORCE ROW LEVEL SECURITY',
        );
        await owner.query('COMMIT');
      } finally {
        await owner.end();
      }
      const caller = franchiseStaff(tenantId);
      expect(await checkEnrollmentGate(api.writer, caller, online(tenantId, 'XB'))).toEqual({
        allowed: false,
        reasonCode: 'franchise.teach_out_unfunded',
      });
      expect(
        await checkEnrollmentGate(
          api.writer,
          caller,
          online(tenantId, 'XB', { activity: 'recruit' }),
        ),
      ).toMatchObject({ allowed: true });
    });
  });

  describe('allowed', () => {
    it('allows an approved program-country pair and returns its authorization, with no denial logged', async () => {
      const caller = franchiseStaff(franchiseXb);

      const decision = await checkEnrollmentGate(api.writer, caller, online(franchiseXb, 'XB'));

      expect(decision).toEqual({ allowed: true, programAuthorizationId: expect.any(String) });
      expect(
        (await denials(franchiseXb, franchiseXb)).filter((row) => row.actor === caller.actor.id),
      ).toEqual([]);
    });

    it('allows recruiting as well as enrolling', async () => {
      const decision = await checkEnrollmentGate(
        api.writer,
        franchiseStaff(franchiseXb),
        online(franchiseXb, 'XB', { activity: 'recruit' }),
      );
      expect(decision.allowed).toBe(true);
    });

    it('allows delivery at a permitted territory and refuses another place (HEF-01 locations)', async () => {
      const caller = franchiseStaff(franchiseXb);
      const atPlace = (type: 'territory' | 'centre', ref: string) =>
        online(franchiseXb, 'XB', { deliveryMode: 'support_centre', location: { type, ref } });

      expect(
        (await checkEnrollmentGate(api.writer, caller, atPlace('territory', 'XB-NORTH'))).allowed,
      ).toBe(true);
      expect(
        await checkEnrollmentGate(api.writer, caller, atPlace('territory', 'XB-SOUTH')),
      ).toEqual({ allowed: false, reasonCode: 'compliance.location_not_authorized' });
    });

    it('refuses a territory or centre that is not in the delivery country (HEF-01)', async () => {
      const caller = franchiseStaff(franchiseXb);
      const atPlace = (type: 'territory' | 'centre', ref: string) =>
        online(franchiseXb, 'XB', { deliveryMode: 'support_centre', location: { type, ref } });

      for (const [type, ref] of [
        ['territory', 'XN-EAST'],
        ['territory', 'XB-WEST'],
        ['centre', randomUUID()],
        ['centre', 'XB-C1'],
      ] as const) {
        expect(await checkEnrollmentGate(api.writer, caller, atPlace(type, ref))).toEqual({
          allowed: false,
          reasonCode: 'compliance.location_country_mismatch',
        });
      }
    });

    it("allows a country-wide authorization at the franchise's own centre in that country, and nowhere else", async () => {
      await asRefdataSync((client) =>
        insertAuthorization(client, {
          country: 'XN',
          mode: 'hybrid',
          locations: [['country', '*']],
        }),
      );
      const franchise = await newFranchise('active', 'XN');
      const own = await createNetworkTenant(
        DB,
        'centre',
        franchise,
        'Example Centre N',
        'active',
        'XN',
      );
      const abroad = await createNetworkTenant(
        DB,
        'centre',
        franchise,
        'Example Centre B',
        'active',
        'XB',
      );
      const another = await createNetworkTenant(
        DB,
        'centre',
        franchiseXb,
        'Example Centre X',
        'active',
        'XN',
      );
      const atCentre = (centreId: string) =>
        online(franchise, 'XN', {
          deliveryMode: 'hybrid',
          location: { type: 'centre', ref: centreId },
        });
      const caller = franchiseStaff(franchise);

      expect((await checkEnrollmentGate(api.writer, caller, atCentre(own))).allowed).toBe(true);
      for (const centre of [abroad, another]) {
        expect(await checkEnrollmentGate(api.writer, caller, atCentre(centre))).toEqual({
          allowed: false,
          reasonCode: 'compliance.location_country_mismatch',
        });
      }
    });

    it('lets an applicant outside the franchise reach an approved pair (task 15: not limited to scope)', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('applicant'));
      const decision = await checkEnrollmentGate(
        api.writer,
        {
          context: selfContext(applicant.personId),
          actor: { type: 'person', id: applicant.personId },
        },
        online(franchiseXb, 'XB', { activity: 'recruit' }),
      );
      expect(decision.allowed).toBe(true);
    });

    it('answers the worker too, and logs its refusal on the tenant stream', async () => {
      const caller: EnrollmentGateCaller = {
        context: { tenantIds: [franchiseXb], personId: null, scopeAll: false },
        actor: { type: 'system', id: null },
      };

      expect(
        (await checkEnrollmentGate(worker.writer, caller, online(franchiseXb, 'XB'))).allowed,
      ).toBe(true);
      expect(await checkEnrollmentGate(worker.writer, caller, online(franchiseXb, 'XE'))).toEqual({
        allowed: false,
        reasonCode: 'compliance.country_not_approved',
      });
      expect((await denials(franchiseXb, franchiseXb)).filter((row) => row.actor === null)).toEqual(
        [expect.objectContaining({ reason: 'compliance.country_not_approved' })],
      );
    });

    it('checks only the delivery country for HQ, which has no country of its own', async () => {
      const hqStaff = franchiseStaff(HQ_TENANT_ID);
      expect(
        (await checkEnrollmentGate(api.writer, hqStaff, online(HQ_TENANT_ID, 'XB'))).allowed,
      ).toBe(true);
      expect(await checkEnrollmentGate(api.writer, hqStaff, online(HQ_TENANT_ID, 'XE'))).toEqual({
        allowed: false,
        reasonCode: 'compliance.country_not_approved',
      });
    });
  });

  describe('denied and logged', () => {
    it.each([
      [
        'an unapproved (blocked) delivery country (REG-01)',
        'XE',
        'compliance.country_not_approved',
      ],
      [
        'a delivery country with no policy at all (REG-01)',
        'XC',
        'compliance.country_not_approved',
      ],
      [
        'a country whose approval starts in the future (REG-01)',
        'XM',
        'compliance.country_not_approved',
      ],
      ['an expired authorization (HEF-01)', 'XD', 'compliance.authorization_expired'],
      [
        'an authorization at another level (REG-02)',
        'XG',
        'compliance.authorization_level_mismatch',
      ],
      [
        'an authorization for another awarding body (HEF-03)',
        'XH',
        'compliance.authorization_awarding_body_mismatch',
      ],
      [
        'an approved country without an authorization: an unapproved program-country pair (REG-02)',
        'XJ',
        'compliance.program_not_authorized',
      ],
    ])('denies %s and logs it with the reason code', async (_label, country, reason) => {
      const caller = franchiseStaff(franchiseXb);

      const decision = await checkEnrollmentGate(api.writer, caller, online(franchiseXb, country), {
        now: () => AT,
      });

      expect(decision).toEqual({ allowed: false, reasonCode: reason });
      const logged = (await denials(franchiseXb, franchiseXb)).filter(
        (row) => row.actor === caller.actor.id,
      );
      expect(logged).toEqual([
        {
          reason,
          actor: caller.actor.id,
          details: {
            activity: 'enrol',
            delivery_mode: 'online',
            location_type: 'online',
            program_version_id: PROGRAM_VERSION,
          },
        },
      ]);
    });

    it('denies a delivery mode the program is not authorized for in that country (REG-02)', async () => {
      const decision = await checkEnrollmentGate(
        api.writer,
        franchiseStaff(franchiseXb),
        online(franchiseXb, 'XB', {
          deliveryMode: 'hybrid',
          location: { type: 'country', ref: '*' },
        }),
      );
      expect(decision).toEqual({ allowed: false, reasonCode: 'compliance.program_not_authorized' });
    });

    it('denies an authorization that has not started yet', async () => {
      const decision = await checkEnrollmentGate(
        api.writer,
        franchiseStaff(franchiseXb),
        online(franchiseXb, 'XD', {
          deliveryMode: 'hybrid',
          location: { type: 'country', ref: '*' },
        }),
      );
      expect(decision).toEqual({
        allowed: false,
        reasonCode: 'compliance.authorization_not_yet_valid',
      });
    });

    it('denies a franchise in an unapproved country, even for an approved delivery country (REG-01)', async () => {
      const decision = await checkEnrollmentGate(
        api.writer,
        franchiseStaff(franchiseXe),
        online(franchiseXe, 'XB'),
      );
      expect(decision).toEqual({ allowed: false, reasonCode: 'compliance.country_not_approved' });
    });

    it.each<[TenantStatus, string]>([
      ['approved', 'core.tenant_not_live'],
      ['suspended', 'core.tenant_suspended'],
    ])(
      'denies a franchise that is %s, for recruiting and enrolling (task 15, FMS-08)',
      async (status, reason) => {
        const franchise = await newFranchise(status, 'XB');
        const caller = franchiseStaff(franchise);

        for (const activity of ['recruit', 'enrol'] as const) {
          expect(
            await checkEnrollmentGate(api.writer, caller, online(franchise, 'XB', { activity })),
          ).toEqual({ allowed: false, reasonCode: reason });
        }
        expect((await denials(franchise, franchise)).map((row) => row.reason)).toEqual([
          reason,
          reason,
        ]);
      },
    );

    it('denies an unknown program version and a retired one', async () => {
      const retired = randomUUID();
      await asRefdataSync((client) =>
        client.query(
          `INSERT INTO curriculum.program_versions (id, program_id, version_no, status,
             total_credits_x100, credit_type, duration_months, grade_scheme_version_id,
             academic_rules_version_id, effective_from, approved_by, approval_ref)
           SELECT $1, v.program_id, 99, 'retired', v.total_credits_x100, v.credit_type,
                  v.duration_months, v.grade_scheme_version_id, v.academic_rules_version_id,
                  v.effective_from, v.approved_by, v.approval_ref
             FROM curriculum.program_versions v WHERE v.id = $2`,
          [retired, PROGRAM_VERSION],
        ),
      );
      await asRefdataSync((client) =>
        insertAuthorization(client, { country: 'XB', mode: 'online', programVersionId: retired }),
      );
      const caller = franchiseStaff(franchiseXb);

      expect(
        await checkEnrollmentGate(
          api.writer,
          caller,
          online(franchiseXb, 'XB', { programVersionId: randomUUID() }),
        ),
      ).toEqual({ allowed: false, reasonCode: 'compliance.program_version_not_found' });
      expect(
        await checkEnrollmentGate(
          api.writer,
          caller,
          online(franchiseXb, 'XB', { programVersionId: retired }),
        ),
      ).toEqual({ allowed: false, reasonCode: 'compliance.program_version_retired' });
    });

    it("logs an applicant's denial on the HQ stream as the applicant's own event", async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('applicant'));
      const caller: EnrollmentGateCaller = {
        context: selfContext(applicant.personId),
        actor: { type: 'person', id: applicant.personId },
      };

      const decision = await checkEnrollmentGate(
        api.writer,
        caller,
        online(franchiseXb, 'XC', { activity: 'recruit' }),
      );

      expect(decision).toEqual({ allowed: false, reasonCode: 'compliance.country_not_approved' });
      expect(
        (await denials(HQ_TENANT_ID, franchiseXb)).filter(
          (row) => row.actor === applicant.personId,
        ),
      ).toEqual([expect.objectContaining({ reason: 'compliance.country_not_approved' })]);
    });

    it('denies an unknown tenant and a malformed request, logged on the HQ stream', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('applicant'));
      const caller: EnrollmentGateCaller = {
        context: selfContext(applicant.personId),
        actor: { type: 'person', id: applicant.personId },
      };
      const unknown = randomUUID();

      expect(await checkEnrollmentGate(api.writer, caller, online(unknown, 'XB'))).toEqual({
        allowed: false,
        reasonCode: 'core.tenant_not_found',
      });
      expect(
        await checkEnrollmentGate(
          api.writer,
          caller,
          online(franchiseXb, 'XB', { location: { type: 'centre', ref: 'XB-C1' } }),
        ),
      ).toEqual({ allowed: false, reasonCode: 'compliance.request_invalid' });
      expect((await denials(HQ_TENANT_ID, unknown)).map((row) => row.reason)).toEqual([
        'core.tenant_not_found',
      ]);
    });

    it('throws EnrollmentRefusedError from assertEnrollmentAllowed', async () => {
      await expect(
        assertEnrollmentAllowed(api.writer, franchiseStaff(franchiseXb), online(franchiseXb, 'XD')),
      ).rejects.toEqual(new EnrollmentRefusedError('compliance.authorization_expired', 'enrol'));
      await expect(
        assertEnrollmentAllowed(api.writer, franchiseStaff(franchiseXb), online(franchiseXb, 'XB')),
      ).resolves.toEqual({ programAuthorizationId: expect.any(String) });
    });
  });

  describe('the authorization matrix (SRS §30, Decisions 20)', () => {
    it.each([
      ['four signatories', signoffs(['a', 'b', 'c', 'd'])],
      ['one person signing all five roles', signoffs(['a', 'a', 'a', 'a', 'a'])],
      ['two roles by one person', signoffs(['a', 'b', 'c', 'd', 'a'])],
    ])('refuses a program authorization with %s in the database', async (_label, list) => {
      const failure = await failureOf(
        asRefdataSync((client) =>
          insertAuthorization(client, { country: 'XJ', mode: 'online', signoffs: list }),
        ),
      );
      expect(failure.code).toBe('23514');
      expect(failure.message).toContain('program_authorizations_signoffs_complete');
    });

    it.each([
      ['a legal-review area missing', { legalReview: review(AREAS.slice(1)) }, 'approved_complete'],
      [
        'an area not cleared',
        {
          legalReview: JSON.stringify(
            JSON.parse(review()).map((entry: Record<string, string>, index: number) =>
              index === 0 ? { ...entry, outcome: 'not_cleared' } : entry,
            ),
          ),
        },
        'approved_complete',
      ],
      ['four signatories', { signoffs: signoffs(['a', 'b', 'c', 'd']) }, 'approved_complete'],
    ])(
      'refuses an approved country policy with %s in the database (REG-01)',
      async (_label, change, constraint) => {
        const failure = await failureOf(
          asRefdataSync((client) =>
            insertPolicy(client, { country: 'XC', status: 'approved', ...change }),
          ),
        );
        expect(failure.code).toBe('23514');
        expect(failure.message).toContain(`country_policies_${constraint}`);
      },
    );

    // Blocked, so only the shape constraint can refuse the row.
    it.each([
      [
        'two roles by one person',
        { signoffs: signoffs(['a', 'b', 'c', 'd', 'a']) },
        'signoffs_shape',
      ],
      [
        'an unknown area',
        { legalReview: review(['franchise_disclosure', 'weather']) },
        'review_shape',
      ],
    ])(
      'refuses a country policy of any status with %s in the database',
      async (_label, change, constraint) => {
        const failure = await failureOf(
          asRefdataSync((client) =>
            insertPolicy(client, { country: 'XC', status: 'blocked', versionNo: 9, ...change }),
          ),
        );
        expect(failure.code).toBe('23514');
        expect(failure.message).toContain(`country_policies_${constraint}`);
      },
    );

    it('keeps a blocked country free to record a partial review and partial sign-offs', async () => {
      await asRefdataSync((client) =>
        insertPolicy(client, {
          country: 'XC',
          status: 'blocked',
          versionNo: 7,
          legalReview: review(['tax']),
          signoffs: signoffs(['a', 'b']),
        }),
      );
      const decision = await checkEnrollmentGate(
        api.writer,
        franchiseStaff(franchiseXb),
        online(franchiseXb, 'XC'),
      );
      expect(decision).toEqual({ allowed: false, reasonCode: 'compliance.country_not_approved' });
    });

    it('never passes an authorization without five distinct approvers, even if one got in', async () => {
      await asRefdataSync(async (client) => {
        await client.query(
          `INSERT INTO ref.countries (code, name, default_currency, default_timezone)
           VALUES ('XP', 'Example Country XP', 'XTS', 'UTC') ON CONFLICT DO NOTHING`,
        );
      });
      await asRefdataSync((client) => insertPolicy(client, { country: 'XP', status: 'approved' }));
      await bypassingConstraint(
        'program_authorizations',
        'program_authorizations_signoffs_complete',
        (owner) =>
          insertAuthorization(owner, {
            country: 'XP',
            mode: 'online',
            signoffs: signoffs(['a', 'a', 'a', 'a', 'a']),
          }).then(() => undefined),
      );

      const decision = await checkEnrollmentGate(
        api.writer,
        franchiseStaff(franchiseXb),
        online(franchiseXb, 'XP'),
      );
      expect(decision).toEqual({
        allowed: false,
        reasonCode: 'compliance.authorization_signoffs_incomplete',
      });
    });

    it.each([
      [
        'a legal-review area missing',
        { legalReview: review(AREAS.slice(0, 7)) },
        'compliance.country_review_incomplete',
        'XK',
      ],
      [
        'four signatories',
        { signoffs: signoffs(['a', 'b', 'c', 'd']) },
        'compliance.country_signoffs_incomplete',
        'XL',
      ],
    ])(
      'never passes an approved country with %s, even if one got in',
      async (_label, change, reason, country) => {
        await bypassingConstraint(
          'country_policies',
          'country_policies_approved_complete',
          (owner) => insertPolicy(owner, { country, status: 'approved', ...change }),
        );
        await asRefdataSync((client) => insertAuthorization(client, { country, mode: 'online' }));

        const decision = await checkEnrollmentGate(
          api.writer,
          franchiseStaff(franchiseXb),
          online(franchiseXb, country),
        );
        expect(decision).toEqual({ allowed: false, reasonCode: reason });
      },
    );
  });

  describe('no override (OPS-03)', () => {
    it('gives every caller the same refusal: franchise staff, a franchise director and HQ with all-tenant scope', async () => {
      const director = await contextOf(directorB);
      const callers: readonly [DatabaseClients, EnrollmentGateCaller][] = [
        [api, franchiseStaff(franchiseXb)],
        [api, { context: director, actor: { type: 'person', id: directorB.personId } }],
        [hq, { context: hqContext(), actor: { type: 'person', id: directorB.personId } }],
      ];
      for (const [clients, caller] of callers) {
        expect(
          await checkEnrollmentGate(clients.writer, caller, online(franchiseXb, 'XD')),
        ).toEqual({ allowed: false, reasonCode: 'compliance.authorization_expired' });
      }
    });

    it('lets no app role write the reference data the gate reads', async () => {
      for (const clients of [api, hq]) {
        const context = clients === hq ? hqContext() : staffContext(randomUUID(), [franchiseXb]);
        for (const statement of [
          sql`UPDATE compliance.program_authorizations SET valid_to = NULL WHERE country_code = 'XD'`,
          sql`UPDATE compliance.country_policies SET launch_status = 'approved' WHERE country_code = 'XE'`,
          sql`INSERT INTO compliance.program_authorization_locations
                (program_authorization_id, location_type, location_ref)
              SELECT a.id, 'centre', 'XB-C1' FROM compliance.program_authorizations a
               WHERE a.country_code = 'XB' AND a.delivery_mode = 'support_centre'`,
        ]) {
          const failure = await failureOf(
            withTransactionContext(clients.writer, context, (tx) => tx.execute(statement)),
          );
          expect(failure.code).toBe('42501');
        }
      }
    });

    it('takes no override argument: the gate function reads only the facts', async () => {
      const owner = await connect(MIGRATOR_ROLE, DB);
      try {
        const { rows } = await owner.query<{ args: string }>(
          `SELECT pg_catalog.pg_get_function_identity_arguments(
                    'compliance.enrollment_refusal'::regproc) AS args`,
        );
        expect(rows[0]!.args).toBe(
          'p_program_version_id uuid, p_program_level text, p_awarding_body text, ' +
            'p_tenant_country text, p_delivery_country text, p_delivery_mode text, ' +
            'p_location_type text, p_location_ref text',
        );
      } finally {
        await owner.end();
      }
    });
  });
});
