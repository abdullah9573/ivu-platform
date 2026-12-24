import { randomBytes, randomUUID } from 'node:crypto';
import type { FilePurpose, OnboardingTaskCode, SubmitFundingCheckRequest } from '@ivu/contracts';
import { NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  loadCallerAccess,
  withTransactionContext,
  type DatabaseClients,
  type IdempotencyRequest,
  type OperationalAlert,
  type TransactionContext,
} from './platform/index.js';
import { signedAgreementFor } from './platform/db/testing/agreement-fixtures.js';
import { checkCrossTenantIsolation } from './platform/db/testing/cross-tenant-kit.js';
import { lifecycleReadyFor } from './platform/db/testing/onboarding-fixtures.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createFakeStaffPerson,
  createNetworkTenant,
  failureOf,
  fakeEmail,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  staffContext,
  type FakePerson,
} from './platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from './platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from './platform/db/roles.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
import {
  addTenantDomain,
  approveLifecycleChange,
  approveTeachOutPlan,
  contractFranchise,
  createTeachOutPlan,
  decideFundingCheck,
  openDueTeachOutRechecks,
  readActivationReadiness,
  readOnboarding,
  recordOnboardingTask,
  recordStaffCheck,
  requestActivation,
  requestReinstatement,
  revokeTenantDomain,
  reviewSuspension,
  startOnboarding,
  submitFundingCheck,
  suspendFranchise,
  teachOutRefusal,
  verifyTenantDomain,
  type DomainVerifier,
  type OnboardingCaller,
} from './modules/franchise/index.js';
import {
  alertOnOverdueSuspensionReviews,
  tenantLifecycleDecision,
} from './modules/tenancy/index.js';

// Franchise onboarding and activation (Milestone 1 task 21 "Done when";
// FMS-05 to FMS-08, OPS-05, REG-01, REG-06, HEF-12; milestone Decisions 9,
// 12, 18, 30, 37 and 44; migrations 20261223100100 to 20261223100500),
// against the migrated database through the module's application functions:
//
// - activation is refused while any precondition is missing: the country,
//   the signed agreement, the checklist, a verified domain, an approved
//   teach-out plan and its funding (a shortfall, or evidence not checked by
//   HQ finance, owner decision 2026-12-23); the approver never prepared the
//   onboarding;
// - a term start or a rise in enrolment above 20% opens one re-check, and a
//   shortfall blocks new enrolment only;
// - no enrolment before go-live; a suspension stops recruiting and
//   enrolling only (the student record test is tasks 28 and 29, owner
//   decision on PR #47 (a));
// - a failed step leaves nothing behind; the tables keep the tenant wall.

const DB = 'scratch_franchise_onboarding';
/** An approved test country (all eight REG-01 areas cleared, five signatories) and a blocked one. */
const APPROVED_COUNTRY = 'XB';
const BLOCKED_COUNTRY = 'XE';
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

describe('franchise onboarding and activation (M1-21)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let operator: FakePerson;
  let runbookA: FakePerson;
  let runbookB: FakePerson;
  let privacyOfficer: FakePerson;
  let directorA: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
  /** HQ finance, who check funding evidence (owner decision 2026-12-23). */
  let financeA: FakePerson;
  let tenantCounter = 0;
  /** What the fake DNS answers, by record name. */
  const txt = new Map<string, string[][]>();
  const verifier: DomainVerifier = {
    txtRecords: (name) => Promise.resolve(txt.get(name) ?? []),
  };

  async function hqHolder(roleCode: string): Promise<FakePerson> {
    const person = await registerFakePerson(api, keyStore, fakeEmail('hq-holder'));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now())`,
        [HQ_TENANT_ID, membershipId, person.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId: HQ_TENANT_ID,
      membershipId,
      roleCode,
      requestedBy: runbookA.personId,
      approvedBy: runbookB.personId,
      ...(roleCode === 'franchise_director' ? { secondApprovedBy: privacyOfficer.personId } : {}),
    });
    return person;
  }

  async function callerOf(person: FakePerson): Promise<OnboardingCaller> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return { personId: person.personId, tenantIds: access.tenantIds };
  }

  async function contextOf(person: FakePerson): Promise<TransactionContext> {
    const caller = await callerOf(person);
    return staffContext(person.personId, caller.tenantIds);
  }

  function idem(route: string, body: unknown = {}): IdempotencyRequest {
    return {
      key: `test-${randomUUID()}`,
      route,
      requestHash: idempotencyRequestHash({ method: route.split(' ')[0]!, route, body }),
    };
  }

  async function write(person: FakePerson, tenantId: string, route: string, body: unknown = {}) {
    return { caller: await callerOf(person), tenantId, idempotency: idem(route, body) };
  }

  /** Test-only: rows written as the table owner, FORCE lifted for this transaction. */
  async function asTableOwner(
    tables: readonly string[],
    work: (client: pg.Client) => Promise<void>,
  ): Promise<void> {
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      for (const table of tables) {
        await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
      }
      await work(client);
      for (const table of tables) {
        await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      await client.end();
    }
  }

  /** A checked (`available`) upload of the purpose in the tenant (task 6 steps as the table owner). */
  async function checkedFile(
    tenantId: string,
    purpose: FilePurpose,
    uploader: FakePerson = directorA,
  ): Promise<string> {
    const id = randomUUID();
    await asTableOwner(['core.files'], async (client) => {
      await client.query(
        `INSERT INTO core.files (tenant_id, id, purpose, module, sha256, size_bytes, content_type,
           classification, retention_category, uploaded_by, upload_expires_at)
         VALUES ($1, $2, $3, 'franchise', $4, 100, 'application/pdf', 'confidential',
                 'franchise_onboarding', $5, now() + interval '10 minutes')`,
        [tenantId, id, purpose, randomBytes(32), uploader.personId],
      );
      await client.query(
        `UPDATE core.files SET status = 'uploaded', uploaded_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      await client.query(
        `UPDATE core.files SET status = 'available', scan_status = 'clean',
                s3_version_id = 'example-version-1', scanned_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
    });
    return id;
  }

  /**
   * An `approved` franchise in the country with an approved application,
   * its four passed due-diligence checks (task 19, as the table owner) and
   * a current signed agreement (task 20 fixture).
   */
  async function approvedFranchise(countryCode = APPROVED_COUNTRY): Promise<string> {
    tenantCounter += 1;
    const tenantId = await createNetworkTenant(
      DB,
      'franchise',
      HQ_TENANT_ID,
      `Example Franchise ${tenantCounter}`,
      'approved',
      countryCode,
    );
    const applicationId = randomUUID();
    await asTableOwner(
      ['franchise.applications', 'franchise.due_diligence_checks'],
      async (client) => {
        await client.query(
          `INSERT INTO franchise.applications (tenant_id, id, applicant_person_id,
           proposed_parent_tenant_id, proposed_type, franchise_model, legal_entity_name,
           registration_number, country_code, city, dek_id, status, submitted_at, decided_by,
           decided_at, decision_reason_code, created_tenant_id)
         VALUES ($1, $2, $3, $1, 'franchise', 'hybrid', 'Example Learning Partners Ltd', 'EX-1',
                 $4, 'Example City', $5, 'approved', now(), $6, now(), 'example_approval', $7)`,
          [
            HQ_TENANT_ID,
            applicationId,
            randomUUID(),
            countryCode,
            randomUUID(),
            randomUUID(),
            tenantId,
          ],
        );
        for (const checkType of ['risk', 'finance', 'legal', 'academic']) {
          await client.query(
            `INSERT INTO franchise.due_diligence_checks (tenant_id, application_id, check_type,
             status, opened_by, reviewer_person_id, outcome_reason_code, decided_at)
           VALUES ($1, $2, $3, 'passed', $4, $5, 'example_passed', now())`,
            [HQ_TENANT_ID, applicationId, checkType, randomUUID(), randomUUID()],
          );
        }
      },
    );
    return tenantId;
  }

  async function onboardingFranchise(countryCode = APPROVED_COUNTRY): Promise<string> {
    const tenantId = await approvedFranchise(countryCode);
    await signedAgreementFor(DB, tenantId, { programVersionIds: [] });
    const route = 'POST /v1/franchises/:tenantId/contract';
    const body = { reasonCode: 'agreement_signed' };
    await contractFranchise(api.writer, await write(directorA, tenantId, route, body), body);
    await startOnboarding(
      api.writer,
      await write(directorA, tenantId, 'POST /v1/franchises/:tenantId/start-onboarding', body),
      body,
    );
    return tenantId;
  }

  async function task(
    tenantId: string,
    code: OnboardingTaskCode,
    by: FakePerson = directorA,
    status: 'done' | 'not_applicable' | 'reopened' = 'done',
  ) {
    const evidenceRequired = ![
      'authorized_domains',
      'staff_identities',
      'staff_training',
      'payment_configuration',
    ].includes(code);
    const body = {
      status,
      ...(evidenceRequired && status !== 'reopened'
        ? { evidenceFileId: await checkedFile(tenantId, 'franchise.onboarding_evidence', by) }
        : {}),
      ...(status === 'done' ? {} : { reasonCode: 'hq_collects' }),
    };
    return recordOnboardingTask(
      api.writer,
      await write(by, tenantId, 'POST /v1/tenants/:tenantId/onboarding/tasks/:code', body),
      code,
      body,
    );
  }

  /** A staff member of the franchise with a current passed training check. */
  async function trainedStaff(tenantId: string): Promise<string> {
    const staff = await createFakeStaffPerson(api, await contextOf(operator), keyStore, tenantId);
    const body = {
      membershipId: staff.membershipId,
      kind: 'training' as const,
      outcome: 'passed' as const,
      checkedOn: '2026-12-01',
      evidenceFileId: await checkedFile(tenantId, 'franchise.staff_check', operator),
    };
    // The HQ staff administrator records it (core.membership.manage, OPS-05).
    await recordStaffCheck(
      api.writer,
      await write(operator, tenantId, 'POST /v1/tenants/:tenantId/staff-checks', body),
      body,
    );
    return staff.membershipId;
  }

  async function verifiedDomain(tenantId: string): Promise<void> {
    const domain = `f${randomBytes(5).toString('hex')}.example.com`;
    const added = await addTenantDomain(
      api.writer,
      await write(directorA, tenantId, 'POST /v1/tenants/:tenantId/onboarding/domains', { domain }),
      { domain },
    );
    const entry = added.onboarding.domains.find((item) => item.domain === domain)!;
    txt.set(entry.txtRecordName, [[entry.txtRecordValue]]);
    await verifyTenantDomain(
      api.writer,
      verifier,
      await write(
        directorA,
        tenantId,
        'POST /v1/tenants/:tenantId/onboarding/domains/:domainId/verify',
      ),
      entry.id,
    );
  }

  /** Every checklist item done (payment not applicable: HQ collects, Q-8). */
  async function checklist(tenantId: string, except: readonly OnboardingTaskCode[] = []) {
    await verifiedDomain(tenantId);
    await trainedStaff(tenantId);
    for (const code of [
      'authorized_domains',
      'staff_identities',
      'staff_training',
      'compliance_checklist',
      'refund_rules',
      'complaints_appeals',
      'hef_01_degree_authority',
      'hef_02_academic_credits',
      'hef_03_transnational_publication',
      'hef_04_academic_governance',
      'hef_15_regulatory_reporting',
    ] as const) {
      if (!except.includes(code)) await task(tenantId, code);
    }
    await task(tenantId, 'payment_configuration', directorA, 'not_applicable');
  }

  async function plan(tenantId: string, approver: FakePerson = directorB): Promise<string> {
    const body = { planFileId: await checkedFile(tenantId, 'franchise.teach_out_plan') };
    const created = await createTeachOutPlan(
      api.writer,
      await write(
        directorA,
        tenantId,
        'POST /v1/tenants/:tenantId/onboarding/teach-out-plans',
        body,
      ),
      body,
    );
    const draft = created.onboarding.teachOutPlans.find((item) => item.status === 'draft')!;
    await approveTeachOutPlan(
      api.writer,
      await write(
        approver,
        tenantId,
        'POST /v1/tenants/:tenantId/onboarding/teach-out-plans/:planId/approve',
      ),
      draft.id,
      { rowVersion: draft.rowVersion },
    );
    return draft.id;
  }

  async function submitFunding(
    tenantId: string,
    planId: string,
    amountMinor: string,
    extra: Partial<SubmitFundingCheckRequest> = {},
  ) {
    const body: SubmitFundingCheckRequest = {
      reason: 'activation',
      instrument: 'bank_guarantee',
      currency: 'PKR',
      amountMinor,
      termCostMinor: '4000000',
      deliveryCostSixMonthsMinor: '5000000',
      evidenceFileId: await checkedFile(tenantId, 'franchise.teach_out_funding'),
      enrolledCount: 100,
      ...extra,
    };
    const submitted = await submitFundingCheck(
      api.writer,
      await write(
        directorA,
        tenantId,
        'POST /v1/tenants/:tenantId/onboarding/teach-out-plans/:planId/funding-checks',
        body,
      ),
      planId,
      body,
    );
    return submitted.onboarding.teachOutPlans
      .flatMap((item) => item.fundingChecks)
      .find((check) => check.status === 'submitted')!;
  }

  async function decide(
    tenantId: string,
    planId: string,
    check: { id: string; rowVersion: number },
    by: FakePerson,
    verdict: 'confirmed' | 'evidence_rejected' = 'confirmed',
  ) {
    const body = { verdict, reasonCode: 'bank_letter_checked', rowVersion: check.rowVersion };
    return decideFundingCheck(
      api.writer,
      await write(
        by,
        tenantId,
        'POST /v1/tenants/:tenantId/onboarding/teach-out-plans/:planId/funding-checks/:checkId/decide',
        body,
      ),
      planId,
      check.id,
      body,
    );
  }

  async function funded(tenantId: string, planId: string): Promise<void> {
    const check = await submitFunding(tenantId, planId, '5000000');
    await decide(tenantId, planId, check, financeA);
  }

  async function activate(tenantId: string, by: FakePerson = directorA) {
    const body = { reasonCode: 'go_live_approved' };
    return requestActivation(
      api.writer,
      await write(by, tenantId, 'POST /v1/franchises/:tenantId/activate', body),
      body,
    );
  }

  async function approveActivation(tenantId: string, changeId: string, by: FakePerson) {
    return approveLifecycleChange(
      api.writer,
      await write(by, tenantId, 'POST /v1/franchises/:tenantId/activate/:changeId/approve'),
      changeId,
      'activate',
    );
  }

  async function statusOf(tenantId: string): Promise<string> {
    const { rows } = await withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
      tx.execute<{ status: string }>(
        sql`SELECT status FROM core.tenants WHERE id = ${tenantId}::uuid`,
      ),
    );
    return rows[0]!.status;
  }

  /** A franchise taken live through every real onboarding step. */
  async function liveFranchise(): Promise<{ tenantId: string; planId: string }> {
    const tenantId = await onboardingFranchise();
    await checklist(tenantId);
    const planId = await plan(tenantId);
    await funded(tenantId, planId);
    const requested = await activate(tenantId);
    await approveActivation(tenantId, requested.change.id, directorC);
    return { tenantId, planId };
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    const seeded = await seedOperator(DB, api, keyStore);
    ({ runbookA, runbookB } = seeded);
    operator = seeded.operator;
    privacyOfficer = await hqHolder('privacy_officer');
    directorA = await hqHolder('franchise_director');
    directorB = await hqHolder('franchise_director');
    directorC = await hqHolder('franchise_director');
    financeA = await hqHolder('hq_finance_approver');
    // The test countries and their launch policies (REG-01), as the
    // reference-data sync writes them.
    const sync = await connect('app_refdata_sync', DB);
    try {
      await sync.query('BEGIN');
      for (const code of [APPROVED_COUNTRY, BLOCKED_COUNTRY]) {
        await sync.query(
          `INSERT INTO ref.countries (code, name, default_currency, default_timezone)
           VALUES ($1, $2, 'XTS', 'UTC') ON CONFLICT DO NOTHING`,
          [code, `Example Country ${code}`],
        );
      }
      const signoffs = JSON.stringify(
        ROLES.map((role, index) => ({
          role,
          signatory: `fixture_signatory_${index}`,
          signed_on: '2026-12-20',
        })),
      );
      const review = JSON.stringify(
        AREAS.map((area) => ({
          area,
          outcome: 'cleared',
          evidence_ref: `fixture/evidence/${area}`,
          reviewed_on: '2026-12-20',
        })),
      );
      await sync.query(
        `INSERT INTO compliance.country_policies (id, country_code, version_no, launch_status,
           residency_rule, effective_from, approved_by, approval_ref, legal_review, signoffs)
         VALUES ($1, $2, 1, 'approved', 'none', '2020-01-01', 'test_fixture', 'fixture',
                 $3::jsonb, $4::jsonb),
                ($5, $6, 1, 'blocked', 'none', '2020-01-01', 'test_fixture', 'fixture',
                 '[]'::jsonb, '[]'::jsonb)`,
        [randomUUID(), APPROVED_COUNTRY, review, signoffs, randomUUID(), BLOCKED_COUNTRY],
      );
      await sync.query('COMMIT');
    } finally {
      await sync.end();
    }
  });

  afterAll(async () => {
    await api.close();
    await worker.close();
  });

  describe('activation preconditions (FMS-05 to FMS-07, REG-01, HEF-12)', () => {
    it('refuses contracting without a current signed agreement (FMS-06)', async () => {
      const tenantId = await approvedFranchise();
      const body = { reasonCode: 'agreement_signed' };
      await expect(
        contractFranchise(
          api.writer,
          await write(directorA, tenantId, 'POST /v1/franchises/:tenantId/contract', body),
          body,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.activation_agreement_unsigned' } });
      expect(await statusOf(tenantId)).toBe('approved');
    });

    it('refuses activation in a country whose launch is not approved (REG-01)', async () => {
      const tenantId = await onboardingFranchise(BLOCKED_COUNTRY);
      await expect(activate(tenantId)).rejects.toMatchObject({
        response: { code: 'compliance.country_not_approved' },
      });
    });

    it('lists and refuses every missing precondition, then activates with two people', async () => {
      const tenantId = await onboardingFranchise();
      const readiness = await readActivationReadiness(
        api.writer,
        await callerOf(directorA),
        tenantId,
      );
      expect(readiness).toMatchObject({
        tenantStatus: 'onboarding',
        contractBlockers: [],
        activationBlockers: [
          'franchise.activation_checklist_incomplete',
          'franchise.activation_domain_unverified',
          'franchise.activation_teach_out_unapproved',
        ],
      });
      await expect(activate(tenantId)).rejects.toMatchObject({
        response: { code: 'franchise.activation_checklist_incomplete' },
      });

      // The checklist, with one item recorded by director C (a preparer).
      await checklist(tenantId, ['refund_rules']);
      await task(tenantId, 'refund_rules', directorC);
      await expect(activate(tenantId)).rejects.toMatchObject({
        response: { code: 'franchise.activation_teach_out_unapproved' },
      });

      // The plan: its preparer never approves it (HEF-12, go-live gate (a)).
      const body = { planFileId: await checkedFile(tenantId, 'franchise.teach_out_plan') };
      const created = await createTeachOutPlan(
        api.writer,
        await write(
          directorA,
          tenantId,
          'POST /v1/tenants/:tenantId/onboarding/teach-out-plans',
          body,
        ),
        body,
      );
      const draft = created.onboarding.teachOutPlans[0]!;
      expect(draft).toMatchObject({
        status: 'draft',
        successorTenantId: HQ_TENANT_ID,
        versionNo: 1,
      });
      await expect(
        approveTeachOutPlan(
          api.writer,
          await write(
            directorA,
            tenantId,
            'POST /v1/tenants/:tenantId/onboarding/teach-out-plans/:planId/approve',
          ),
          draft.id,
          { rowVersion: draft.rowVersion },
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.approver_is_preparer' } });
      await approveTeachOutPlan(
        api.writer,
        await write(
          directorB,
          tenantId,
          'POST /v1/tenants/:tenantId/onboarding/teach-out-plans/:planId/approve',
        ),
        draft.id,
        { rowVersion: draft.rowVersion },
      );
      await expect(activate(tenantId)).rejects.toMatchObject({
        response: { code: 'franchise.activation_teach_out_unfunded' },
      });

      // Funding below max(term cost, six months of delivery cost) is a shortfall.
      const low = await submitFunding(tenantId, draft.id, '4999999');
      expect(low.requiredMinor).toBe('5000000');
      // HQ finance checks it, never a franchise director: neither the
      // submitter nor another director (Decisions 37, owner decision
      // 2026-12-23); the database refuses them past the route's guard.
      for (const director of [directorA, directorB]) {
        await expect(decide(tenantId, draft.id, low, director)).rejects.toMatchObject({
          response: { code: 'franchise.permission_denied' },
        });
      }
      const shortfall = await decide(tenantId, draft.id, low, financeA);
      expect(shortfall.onboarding.funded).toBe(false);
      expect(
        shortfall.onboarding.teachOutPlans[0]!.fundingChecks.find((check) => check.id === low.id),
      ).toMatchObject({ status: 'shortfall', checkedBy: financeA.personId });
      await expect(activate(tenantId)).rejects.toMatchObject({
        response: { code: 'franchise.activation_teach_out_unfunded' },
      });
      // Rejected evidence funds nothing either.
      const rejected = await submitFunding(tenantId, draft.id, '9000000');
      expect(
        (await decide(tenantId, draft.id, rejected, financeA, 'evidence_rejected')).onboarding
          .funded,
      ).toBe(false);

      const enough = await submitFunding(tenantId, draft.id, '5000000');
      // Read as the finance checker: only the requester rule is left; A,
      // who prepared, may request.
      expect((await decide(tenantId, draft.id, enough, financeA)).onboarding).toMatchObject({
        funded: true,
        activationBlockers: ['franchise.activation_requester_is_checker'],
      });
      expect(
        (await readOnboarding(api.writer, await callerOf(directorA), tenantId)).activationBlockers,
      ).toEqual([]);

      // B approved the plan: B never requests (the requester rule covers
      // plan approvers and funding checkers).
      await expect(activate(tenantId, directorB)).rejects.toMatchObject({
        response: { code: 'franchise.activation_requester_is_checker' },
      });

      // Requested by A; C recorded a checklist item and is refused (four
      // eyes); A is the requester; B approves.
      const requested = await activate(tenantId);
      expect(requested.change).toMatchObject({ state: 'pending', toStatus: 'active' });
      await expect(
        approveActivation(tenantId, requested.change.id, directorC),
      ).rejects.toMatchObject({
        response: { code: 'franchise.activation_approver_is_preparer' },
      });
      await expect(
        approveActivation(tenantId, requested.change.id, directorA),
      ).rejects.toMatchObject({
        response: { code: 'tenancy.tenant_change_same_person' },
      });
      expect(await statusOf(tenantId)).toBe('onboarding');
      const approved = await approveActivation(tenantId, requested.change.id, directorB);
      expect(approved.change.state).toBe('applied');
      expect(await statusOf(tenantId)).toBe('active');

      // The status history, audit and FranchiseActivated outbox event are
      // written by task 15's functions in the same transaction (tested there).
    });

    it('refuses activation again at approval when a precondition was lost meanwhile', async () => {
      const tenantId = await onboardingFranchise();
      await checklist(tenantId);
      const planId = await plan(tenantId);
      await funded(tenantId, planId);
      const requested = await activate(tenantId);
      // HQ reopens an item after the request: the second person cannot apply it.
      await task(tenantId, 'complaints_appeals', directorA, 'reopened');
      await expect(
        approveActivation(tenantId, requested.change.id, directorC),
      ).rejects.toMatchObject({
        response: { code: 'franchise.activation_checklist_incomplete' },
      });
      expect(await statusOf(tenantId)).toBe('onboarding');
    });

    it('refuses activation once the only passed training check has expired', async () => {
      const tenantId = await onboardingFranchise();
      await checklist(tenantId);
      const planId = await plan(tenantId);
      await funded(tenantId, planId);
      const { rows } = await withTransactionContext(api.writer, await contextOf(operator), (tx) =>
        tx.execute<{ membership_id: string }>(
          sql`SELECT membership_id::text FROM franchise.staff_checks
               WHERE tenant_id = ${tenantId}::uuid LIMIT 1`,
        ),
      );
      const body = {
        membershipId: rows[0]!.membership_id,
        kind: 'training' as const,
        outcome: 'passed' as const,
        checkedOn: '2025-01-01',
        expiresOn: '2025-06-01',
        evidenceFileId: await checkedFile(tenantId, 'franchise.staff_check', operator),
      };
      await recordStaffCheck(
        api.writer,
        await write(operator, tenantId, 'POST /v1/tenants/:tenantId/staff-checks', body),
        body,
      );
      await expect(activate(tenantId)).rejects.toMatchObject({
        response: { code: 'franchise.activation_checklist_incomplete' },
      });
    });

    it('refuses an approver who recorded a staff check or revoked a domain (four eyes)', async () => {
      for (const prepare of ['staff_check', 'domain'] as const) {
        const tenantId = await onboardingFranchise();
        await checklist(tenantId);
        const planId = await plan(tenantId);
        await funded(tenantId, planId);
        if (prepare === 'staff_check') {
          await asTableOwner(['franchise.staff_checks'], async (client) => {
            await client.query(
              `INSERT INTO franchise.staff_checks (tenant_id, membership_id, kind, outcome,
                 checked_on, recorded_by)
               VALUES ($1, $2, 'background_check', 'passed', '2026-12-01', $3)`,
              [tenantId, randomUUID(), directorC.personId],
            );
          });
        } else {
          const domain = `f${randomBytes(5).toString('hex')}.example.com`;
          const added = await addTenantDomain(
            api.writer,
            await write(directorA, tenantId, 'POST /v1/tenants/:tenantId/onboarding/domains', {
              domain,
            }),
            { domain },
          );
          const pending = added.onboarding.domains.find((item) => item.domain === domain)!;
          await revokeTenantDomain(
            api.writer,
            await write(
              directorC,
              tenantId,
              'POST /v1/tenants/:tenantId/onboarding/domains/:domainId/revoke',
            ),
            pending.id,
          );
        }
        const requested = await activate(tenantId);
        await expect(
          approveActivation(tenantId, requested.change.id, directorC),
        ).rejects.toMatchObject({
          response: { code: 'franchise.activation_approver_is_preparer' },
        });
      }
    });

    it('refuses to decide a funding check of a plan that a newer version closed', async () => {
      const tenantId = await onboardingFranchise();
      const first = await plan(tenantId);
      const pending = await submitFunding(tenantId, first, '5000000');
      await plan(tenantId);
      await expect(decide(tenantId, first, pending, financeA)).rejects.toMatchObject({
        response: { code: 'franchise.teach_out_plan_closed' },
      });
    });

    it('refuses an activation request written past the API by an app role (the database wall)', async () => {
      const tenantId = await onboardingFranchise();
      const failure = await failureOf(
        withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
          tx.execute(
            sql`SELECT core.set_tenant_status(${tenantId}::uuid, 'active', 'go_live_approved', NULL)`,
          ),
        ),
      );
      expect(failure.message).toContain('franchise.activation_checklist_incomplete');
    });
  });

  describe('checklist steps (FMS-07, OPS-05)', () => {
    it('refuses staff training without a current passed training check of every staff member, leaving nothing behind', async () => {
      const tenantId = await onboardingFranchise();
      await trainedStaff(tenantId);
      await createFakeStaffPerson(api, await contextOf(operator), keyStore, tenantId);
      await expect(task(tenantId, 'staff_training')).rejects.toMatchObject({
        response: { code: 'franchise.onboarding_training_missing' },
      });
      const view = await readOnboarding(api.writer, await callerOf(directorA), tenantId);
      expect(view.tasks.find((item) => item.code === 'staff_training')?.status).toBe('open');
    });

    it('marks a domain verified only when its TXT record carries the token; a revoked name is free again', async () => {
      const tenantId = await onboardingFranchise();
      const domain = `f${randomBytes(5).toString('hex')}.example.com`;
      const added = await addTenantDomain(
        api.writer,
        await write(directorA, tenantId, 'POST /v1/tenants/:tenantId/onboarding/domains', {
          domain,
        }),
        { domain },
      );
      const entry = added.onboarding.domains[0]!;
      expect(entry).toMatchObject({
        status: 'pending',
        txtRecordName: `_ivu-verification.${domain}`,
      });
      txt.set(entry.txtRecordName, [['ivu-verification=someone-else']]);
      await expect(
        verifyTenantDomain(
          api.writer,
          verifier,
          await write(
            directorA,
            tenantId,
            'POST /v1/tenants/:tenantId/onboarding/domains/:domainId/verify',
          ),
          entry.id,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.domain_not_proven' } });
      await expect(task(tenantId, 'authorized_domains')).rejects.toMatchObject({
        response: { code: 'franchise.onboarding_domain_unverified' },
      });

      // Another franchise cannot take the same name while it is held.
      const other = await onboardingFranchise();
      await expect(
        addTenantDomain(
          api.writer,
          await write(directorA, other, 'POST /v1/tenants/:tenantId/onboarding/domains', {
            domain,
          }),
          { domain },
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.domain_taken' } });
      await revokeTenantDomain(
        api.writer,
        await write(
          directorA,
          tenantId,
          'POST /v1/tenants/:tenantId/onboarding/domains/:domainId/revoke',
        ),
        entry.id,
      );
      const taken = await addTenantDomain(
        api.writer,
        await write(directorA, other, 'POST /v1/tenants/:tenantId/onboarding/domains', { domain }),
        { domain },
      );
      expect(taken.onboarding.domains[0]!.status).toBe('pending');
    });

    it('lets only a staff administrator record a staff check, never of their own membership (OPS-05)', async () => {
      const tenantId = await onboardingFranchise();
      const staff = await createFakeStaffPerson(api, await contextOf(operator), keyStore, tenantId);
      const body = {
        membershipId: staff.membershipId,
        kind: 'background_check' as const,
        outcome: 'passed' as const,
        checkedOn: '2026-12-01',
      };
      // A franchise director runs onboarding but does not administer staff.
      await expect(
        recordStaffCheck(
          api.writer,
          await write(directorA, tenantId, 'POST /v1/tenants/:tenantId/staff-checks', body),
          body,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.permission_denied' } });
      // The staff member cannot record their own check.
      const ownBody = { ...body };
      const own = await failureOf(
        recordStaffCheck(
          api.writer,
          {
            caller: { personId: staff.personId, tenantIds: [tenantId] },
            tenantId,
            idempotency: idem('POST /v1/tenants/:tenantId/staff-checks', ownBody),
          },
          ownBody,
        ),
      );
      expect(own.message).toMatch(/Unprocessable|Forbidden/);
      const recorded = await recordStaffCheck(
        api.writer,
        await write(operator, tenantId, 'POST /v1/tenants/:tenantId/staff-checks', body),
        body,
      );
      expect(recorded.list.items[0]).toMatchObject({ kind: 'background_check', current: true });
    });

    it('refuses evidence another person uploaded', async () => {
      const tenantId = await onboardingFranchise();
      const body = {
        status: 'done' as const,
        evidenceFileId: await checkedFile(tenantId, 'franchise.onboarding_evidence', directorB),
      };
      await expect(
        recordOnboardingTask(
          api.writer,
          await write(
            directorA,
            tenantId,
            'POST /v1/tenants/:tenantId/onboarding/tasks/:code',
            body,
          ),
          'refund_rules',
          body,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.evidence_not_checked' } });
    });

    it('replays a checklist entry under the same key and records it once', async () => {
      const tenantId = await onboardingFranchise();
      const body = { status: 'not_applicable' as const, reasonCode: 'hq_collects' };
      const request = await write(
        directorA,
        tenantId,
        'POST /v1/tenants/:tenantId/onboarding/tasks/:code',
        body,
      );
      const first = await recordOnboardingTask(api.writer, request, 'payment_configuration', body);
      const again = await recordOnboardingTask(api.writer, request, 'payment_configuration', body);
      expect(again.outcome.result.resourceId).toBe(first.outcome.result.resourceId);
      const { rows } = await withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
        tx.execute<{ count: number }>(
          sql`SELECT count(*)::int AS count FROM franchise.onboarding_tasks WHERE tenant_id = ${tenantId}::uuid`,
        ),
      );
      expect(rows[0]!.count).toBe(1);
    });

    it('keeps checklist entries and staff checks append-only', async () => {
      const tenantId = await onboardingFranchise();
      await task(tenantId, 'payment_configuration', directorA, 'not_applicable');
      const failure = await failureOf(
        withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
          tx.execute(
            sql`DELETE FROM franchise.onboarding_tasks WHERE tenant_id = ${tenantId}::uuid`,
          ),
        ),
      );
      expect(failure.code).toBe('42501');
    });
  });

  describe('the database rules of plans and funding (HEF-12, Decisions 18, 37)', () => {
    it('refuses a plan whose successor is not HQ', async () => {
      const tenantId = await onboardingFranchise();
      const failure = await failureOf(
        withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
          tx.execute(
            sql`INSERT INTO franchise.teach_out_plans (tenant_id, version_no, successor_tenant_id,
                                                       plan_file_id, prepared_by)
                VALUES (${tenantId}::uuid, 1, ${tenantId}::uuid, ${randomUUID()}::uuid,
                        ${directorA.personId}::uuid)`,
          ),
        ),
      );
      expect(failure.message).toContain('franchise.teach_out_plan_start');
    });

    it('refuses an outcome that does not follow from the amounts', async () => {
      const tenantId = await onboardingFranchise();
      const planId = await plan(tenantId);
      const check = await submitFunding(tenantId, planId, '100');
      const failure = await failureOf(
        withTransactionContext(api.writer, await contextOf(financeA), (tx) =>
          tx.execute(
            sql`UPDATE franchise.teach_out_funding_checks
                   SET status = 'sufficient', checked_by = ${financeA.personId}::uuid,
                       checked_at = now(), check_reason_code = 'forced'
                 WHERE tenant_id = ${tenantId}::uuid AND id = ${check.id}::uuid`,
          ),
        ),
      );
      expect(failure.message).toContain('franchise.funding_outcome_invalid');
    });
  });

  describe('go-live and suspension (FMS-07, FMS-08)', () => {
    it("asks only for the route's own transition: reinstating a franchise in onboarding is refused", async () => {
      const tenantId = await onboardingFranchise();
      const body = { reasonCode: 'example_reason' };
      await expect(
        requestReinstatement(
          api.writer,
          await write(directorA, tenantId, 'POST /v1/franchises/:tenantId/reinstate', body),
          body,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.lifecycle_status_invalid' } });
    });

    it('needs a funding check of a new plan version before enrolment opens again', async () => {
      const { tenantId } = await liveFranchise();
      await plan(tenantId);
      const view = await readOnboarding(api.writer, await callerOf(directorA), tenantId);
      expect(view.funded).toBe(false);
      expect(
        await withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
          teachOutRefusal(tx, tenantId),
        ),
      ).toBe('franchise.teach_out_unfunded');
    });

    it('allows no enrolment before go-live', async () => {
      const tenantId = await onboardingFranchise();
      const decision = await withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
        tenantLifecycleDecision(tx, tenantId, 'enrol'),
      );
      expect(decision).toEqual({ allowed: false, reasonCode: 'core.tenant_not_live' });
    });

    it('stops recruiting and enrolling on suspension while the franchise keeps its records, and alerts on an overdue review', async () => {
      const { tenantId } = await liveFranchise();
      const body = { reasonCode: 'quality_concern' };
      const suspended = await suspendFranchise(
        api.writer,
        await write(directorA, tenantId, 'POST /v1/franchises/:tenantId/suspend', body),
        body,
      );
      expect(await statusOf(tenantId)).toBe('suspended');
      const decision = await withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
        tenantLifecycleDecision(tx, tenantId, 'enrol'),
      );
      expect(decision.reasonCode).toBe('core.tenant_suspended');
      // Nothing of the franchise's onboarding record disappears (FMS-08).
      const view = await readOnboarding(api.writer, await callerOf(directorA), tenantId);
      expect(view.funded).toBe(true);
      expect(view.tasks.every((item) => item.status !== 'open')).toBe(true);

      // Not reviewed within 3 days: an alert names the change (PR #47 (e)).
      await asOwnerRole(DB, 'fn_core_tenancy', (client) =>
        client.query(
          `UPDATE core.tenant_status_changes SET applied_at = now() - interval '4 days'
            WHERE tenant_id = $1 AND id = $2`,
          [tenantId, suspended.change.id],
        ),
      );
      const alerts: OperationalAlert[] = [];
      await alertOnOverdueSuspensionReviews(worker.writerPool, (alert) => alerts.push(alert));
      expect(alerts).toContainEqual(
        expect.objectContaining({
          code: 'suspension-review-overdue',
          subject: suspended.change.id,
        }),
      );
      const reviewBody = { outcome: 'upheld' as const, reasonCode: 'concern_confirmed' };
      await reviewSuspension(
        api.writer,
        await write(
          directorB,
          tenantId,
          'POST /v1/franchises/:tenantId/suspend/:changeId/review',
          reviewBody,
        ),
        suspended.change.id,
        reviewBody,
      );
      const after: OperationalAlert[] = [];
      await alertOnOverdueSuspensionReviews(worker.writerPool, (alert) => after.push(alert));
      expect(after.map((alert) => alert.subject)).not.toContain(suspended.change.id);
    });
  });

  describe('funding re-checks (Decisions 44)', () => {
    async function termStartingOn(day: string): Promise<string> {
      const id = randomUUID();
      const calendar = randomUUID();
      await asTableOwner([], async (client) => {
        await client.query(
          `INSERT INTO sis.academic_calendars (id, code, name, created_by, updated_by)
           VALUES ($1, $2, 'Example calendar', $3, $3)`,
          [calendar, `CAL-${randomBytes(3).toString('hex').toUpperCase()}`, randomUUID()],
        );
        await client.query(
          `INSERT INTO sis.academic_sessions (id, calendar_id, session_type, code, name, starts_on,
             ends_on, timezone, created_by, updated_by)
           VALUES ($1, $2, 'term', 'T1', 'Example term', $3::date, $3::date + 90, 'UTC', $4, $4)`,
          [id, calendar, day, randomUUID()],
        );
      });
      return id;
    }

    it('opens one re-check per started term and one per enrolment rise above 20%, and a shortfall blocks new enrolment only', async () => {
      const { tenantId, planId } = await liveFranchise();
      expect(
        await withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
          teachOutRefusal(tx, tenantId),
        ),
      ).toBeNull();

      // A term that starts after the funding check, seen from a later clock.
      const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      const term = await termStartingOn(tomorrow);
      const later = () => new Date(Date.now() + 2 * 86_400_000);
      const alerts: OperationalAlert[] = [];
      const run = (enrolled: number | null) =>
        openDueTeachOutRechecks(worker.writerPool, {
          alert: (alert) => alerts.push(alert),
          now: later,
          enrolledCount: (id) => Promise.resolve(id === tenantId ? enrolled : null),
        });
      await run(120);
      const opened = async () => {
        const { rows } = await withTransactionContext(
          api.writer,
          await contextOf(directorA),
          (tx) =>
            tx.execute<{ trigger: string; trigger_ref: string }>(
              sql`SELECT trigger, trigger_ref::text FROM franchise.teach_out_rechecks
                   WHERE tenant_id = ${tenantId}::uuid ORDER BY opened_at, id`,
            ),
        );
        return rows;
      };
      expect(await opened()).toEqual([{ trigger: 'term_start', trigger_ref: term }]);
      expect(alerts.filter((alert) => alert.subject === tenantId)).toHaveLength(1);
      // The job reruns safely: one re-check per trigger.
      await run(120);
      expect(await opened()).toHaveLength(1);
      // 121 is more than 20% above the 100 of the last check.
      await run(121);
      await run(121);
      expect((await opened()).map((row) => row.trigger)).toEqual(['term_start', 'enrolment_rise']);

      // The re-check finds a shortfall: new enrolment stops, recruiting and
      // the franchise's status do not change (FMS-08, REG-06).
      const recheck = (await readOnboarding(api.writer, await callerOf(directorA), tenantId))
        .openRechecks[0]!;
      const low = await submitFunding(tenantId, planId, '100', {
        reason: 'term_start',
        recheckId: recheck.id,
      });
      await decide(tenantId, planId, low, financeA);
      const refusal = await withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
        teachOutRefusal(tx, tenantId),
      );
      expect(refusal).toBe('franchise.teach_out_unfunded');
      const recruit = await withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
        tenantLifecycleDecision(tx, tenantId, 'recruit'),
      );
      expect(recruit.allowed).toBe(true);
      expect(await statusOf(tenantId)).toBe('active');

      // Topped up: enrolment opens again.
      await funded(tenantId, planId);
      expect(
        await withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
          teachOutRefusal(tx, tenantId),
        ),
      ).toBeNull();
    });
  });

  describe('owner answers on PR #92 and the commit security review', () => {
    async function refusalOf(tenantId: string) {
      return withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
        teachOutRefusal(tx, tenantId),
      );
    }

    it('blocks new enrolments once a funding re-check is more than 14 days unanswered, never recruiting', async () => {
      const { tenantId } = await liveFranchise();
      // The sufficient check was submitted long ago; a re-check opened since.
      await asTableOwner(['franchise.teach_out_funding_checks'], async (client) => {
        await client.query(
          `UPDATE franchise.teach_out_funding_checks
              SET submitted_at = now() - interval '30 days', checked_at = now() - interval '29 days'
            WHERE tenant_id = $1`,
          [tenantId],
        );
      });
      const recheck = async (days: number) =>
        asTableOwner(['franchise.teach_out_rechecks'], async (client) => {
          await client.query(
            `INSERT INTO franchise.teach_out_rechecks (tenant_id, trigger, trigger_ref,
               enrolled_count, opened_at)
             VALUES ($1, 'term_start', $2, 100, now() - make_interval(days => $3))`,
            [tenantId, randomUUID(), days],
          );
        });
      await recheck(13);
      expect(await refusalOf(tenantId)).toBeNull();
      await recheck(15);
      expect(await refusalOf(tenantId)).toBe('franchise.teach_out_recheck_overdue');
      const recruit = await withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
        tenantLifecycleDecision(tx, tenantId, 'recruit'),
      );
      expect(recruit.allowed).toBe(true);
      // A new decided check answers it: enrolment opens again.
      const plans = (await readOnboarding(api.writer, await callerOf(directorA), tenantId))
        .teachOutPlans;
      await funded(tenantId, plans.find((item) => item.status === 'approved')!.id);
      expect(await refusalOf(tenantId)).toBeNull();
    });

    it('reinstates only with a current agreement and an approved, funded plan', async () => {
      const { tenantId } = await liveFranchise();
      const body = { reasonCode: 'quality_concern' };
      await suspendFranchise(
        api.writer,
        await write(directorA, tenantId, 'POST /v1/franchises/:tenantId/suspend', body),
        body,
      );
      // A new plan version without its own funding check.
      const planId = await plan(tenantId);
      const reinstate = async (by: FakePerson = directorA) =>
        requestReinstatement(
          api.writer,
          await write(by, tenantId, 'POST /v1/franchises/:tenantId/reinstate', body),
          body,
        );
      await expect(reinstate()).rejects.toMatchObject({
        response: { code: 'franchise.activation_teach_out_unfunded' },
      });
      await funded(tenantId, planId);
      // Separation of duties over the current plan (commit security
      // review): B approved the plan, so B never requests; A prepared it
      // and submitted the funding, so A never approves.
      await expect(reinstate(directorB)).rejects.toMatchObject({
        response: { code: 'franchise.activation_requester_is_checker' },
      });
      const requested = await reinstate(directorC);
      await expect(
        approveLifecycleChange(
          api.writer,
          await write(
            directorA,
            tenantId,
            'POST /v1/franchises/:tenantId/reinstate/:changeId/approve',
          ),
          requested.change.id,
          'reinstate',
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.activation_approver_is_preparer' } });
      // The database wall refuses the same approval past the API.
      const failure = await failureOf(
        withTransactionContext(api.writer, await contextOf(directorA), (tx) =>
          tx.execute(sql`SELECT core.approve_tenant_status_change(${requested.change.id}::uuid)`),
        ),
      );
      expect(failure.message).toContain('franchise.activation_approver_is_preparer');
      const approved = await approveLifecycleChange(
        api.writer,
        await write(
          directorB,
          tenantId,
          'POST /v1/franchises/:tenantId/reinstate/:changeId/approve',
        ),
        requested.change.id,
        'reinstate',
      );
      expect(approved.change.state).toBe('applied');
      expect(await statusOf(tenantId)).toBe('active');
    });

    it('refuses activation while one of two staff members has no current training, then allows it', async () => {
      const tenantId = await onboardingFranchise();
      await checklist(tenantId);
      const planId = await plan(tenantId);
      await funded(tenantId, planId);
      const untrained = await createFakeStaffPerson(
        api,
        await contextOf(operator),
        keyStore,
        tenantId,
      );
      await expect(activate(tenantId)).rejects.toMatchObject({
        response: { code: 'franchise.activation_checklist_incomplete' },
      });
      const body = {
        membershipId: untrained.membershipId,
        kind: 'training' as const,
        outcome: 'passed' as const,
        checkedOn: '2026-12-01',
        evidenceFileId: await checkedFile(tenantId, 'franchise.staff_check', operator),
      };
      await recordStaffCheck(
        api.writer,
        await write(operator, tenantId, 'POST /v1/tenants/:tenantId/staff-checks', body),
        body,
      );
      const requested = await activate(tenantId);
      await approveActivation(tenantId, requested.change.id, directorC);
      expect(await statusOf(tenantId)).toBe('active');
    });

    it("refuses a staff check of any of the caller's own memberships, in the API and the database", async () => {
      const tenantId = await onboardingFranchise();
      // The HQ staff administrator also holds a membership in the franchise.
      const own = randomUUID();
      await asOwnerRole(DB, 'fn_core_memberships', (client) =>
        client.query(
          `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
           VALUES ($1, $2, $3, 'contractor', 'seed', now())`,
          [tenantId, own, operator.personId],
        ),
      );
      const body = {
        membershipId: own,
        kind: 'background_check' as const,
        outcome: 'passed' as const,
        checkedOn: '2026-12-01',
      };
      await expect(
        recordStaffCheck(
          api.writer,
          await write(operator, tenantId, 'POST /v1/tenants/:tenantId/staff-checks', body),
          body,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.staff_check_own_membership' } });
      const failure = await failureOf(
        withTransactionContext(api.writer, await contextOf(operator), (tx) =>
          tx.execute(
            sql`INSERT INTO franchise.staff_checks (tenant_id, membership_id, kind, outcome,
                                                    checked_on, recorded_by)
                VALUES (${tenantId}::uuid, ${own}::uuid, 'background_check', 'passed',
                        '2026-12-01', ${operator.personId}::uuid)`,
          ),
        ),
      );
      expect(failure.message).toContain('franchise.staff_check_own_membership');
    });

    it('keeps one funding submission per plan waiting for its check', async () => {
      const tenantId = await onboardingFranchise();
      const planId = await plan(tenantId);
      await submitFunding(tenantId, planId, '5000000');
      await expect(submitFunding(tenantId, planId, '6000000')).rejects.toMatchObject({
        response: { code: 'franchise.funding_check_pending' },
      });
    });
  });

  describe('country launch gate of reinstatement (REG-01; push security review of PR #92)', () => {
    const COUNTRY = 'XF';
    let version = 0;

    /** A new policy version for the test country, as the reference-data sync writes it. */
    async function policy(status: 'approved' | 'blocked'): Promise<void> {
      version += 1;
      const sync = await connect('app_refdata_sync', DB);
      try {
        await sync.query(
          `INSERT INTO ref.countries (code, name, default_currency, default_timezone)
           VALUES ($1, 'Example Country XF', 'XTS', 'UTC') ON CONFLICT DO NOTHING`,
          [COUNTRY],
        );
        await sync.query(
          `INSERT INTO compliance.country_policies (id, country_code, version_no, launch_status,
             residency_rule, effective_from, approved_by, approval_ref, legal_review, signoffs)
           VALUES ($1, $2, $3, $4, 'none', '2020-01-01', 'test_fixture', 'fixture',
                   $5::jsonb, $6::jsonb)`,
          [
            randomUUID(),
            COUNTRY,
            version,
            status,
            status === 'approved'
              ? JSON.stringify(
                  AREAS.map((area) => ({
                    area,
                    outcome: 'cleared',
                    evidence_ref: `fixture/evidence/${area}`,
                    reviewed_on: '2026-12-20',
                  })),
                )
              : '[]',
            status === 'approved'
              ? JSON.stringify(
                  ROLES.map((role, index) => ({
                    role,
                    signatory: `fixture_signatory_${index}`,
                    signed_on: '2026-12-20',
                  })),
                )
              : '[]',
          ],
        );
      } finally {
        await sync.end();
      }
    }

    it('refuses reinstatement while the country may not launch, at request and at approval, and allows it once approved', async () => {
      await policy('approved');
      const tenantId = await onboardingFranchise(COUNTRY);
      await checklist(tenantId);
      const planId = await plan(tenantId);
      await funded(tenantId, planId);
      const activation = await activate(tenantId);
      await approveActivation(tenantId, activation.change.id, directorC);
      const body = { reasonCode: 'quality_concern' };
      await suspendFranchise(
        api.writer,
        await write(directorA, tenantId, 'POST /v1/franchises/:tenantId/suspend', body),
        body,
      );
      const reinstate = async () =>
        requestReinstatement(
          api.writer,
          await write(directorC, tenantId, 'POST /v1/franchises/:tenantId/reinstate', body),
          body,
        );
      const approve = async (changeId: string) =>
        approveLifecycleChange(
          api.writer,
          await write(
            directorB,
            tenantId,
            'POST /v1/franchises/:tenantId/reinstate/:changeId/approve',
          ),
          changeId,
          'reinstate',
        );

      // The launch is withdrawn: the service and the database refuse.
      await policy('blocked');
      await expect(reinstate()).rejects.toMatchObject({
        response: { code: 'compliance.country_not_approved' },
      });
      const wall = await failureOf(
        withTransactionContext(api.writer, await contextOf(directorC), (tx) =>
          tx.execute(
            sql`SELECT core.set_tenant_status(${tenantId}::uuid, 'active', 'example_reason', NULL)`,
          ),
        ),
      );
      expect(wall.message).toContain('compliance.country_not_approved');

      // Approved again: the request goes through; withdrawn before the
      // approval, the second person cannot apply it, in the service or past it.
      await policy('approved');
      const requested = await reinstate();
      await policy('blocked');
      await expect(approve(requested.change.id)).rejects.toMatchObject({
        response: { code: 'compliance.country_not_approved' },
      });
      const approvalWall = await failureOf(
        withTransactionContext(api.writer, await contextOf(directorB), (tx) =>
          tx.execute(sql`SELECT core.approve_tenant_status_change(${requested.change.id}::uuid)`),
        ),
      );
      expect(approvalWall.message).toContain('compliance.country_not_approved');
      expect(await statusOf(tenantId)).toBe('suspended');

      await policy('approved');
      const approved = await approve(requested.change.id);
      expect(approved.change.state).toBe('applied');
      expect(await statusOf(tenantId)).toBe('active');
    });
  });

  describe('tenant walls (TEN-01)', () => {
    it('keeps the tenant wall on every onboarding table', async () => {
      const own = await approvedFranchise();
      const other = await approvedFranchise();
      for (const tenantId of [own, other]) {
        await lifecycleReadyFor(DB, tenantId);
        await asTableOwner(['franchise.staff_checks'], async (client) => {
          await client.query(
            `INSERT INTO franchise.staff_checks (tenant_id, membership_id, kind, outcome,
               checked_on, recorded_by)
             VALUES ($1, $2, 'background_check', 'passed', '2026-12-01', $3)`,
            [tenantId, randomUUID(), randomUUID()],
          );
        });
        await worker.writerPool.query(
          `SELECT franchise.open_teach_out_recheck($1::uuid, 'term_start', $2::uuid, 0)`,
          [tenantId, randomUUID()],
        );
      }
      const probes = {
        'franchise.onboarding_tasks': { updateColumn: 'status', readers: ['app_api'] },
        'franchise.tenant_domains': { updateColumn: 'status', readers: ['app_api'] },
        // Readable only with core.membership.manage or the onboarding code,
        // which a probe without a person never holds.
        'franchise.staff_checks': { updateColumn: 'outcome', readers: [] },
        'franchise.teach_out_plans': { updateColumn: 'status', readers: ['app_api'] },
        'franchise.teach_out_funding_checks': { updateColumn: 'status', readers: ['app_api'] },
        'franchise.teach_out_rechecks': { updateColumn: 'trigger', readers: ['app_api'] },
      } as const;
      for (const [table, probe] of Object.entries(probes)) {
        const violations = await checkCrossTenantIsolation({
          database: DB,
          table,
          tenantColumn: 'tenant_id',
          own,
          other,
          // HQ in scope, as for HQ staff: the HQ-only funding rows are visible.
          scope: [HQ_TENANT_ID, own],
          updateColumn: probe.updateColumn,
          readers: probe.readers,
        });
        expect({ table, violations }).toEqual({ table, violations: [] });
      }
    });

    it("shows franchise staff their own checklist, never another franchise's, and never the funding amounts", async () => {
      const tenantId = await onboardingFranchise();
      const other = await onboardingFranchise();
      await task(tenantId, 'payment_configuration', directorA, 'not_applicable');
      const planId = await plan(tenantId);
      await submitFunding(tenantId, planId, '5000000');
      const own = await createFakeStaffPerson(api, await contextOf(operator), keyStore, tenantId);
      const stranger = await createFakeStaffPerson(api, await contextOf(operator), keyStore, other);
      const count = async (person: FakePerson, table: string) => {
        const access = await loadCallerAccess(api.writer, person.personId);
        const { rows } = await withTransactionContext(
          api.writer,
          staffContext(person.personId, access.tenantIds),
          (tx) =>
            tx.execute<{ count: number }>(
              sql.raw(
                `SELECT count(*)::int AS count FROM ${table} WHERE tenant_id = '${tenantId}'`,
              ),
            ),
        );
        return rows[0]!.count;
      };
      expect(await count(own, 'franchise.onboarding_tasks')).toBe(1);
      expect(await count(stranger, 'franchise.onboarding_tasks')).toBe(0);
      expect(await count(stranger, 'franchise.teach_out_plans')).toBe(0);
      expect(await count(own, 'franchise.teach_out_funding_checks')).toBe(0);
      expect(await count(directorA, 'franchise.teach_out_funding_checks')).toBe(1);
      // Franchise staff never write the checklist (HQ only).
      const access = await loadCallerAccess(api.writer, own.personId);
      const failure = await failureOf(
        withTransactionContext(api.writer, staffContext(own.personId, access.tenantIds), (tx) =>
          tx.execute(
            sql`INSERT INTO franchise.onboarding_tasks (tenant_id, code, status, reason_code, recorded_by)
                VALUES (${tenantId}::uuid, 'payment_configuration', 'not_applicable', 'hq_collects',
                        ${own.personId}::uuid)`,
          ),
        ),
      );
      expect(failure.code).toBe('42501');
    });

    it('shows HQ finance the funding review of a franchise below HQ, never to franchise staff (owner decision 2026-12-23)', async () => {
      const tenantId = await onboardingFranchise();
      const other = await onboardingFranchise();
      const planId = await plan(tenantId);
      const submitted = await submitFunding(tenantId, planId, '5000000');
      // The funding-review route's service, on the read pool as the route
      // runs it: HQ finance sees the submitted amounts to check them.
      const view = await readOnboarding(api.reader, await callerOf(financeA), tenantId);
      expect(
        view.teachOutPlans.flatMap((item) => item.fundingChecks).map((check) => check.id),
      ).toEqual([submitted.id]);
      expect(view.teachOutPlans[0]!.fundingChecks[0]).toMatchObject({
        amountMinor: '5000000',
        status: 'submitted',
      });
      // Staff of another franchise, and of the franchise itself, hold no HQ
      // scope: 404 (TEN-01, rule "Tenant in the path").
      for (const tenant of [other, tenantId]) {
        const staff = await createFakeStaffPerson(api, await contextOf(operator), keyStore, tenant);
        await expect(
          readOnboarding(api.reader, await callerOf(staff), tenantId),
        ).rejects.toBeInstanceOf(NotFoundException);
      }
    });
  });
});
