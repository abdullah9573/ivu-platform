import { randomBytes, randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import type { FilePurpose, SubmitFundingCheckRequest, TenantStatus } from '@ivu/contracts';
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
} from './platform/index.js';
import { signedAgreementFor } from './platform/db/testing/agreement-fixtures.js';
import { checkCrossTenantIsolation } from './platform/db/testing/cross-tenant-kit.js';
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
} from './platform/db/testing/identity-fixtures.js';
import { lifecycleReadyFor } from './platform/db/testing/onboarding-fixtures.js';
import { connect, createTestClients } from './platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from './platform/db/roles.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
import {
  addDays,
  agreementRefusal,
  approveLifecycleChange,
  createRemediationItem,
  decideFundingCheck,
  decideRemediationItem,
  decideRenewal,
  escalateOverdueRemediation,
  openRenewalCase,
  publishRenewalNotices,
  readFranchiseRenewal,
  readOnboarding,
  readOwnRenewal,
  readRenewalNotice,
  renewalMilestoneDue,
  requestExpiry,
  runRenewalReminders,
  submitFundingCheck,
  submitOwnRemediationEvidence,
  submitRemediationEvidence,
  type OnboardingCaller,
} from './modules/franchise/index.js';
import { tenantLifecycleDecision, transitionRule } from './modules/tenancy/index.js';

// Franchise renewal reminders and remediation (Milestone 1 task 50 "Done
// when", go-live gate (e); SRS FMS-10, FMS-08, REG-06, HEF-12; milestone
// Decisions 37 and 44; migrations 20261228900000 to 20261228900400),
// against the migrated database through the module's application and job
// functions:
//
// - a reminder is sent once per notice date even when the job reruns;
// - an overdue remediation item escalates to HQ, once;
// - a renewal without a fresh funding check is refused; a renewal creates
//   the next draft version, and after go-live only a renewal decision lets
//   a version that extends the term be signed;
// - an expired agreement moves the franchise to `expired` (two people, only
//   once lapsed) and stops new recruitment and enrolment;
// - the tables keep the tenant wall.

const DB = 'scratch_franchise_renewal';

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** A clock on a civil date (noon UTC). */
function on(date: string): () => Date {
  return () => new Date(`${date}T12:00:00Z`);
}

describe('franchise renewal reminders and remediation (M1-50)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let runbookA: FakePerson;
  let runbookB: FakePerson;
  let privacyOfficer: FakePerson;
  let directorA: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
  let financeA: FakePerson;
  let tenantCounter = 0;

  async function membership(
    tenantId: string,
    kind: 'staff' | 'owner',
    person?: FakePerson,
  ): Promise<{ person: FakePerson; membershipId: string }> {
    const who = person ?? (await registerFakePerson(api, keyStore, fakeEmail(`renewal-${kind}`)));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, $4, 'seed', now() - interval '1 minute')`,
        [tenantId, membershipId, who.personId, kind],
      ),
    );
    return { person: who, membershipId };
  }

  async function hqHolder(roleCode: string): Promise<FakePerson> {
    const { person, membershipId } = await membership(HQ_TENANT_ID, 'staff');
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
  async function asTableOwner<T>(
    tables: readonly string[],
    work: (client: pg.Client) => Promise<T>,
  ): Promise<T> {
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      for (const table of tables) {
        await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
      }
      const result = await work(client);
      for (const table of tables) {
        await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      }
      await client.query('COMMIT');
      return result;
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
    uploader: FakePerson,
  ): Promise<string> {
    const id = randomUUID();
    await asTableOwner(['core.files'], async (client) => {
      await client.query(
        `INSERT INTO core.files (tenant_id, id, purpose, module, sha256, size_bytes, content_type,
           classification, retention_category, uploaded_by, upload_expires_at)
         VALUES ($1, $2, $3, 'franchise', $4, 100, 'application/pdf', 'confidential',
                 'franchise_renewal', $5, now() + interval '10 minutes')`,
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
   * A franchise taken live through the real lifecycle functions (every task
   * 21 precondition as fixtures), with an owner membership and a current
   * signed agreement version (task 20 fixture: 30 days' renewal notice, a
   * non-exclusive right on the test country) expiring on `expiresOn`.
   */
  async function liveFranchise(
    expiresOn: string,
    parentId: string = HQ_TENANT_ID,
  ): Promise<{ tenantId: string; versionId: string; owner: FakePerson }> {
    tenantCounter += 1;
    const tenantId = await createNetworkTenant(
      DB,
      'franchise',
      parentId,
      `Example Renewal Franchise ${tenantCounter}`,
    );
    await lifecycleReadyFor(DB, tenantId);
    let from: TenantStatus = 'approved';
    for (const step of ['contracted', 'onboarding', 'active'] as const) {
      const { rows } = await withTransactionContext(
        api.writer,
        staffContext(directorC.personId, (await callerOf(directorC)).tenantIds),
        (tx) =>
          tx.execute<{ id: string }>(
            sql`SELECT core.set_tenant_status(${tenantId}::uuid, ${step}, 'setup_step',
                                              NULL)::text AS id`,
          ),
      );
      if (transitionRule(from, step)?.approval === 'two_person') {
        await withTransactionContext(
          api.writer,
          staffContext(directorB.personId, (await callerOf(directorB)).tenantIds),
          (tx) => tx.execute(sql`SELECT core.approve_tenant_status_change(${rows[0]!.id}::uuid)`),
        );
      }
      from = step;
    }
    const versionId = await signedAgreementFor(DB, tenantId, {
      programVersionIds: [],
      countries: ['XA'],
      exclusivity: 'non_exclusive',
      effectiveFrom: '2024-01-01',
      expiresOn,
    });
    const { person: owner } = await membership(tenantId, 'owner');
    return { tenantId, versionId, owner };
  }

  async function statusOf(tenantId: string): Promise<string> {
    const { rows } = await withTransactionContext(
      api.writer,
      staffContext(directorA.personId, (await callerOf(directorA)).tenantIds),
      (tx) =>
        tx.execute<{ status: string }>(
          sql`SELECT status FROM core.tenants WHERE id = ${tenantId}::uuid`,
        ),
    );
    return rows[0]!.status;
  }

  /**
   * Test-only: runs `work` as the renewal definers' NOLOGIN owner on a
   * migration-owner connection, in one transaction (as asOwnerRole() does
   * for the core owners).
   */
  async function asRenewalOwner<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      await client.query('SET ROLE fn_franchise_renewal');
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

  /** The renewal rows as the definers' owner sees them (every franchise). */
  async function workerRows<T extends Record<string, unknown>>(
    query: string,
    values: unknown[],
  ): Promise<T[]> {
    return asRenewalOwner(async (client) => {
      const result = await client.query<T>(query, values);
      return result.rows;
    });
  }

  async function noticesOf(subjectIds: readonly string[]) {
    return workerRows<{ tenant_id: string; person_id: string; kind: string; id: string }>(
      `SELECT n.tenant_id::text, n.person_id::text, n.kind, n.id::text
         FROM franchise.renewal_notices n WHERE n.subject_id = ANY ($1::uuid[])
        ORDER BY n.created_at`,
      [subjectIds],
    );
  }

  async function remindersOf(tenantId: string) {
    return workerRows<{ id: string; milestone: string; due_on: string }>(
      `SELECT m.id::text, m.milestone, m.due_on::text FROM franchise.renewal_reminders m
        WHERE m.tenant_id = $1 ORDER BY m.due_on`,
      [tenantId],
    );
  }

  async function openCase(tenantId: string) {
    const route = 'POST /v1/franchises/:tenantId/renewal';
    return openRenewalCase(api.writer, await write(directorA, tenantId, route));
  }

  async function addItem(tenantId: string, owner: FakePerson, dueOn = today()) {
    const body = {
      category: 'compliance' as const,
      description: 'Publish the updated refund rules on the franchise website',
      ownerPersonId: owner.personId,
      dueOn,
    };
    const result = await createRemediationItem(
      api.writer,
      await write(
        directorA,
        tenantId,
        'POST /v1/franchises/:tenantId/renewal/remediation-items',
        body,
      ),
      body,
    );
    return result.renewal.case!.items.at(-1)!;
  }

  async function submitEvidence(tenantId: string, itemId: string, rowVersion: number) {
    const evidence = {
      fileId: await checkedFile(tenantId, 'franchise.remediation_evidence', directorA),
      rowVersion,
    };
    const submitted = await submitRemediationEvidence(
      api.writer,
      await write(
        directorA,
        tenantId,
        'POST /v1/franchises/:tenantId/renewal/remediation-items/:itemId/evidence',
        evidence,
      ),
      itemId,
      evidence,
    );
    return submitted.renewal.case!.items.find((entry) => entry.id === itemId)!;
  }

  async function closeItem(tenantId: string, itemId: string, rowVersion: number) {
    const evidence = {
      fileId: await checkedFile(tenantId, 'franchise.remediation_evidence', directorA),
      rowVersion,
    };
    const submitted = await submitRemediationEvidence(
      api.writer,
      await write(
        directorA,
        tenantId,
        'POST /v1/franchises/:tenantId/renewal/remediation-items/:itemId/evidence',
        evidence,
      ),
      itemId,
      evidence,
    );
    const item = submitted.renewal.case!.items.find((entry) => entry.id === itemId)!;
    expect(item.status).toBe('evidence_submitted');
    const decision = { outcome: 'accepted' as const, rowVersion: item.rowVersion };
    const route = 'POST /v1/franchises/:tenantId/renewal/remediation-items/:itemId/decision';
    // Four eyes: the submitter never accepts their own evidence.
    await expect(
      decideRemediationItem(
        api.writer,
        await write(directorA, tenantId, route, decision),
        itemId,
        decision,
      ),
    ).rejects.toMatchObject({ response: { code: 'franchise.remediation_self_close' } });
    return decideRemediationItem(
      api.writer,
      await write(directorB, tenantId, route, decision),
      itemId,
      decision,
    );
  }

  /** A sufficient funding check of the current plan, submitted for `reason` and checked by HQ finance. */
  async function fundingCheck(
    tenantId: string,
    reason: SubmitFundingCheckRequest['reason'],
    amountMinor = '5000000',
  ) {
    const onboarding = await readOnboarding(api.writer, await callerOf(directorA), tenantId);
    const planId = onboarding.teachOutPlans.find((plan) => plan.status === 'approved')!.id;
    const body: SubmitFundingCheckRequest = {
      reason,
      instrument: 'bank_guarantee',
      currency: 'PKR',
      amountMinor,
      termCostMinor: '4000000',
      deliveryCostSixMonthsMinor: '5000000',
      evidenceFileId: await checkedFile(tenantId, 'franchise.teach_out_funding', directorA),
      enrolledCount: 100,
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
    const check = submitted.onboarding.teachOutPlans
      .flatMap((plan) => plan.fundingChecks)
      .find((entry) => entry.status === 'submitted')!;
    const decision = {
      verdict: 'confirmed' as const,
      reasonCode: 'bank_letter_checked',
      rowVersion: check.rowVersion,
    };
    await decideFundingCheck(
      api.writer,
      await write(
        financeA,
        tenantId,
        'POST /v1/tenants/:tenantId/onboarding/teach-out-plans/:planId/funding-checks/:checkId/decide',
        decision,
      ),
      planId,
      check.id,
      decision,
    );
  }

  async function decide(tenantId: string, body: Parameters<typeof decideRenewal>[2]) {
    return decideRenewal(
      api.writer,
      await write(directorA, tenantId, 'POST /v1/franchises/:tenantId/renewal/decision', body),
      body,
    );
  }

  /**
   * Signs a draft version as task 20 would after its evidence and two HQ
   * approvals (written as the table owner; the approvers are made-up ids),
   * the signing itself by director C on app_api, where the triggers decide.
   */
  async function sign(tenantId: string, versionId: string): Promise<void> {
    const fileId = randomUUID();
    await asTableOwner(
      ['franchise.agreement_versions', 'franchise.agreement_approvals'],
      async (c) => {
        // A signing retried after a refusal keeps its evidence and approvals.
        const prepared = await c.query(
          `SELECT 1 FROM franchise.agreement_versions
            WHERE tenant_id = $1 AND id = $2 AND signed_file_id IS NOT NULL`,
          [tenantId, versionId],
        );
        if (prepared.rowCount !== 0) return;
        await c.query(
          `UPDATE franchise.agreement_versions
            SET signed_file_id = $3, signature_provider = 'local-fake', signature_reference = 'fixture',
                evidence_recorded_by = $4, evidence_recorded_at = now()
          WHERE tenant_id = $1 AND id = $2`,
          [tenantId, versionId, fileId, randomUUID()],
        );
        for (let index = 0; index < 2; index += 1) {
          await c.query(
            `INSERT INTO franchise.agreement_approvals (tenant_id, agreement_version_id,
             approver_person_id, signed_file_id, reason_code)
           VALUES ($1, $2, $3, $4, 'example_approval')`,
            [tenantId, versionId, randomUUID(), fileId],
          );
        }
      },
    );
    await withTransactionContext(
      api.writer,
      staffContext(directorC.personId, (await callerOf(directorC)).tenantIds),
      (tx) =>
        tx.execute(
          sql`UPDATE franchise.agreement_versions v
                 SET status = 'signed', signed_at = now(), row_version = v.row_version + 1,
                     updated_at = now()
               WHERE v.tenant_id = ${tenantId}::uuid AND v.id = ${versionId}::uuid`,
        ),
    );
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    const seeded = await seedOperator(DB, api, keyStore);
    ({ runbookA, runbookB } = seeded);
    privacyOfficer = await hqHolder('privacy_officer');
    directorA = await hqHolder('franchise_director');
    directorB = await hqHolder('franchise_director');
    directorC = await hqHolder('franchise_director');
    financeA = await hqHolder('hq_finance_approver');
  });

  afterAll(async () => {
    await api.close();
    await worker.close();
  });

  describe('reminders (FMS-10 "notify owners before expiry")', () => {
    it('sends a reminder once per notice date to the owners and HQ, even when the job reruns', async () => {
      const expiresOn = addDays(today(), 20);
      const { tenantId, versionId, owner } = await liveFranchise(expiresOn);
      const noticeOn = addDays(expiresOn, -30);
      const alerts: OperationalAlert[] = [];
      const alert = (entry: OperationalAlert) => alerts.push(entry);

      await runRenewalReminders(worker.writerPool, { alert, now: on(today()) });
      await runRenewalReminders(worker.writerPool, { alert, now: on(today()) });
      let reminders = await remindersOf(tenantId);
      expect(reminders).toEqual([
        { id: expect.any(String), milestone: 'notice', due_on: noticeOn },
      ]);
      // One notice per recipient: the franchise's owner on the franchise, the
      // three HQ franchise directors on HQ.
      const notices = await noticesOf([reminders[0]!.id]);
      expect(notices).toHaveLength(4);
      expect(notices).toContainEqual(
        expect.objectContaining({ tenant_id: tenantId, person_id: owner.personId }),
      );
      expect(
        notices.filter((notice) => notice.tenant_id === HQ_TENANT_ID).map((n) => n.person_id),
      ).toEqual(expect.arrayContaining([directorA, directorB, directorC].map((d) => d.personId)));
      expect(new Set(notices.map((notice) => notice.kind))).toEqual(new Set(['renewal_reminder']));

      // The first reminder opened the renewal case, as the system.
      const renewal = await readFranchiseRenewal(api.reader, await callerOf(directorA), tenantId);
      expect(renewal.case).toMatchObject({
        agreementVersionId: versionId,
        status: 'open',
        openedBy: null,
      });
      expect(renewal.reminders.map((reminder) => reminder.milestone)).toEqual(['notice']);

      // The 7-day reminder, once; never the notice again.
      const sevenDays = addDays(expiresOn, -7);
      expect(renewalMilestoneDue(expiresOn, noticeOn, sevenDays)?.milestone).toBe('days_7');
      await runRenewalReminders(worker.writerPool, { alert, now: on(sevenDays) });
      await runRenewalReminders(worker.writerPool, { alert, now: on(sevenDays) });
      reminders = await remindersOf(tenantId);
      expect(reminders.map((reminder) => reminder.milestone)).toEqual(['notice', 'days_7']);
      expect(alerts.filter((entry) => entry.subject === tenantId)).toEqual([]);

      // Published once each as core outbox events on the notice's tenant;
      // the notification job reads the notice there only.
      await publishRenewalNotices(worker.writer);
      const published = await workerRows<{ unpublished: number }>(
        `SELECT count(*)::int AS unpublished FROM franchise.renewal_notices
          WHERE franchise_tenant_id = $1 AND published_at IS NULL`,
        [tenantId],
      );
      expect(published[0]!.unpublished).toBe(0);
      const ownerNotice = notices.find((notice) => notice.person_id === owner.personId)!;
      const seen = await withTransactionContext(
        worker.writer,
        { tenantIds: [tenantId], personId: null, scopeAll: false },
        (tx) => readRenewalNotice(tx, ownerNotice.id),
      );
      expect(seen).toEqual({
        noticeId: ownerNotice.id,
        tenantId,
        kind: 'renewal_reminder',
        personId: owner.personId,
        subjectRef: versionId,
        daysLeft: 30,
      });
      const elsewhere = await withTransactionContext(
        worker.writer,
        { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
        (tx) => readRenewalNotice(tx, ownerNotice.id),
      );
      expect(elsewhere).toBeUndefined();
    });

    it('computes the same milestone in the database as in the API (renewal-rules.ts)', async () => {
      const expiresOn = '2027-12-31';
      const cases: [string, string][] = [];
      for (const notice of [addDays(expiresOn, -180), addDays(expiresOn, -30)]) {
        for (const day of [
          addDays(notice, -1),
          notice,
          addDays(expiresOn, -90),
          addDays(expiresOn, -30),
          addDays(expiresOn, -8),
          addDays(expiresOn, -7),
          expiresOn,
          addDays(expiresOn, 1),
          addDays(expiresOn, 200),
        ]) {
          cases.push([notice, day]);
        }
      }
      for (const [notice, day] of cases) {
        const rows = await workerRows<{ milestone: string; due_on: string }>(
          `SELECT d.milestone, d.due_on::text
             FROM franchise.renewal_milestone_due($1::date, $2::date, $3::date) d`,
          [expiresOn, notice, day],
        );
        const expected = renewalMilestoneDue(expiresOn, notice, day);
        expect({ notice, day, due: rows[0] ?? null }).toEqual({
          notice,
          day,
          due: expected === null ? null : { milestone: expected.milestone, due_on: expected.dueOn },
        });
      }
    });

    it('sends no reminder once the renewal is decided', async () => {
      const { tenantId } = await liveFranchise(addDays(today(), 22));
      const opened = await openCase(tenantId);
      await decide(tenantId, {
        decision: 'not_renew',
        rowVersion: opened.renewal.case!.rowVersion,
        reasonCode: 'franchise_withdrew',
      });
      await runRenewalReminders(worker.writerPool, { alert: () => undefined, now: on(today()) });
      expect(await remindersOf(tenantId)).toEqual([]);
    });

    it('treats an amendment signed in the window as the same renewal: no second notice, its terms renewed', async () => {
      const expiresOn = addDays(today(), 24);
      const { tenantId } = await liveFranchise(expiresOn);
      await runRenewalReminders(worker.writerPool, { alert: () => undefined, now: on(today()) });
      // An amendment with the same expiry adds a service (task 20 fixture).
      const amendment = await signedAgreementFor(DB, tenantId, {
        programVersionIds: [],
        countries: ['XA'],
        exclusivity: 'non_exclusive',
        services: ['recruitment', 'learner_support'],
        effectiveFrom: '2024-06-01',
        expiresOn,
      });
      await runRenewalReminders(worker.writerPool, { alert: () => undefined, now: on(today()) });
      expect((await remindersOf(tenantId)).map((reminder) => reminder.milestone)).toEqual([
        'notice',
      ]);
      const view = await readFranchiseRenewal(api.reader, await callerOf(directorA), tenantId);
      expect(view.currentVersion?.id).toBe(amendment);
      await fundingCheck(tenantId, 'renewal');
      const renewed = await decide(tenantId, {
        decision: 'renew',
        rowVersion: view.case!.rowVersion,
        expiresOn: addDays(expiresOn, 1000),
      });
      const services = await asTableOwner(['franchise.agreement_services'], async (client) => {
        const { rows } = await client.query<{ service_code: string }>(
          `SELECT service_code FROM franchise.agreement_services
            WHERE tenant_id = $1 AND agreement_version_id = $2 ORDER BY service_code`,
          [tenantId, renewed.renewal.case!.renewalVersionId],
        );
        return rows.map((row) => row.service_code);
      });
      expect(services).toEqual(['learner_support', 'recruitment']);
    });

    it('keeps reminders append-only and lets no app role write them', async () => {
      const { tenantId } = await liveFranchise(addDays(today(), 25));
      await runRenewalReminders(worker.writerPool, { alert: () => undefined, now: on(today()) });
      const failure = await failureOf(
        withTransactionContext(
          api.writer,
          staffContext(directorA.personId, (await callerOf(directorA)).tenantIds),
          (tx) =>
            tx.execute(
              sql`INSERT INTO franchise.renewal_reminders (tenant_id, agreement_version_id,
                    milestone, due_on)
                  SELECT tenant_id, agreement_version_id, 'days_90', due_on
                    FROM franchise.renewal_reminders WHERE tenant_id = ${tenantId}::uuid`,
            ),
        ),
      );
      expect(failure.code).toBe('42501');
      const rewrite = await failureOf(
        asRenewalOwner((client) =>
          client.query(`DELETE FROM franchise.renewal_reminders WHERE tenant_id = $1`, [tenantId]),
        ),
      );
      expect(rewrite.code).toBe('42501');
    });
  });

  describe('remediation (FMS-10 "track remediation")', () => {
    it('escalates an overdue remediation item to HQ and its owner, once', async () => {
      const { tenantId } = await liveFranchise(addDays(today(), 200));
      await openCase(tenantId);
      // An item is due today or later when recorded.
      await expect(addItem(tenantId, directorB, addDays(today(), -1))).rejects.toMatchObject({
        response: { code: 'franchise.remediation_item_start' },
      });
      const { person: localStaff } = await membership(tenantId, 'staff');
      const item = await addItem(tenantId, localStaff);
      expect(item).toMatchObject({ status: 'open', overdue: false, escalatedAt: null });

      const alert = () => undefined;
      expect(await escalateOverdueRemediation(worker.writerPool, { alert, now: on(today()) })).toBe(
        0,
      );
      const later = addDays(today(), 2);
      await escalateOverdueRemediation(worker.writerPool, { alert, now: on(later) });
      await escalateOverdueRemediation(worker.writerPool, { alert, now: on(later) });
      const notices = await noticesOf([item.id]);
      // The three HQ franchise directors on HQ and the owner, a franchise
      // staff member, on the franchise: once each.
      expect(notices).toHaveLength(4);
      expect(notices).toContainEqual(
        expect.objectContaining({
          tenant_id: tenantId,
          person_id: localStaff.personId,
          kind: 'remediation_overdue',
        }),
      );
      const renewal = await readFranchiseRenewal(api.reader, await callerOf(directorA), tenantId);
      expect(renewal.case!.items[0]!.escalatedAt).not.toBeNull();
    });

    it('refuses an owner who is not current staff of the franchise or HQ', async () => {
      const { tenantId } = await liveFranchise(addDays(today(), 210));
      await openCase(tenantId);
      const stranger = await registerFakePerson(api, keyStore, fakeEmail('renewal-stranger'));
      await expect(addItem(tenantId, stranger)).rejects.toMatchObject({
        response: { code: 'franchise.remediation_owner_invalid' },
      });
    });
  });

  describe('the renewal decision (FMS-10, Decisions 37 and 44)', () => {
    it('refuses a renewal while remediation is open or without a fresh funding check, then renews', async () => {
      const expiresOn = addDays(today(), 150);
      const { tenantId, versionId } = await liveFranchise(expiresOn);
      const opened = await openCase(tenantId);
      const item = await addItem(tenantId, directorB);
      const renew = {
        decision: 'renew' as const,
        rowVersion: opened.renewal.case!.rowVersion,
        expiresOn: addDays(expiresOn, 1096),
      };
      await expect(decide(tenantId, renew)).rejects.toMatchObject({
        response: { code: 'franchise.remediation_open' },
      });
      // Evidence sent back is reopened; new evidence is needed to close it.
      const first = await submitEvidence(tenantId, item.id, item.rowVersion);
      const reopenBody = { outcome: 'reopened' as const, rowVersion: first.rowVersion };
      const reopened = await decideRemediationItem(
        api.writer,
        await write(
          directorB,
          tenantId,
          'POST /v1/franchises/:tenantId/renewal/remediation-items/:itemId/decision',
          reopenBody,
        ),
        item.id,
        reopenBody,
      );
      const again = reopened.renewal.case!.items.find((entry) => entry.id === item.id)!;
      expect(again).toMatchObject({ status: 'open' });
      expect(again.evidence).toHaveLength(1);
      // The rejected evidence never counts again, even past the API.
      const stale = await failureOf(
        withTransactionContext(
          api.writer,
          staffContext(directorA.personId, (await callerOf(directorA)).tenantIds),
          (tx) =>
            tx.execute(
              sql`UPDATE franchise.remediation_items i SET status = 'evidence_submitted'
                   WHERE i.tenant_id = ${tenantId}::uuid AND i.id = ${item.id}::uuid`,
            ),
        ),
      );
      expect(stale.message).toContain('franchise.remediation_evidence_missing');
      await closeItem(tenantId, item.id, again.rowVersion);
      // The activation's funding check is not fresh: it predates the case
      // and was not made for the renewal.
      await expect(decide(tenantId, renew)).rejects.toMatchObject({
        response: { code: 'franchise.renewal_funding_not_fresh' },
      });
      // A check made for a term start is not a renewal check either.
      await fundingCheck(tenantId, 'term_start');
      await expect(decide(tenantId, renew)).rejects.toMatchObject({
        response: { code: 'franchise.renewal_funding_not_fresh' },
      });
      // A gap in cover is refused before anything is written.
      await fundingCheck(tenantId, 'renewal');
      await expect(
        decide(tenantId, { ...renew, effectiveFrom: addDays(expiresOn, 2) }),
      ).rejects.toMatchObject({ response: { code: 'franchise.renewal_version_invalid' } });

      const renewed = await decide(tenantId, renew);
      const decided = renewed.renewal.case!;
      expect(decided).toMatchObject({ status: 'renewed', decisionReasonCode: 'renewal_approved' });
      // The next draft: the new term, the expiring version's parts.
      const parts = await asTableOwner(
        [
          'franchise.agreement_versions',
          'franchise.agreement_services',
          'franchise.territory_rights',
        ],
        async (client) => {
          const version = await client.query<{
            status: string;
            effective_from: string;
            expires_on: string;
          }>(
            `SELECT status, effective_from::text, expires_on::text
               FROM franchise.agreement_versions WHERE tenant_id = $1 AND id = $2`,
            [tenantId, decided.renewalVersionId],
          );
          const services = await client.query<{ service_code: string }>(
            `SELECT service_code FROM franchise.agreement_services
              WHERE tenant_id = $1 AND agreement_version_id = $2`,
            [tenantId, decided.renewalVersionId],
          );
          const rights = await client.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM franchise.territory_rights
              WHERE tenant_id = $1 AND agreement_version_id = $2`,
            [tenantId, decided.renewalVersionId],
          );
          return {
            version: version.rows[0],
            services: services.rows,
            rights: rights.rows[0]!.count,
          };
        },
      );
      expect(parts).toEqual({
        version: {
          status: 'draft',
          effective_from: addDays(expiresOn, 1),
          expires_on: renew.expiresOn,
        },
        services: [{ service_code: 'recruitment' }],
        rights: 1,
      });
      // Decided once.
      await expect(
        decide(tenantId, {
          decision: 'not_renew',
          rowVersion: decided.rowVersion,
          reasonCode: 'hq_decision',
        }),
      ).rejects.toMatchObject({ response: { code: 'franchise.renewal_case_missing' } });

      // The decided term is fixed: the draft cannot be re-dated before
      // signing (security review).
      const redated = await failureOf(
        withTransactionContext(
          api.writer,
          staffContext(directorC.personId, (await callerOf(directorC)).tenantIds),
          (tx) =>
            tx.execute(
              sql`UPDATE franchise.agreement_versions v
                     SET expires_on = v.expires_on + 3650, row_version = v.row_version + 1
                   WHERE v.tenant_id = ${tenantId}::uuid
                     AND v.id = ${decided.renewalVersionId!}::uuid`,
            ),
        ),
      );
      expect(redated.message).toContain('franchise.renewal_terms_fixed');
      // A shortfall found since the decision stops the signing (HEF-12).
      await fundingCheck(tenantId, 'top_up', '1000');
      expect((await failureOf(sign(tenantId, decided.renewalVersionId!))).message).toContain(
        'franchise.teach_out_unfunded',
      );
      await fundingCheck(tenantId, 'top_up');
      // Signed through task 20's steps, it becomes the agreement's future.
      await sign(tenantId, decided.renewalVersionId!);
      const after = await readFranchiseRenewal(api.reader, await callerOf(directorA), tenantId);
      expect(after.currentVersion?.id).toBe(versionId);
    });

    it('reopens the case when the renewal draft is withdrawn, so the franchise can still renew', async () => {
      const expiresOn = addDays(today(), 170);
      const { tenantId } = await liveFranchise(expiresOn);
      const opened = await openCase(tenantId);
      await fundingCheck(tenantId, 'renewal');
      const first = await decide(tenantId, {
        decision: 'renew',
        rowVersion: opened.renewal.case!.rowVersion,
        expiresOn: addDays(expiresOn, 365),
      });
      const draftId = first.renewal.case!.renewalVersionId!;
      // Task 20's withdrawal of the draft, as an HQ director on app_api.
      await withTransactionContext(
        api.writer,
        staffContext(directorC.personId, (await callerOf(directorC)).tenantIds),
        (tx) =>
          tx.execute(
            sql`UPDATE franchise.agreement_versions v
                   SET status = 'withdrawn', row_version = v.row_version + 1, updated_at = now()
                 WHERE v.tenant_id = ${tenantId}::uuid AND v.id = ${draftId}::uuid`,
          ),
      );
      const reopened = await readFranchiseRenewal(api.reader, await callerOf(directorA), tenantId);
      expect(reopened.case).toMatchObject({
        status: 'open',
        decidedBy: null,
        renewalVersionId: null,
      });
      const second = await decide(tenantId, {
        decision: 'renew',
        rowVersion: reopened.case!.rowVersion,
        expiresOn: addDays(expiresOn, 730),
      });
      expect(second.renewal.case).toMatchObject({ status: 'renewed' });
      expect(second.renewal.case!.renewalVersionId).not.toBe(draftId);
    });

    it('refuses a renewal once the agreement has lapsed: the franchise then expires', async () => {
      const { tenantId } = await liveFranchise(addDays(today(), 180));
      const opened = await openCase(tenantId);
      await fundingCheck(tenantId, 'renewal');
      // A newer signed version that has already expired is now current.
      await signedAgreementFor(DB, tenantId, {
        programVersionIds: [],
        effectiveFrom: '2025-01-01',
        expiresOn: addDays(today(), -1),
      });
      await expect(
        decide(tenantId, {
          decision: 'renew',
          rowVersion: opened.renewal.case!.rowVersion,
          expiresOn: addDays(today(), 400),
        }),
      ).rejects.toMatchObject({ response: { code: 'franchise.renewal_version_not_current' } });
    });

    it('after go-live, refuses to sign a version that extends the term without a renewal decision', async () => {
      const expiresOn = addDays(today(), 160);
      const { tenantId } = await liveFranchise(expiresOn);
      const draftId = await asTableOwner(['franchise.agreement_versions'], async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO franchise.agreement_versions (tenant_id, agreement_id, version_no,
             franchise_type, effective_from, expires_on, renewal_notice_days, prepared_by)
           SELECT v.tenant_id, v.agreement_id, max(v.version_no) + 1, 'hybrid',
                  $2::date, $3::date, 30, $4
             FROM franchise.agreement_versions v WHERE v.tenant_id = $1
            GROUP BY v.tenant_id, v.agreement_id
           RETURNING id::text`,
          [tenantId, addDays(expiresOn, 1), addDays(expiresOn, 1000), randomUUID()],
        );
        return rows[0]!.id;
      });
      const failure = await failureOf(sign(tenantId, draftId));
      expect(failure.message).toContain('franchise.renewal_decision_missing');
    });
  });

  describe('expiry (FMS-08, FMS-10, REG-06)', () => {
    it('moves a lapsed franchise to expired with two people and stops new recruitment and enrolment', async () => {
      const yesterday = addDays(today(), -1);
      const { tenantId, versionId } = await liveFranchise(yesterday);
      const running = await liveFranchise(addDays(today(), 300));

      // The lapsed agreement already refuses every new sale (task 20 gate).
      const refusal = await withTransactionContext(
        worker.writer,
        { tenantIds: [], personId: null, scopeAll: false },
        (tx) =>
          agreementRefusal(tx, {
            franchiseId: tenantId,
            programId: randomUUID(),
            deliveryCountryCode: 'XA',
            deliveryMode: 'online',
            location: { type: 'online', ref: 'XA' },
          }),
      );
      expect(refusal).toBe('franchise.agreement_expired');

      // HQ hears of the lapse once; the owners get no lapse notice.
      await runRenewalReminders(worker.writerPool, { alert: () => undefined, now: on(today()) });
      await runRenewalReminders(worker.writerPool, { alert: () => undefined, now: on(today()) });
      const reminders = await remindersOf(tenantId);
      expect(reminders.map((reminder) => reminder.milestone)).toEqual(['lapsed']);
      const notices = await noticesOf([reminders[0]!.id]);
      expect(notices.every((notice) => notice.tenant_id === HQ_TENANT_ID)).toBe(true);
      expect(new Set(notices.map((notice) => notice.kind))).toEqual(new Set(['agreement_lapsed']));

      const body = { reasonCode: 'agreement_lapsed' };
      const route = 'POST /v1/franchises/:tenantId/expire';
      // A running agreement does not expire (termination is tasks 51, 52).
      await expect(
        requestExpiry(api.writer, await write(directorA, running.tenantId, route, body), body),
      ).rejects.toMatchObject({ response: { code: 'franchise.agreement_not_lapsed' } });
      const requested = await requestExpiry(
        api.writer,
        await write(directorA, tenantId, route, body),
        body,
      );
      expect(await statusOf(tenantId)).toBe('active');
      // A week on and still not recorded: HQ is alerted again, daily.
      const alerts: OperationalAlert[] = [];
      await runRenewalReminders(worker.writerPool, {
        alert: (entry) => alerts.push(entry),
        now: on(addDays(today(), 8)),
      });
      expect(alerts).toContainEqual(
        expect.objectContaining({ code: 'agreement-expiry-unrecorded', subject: tenantId }),
      );
      // The lapse read answers only for a franchise in the caller's scope.
      const outside = await withTransactionContext(
        api.writer,
        { tenantIds: [running.tenantId], personId: null, scopeAll: false },
        (tx) =>
          tx.execute<{ lapsed: boolean }>(
            sql`SELECT franchise.agreement_lapsed(${tenantId}::uuid) AS lapsed`,
          ),
      );
      expect(outside.rows[0]!.lapsed).toBe(false);
      const approveRoute = 'POST /v1/franchises/:tenantId/expire/:changeId/approve';
      await expect(
        approveLifecycleChange(
          api.writer,
          await write(directorA, tenantId, approveRoute),
          requested.change.id,
          'expire',
        ),
      ).rejects.toMatchObject({ response: { code: 'tenancy.tenant_change_same_person' } });
      await approveLifecycleChange(
        api.writer,
        await write(directorB, tenantId, approveRoute),
        requested.change.id,
        'expire',
      );
      expect(await statusOf(tenantId)).toBe('expired');
      for (const activity of ['recruit', 'enrol'] as const) {
        const decision = await withTransactionContext(
          worker.writer,
          { tenantIds: [], personId: null, scopeAll: false },
          (tx) => tenantLifecycleDecision(tx, tenantId, activity),
        );
        expect(decision).toEqual({ allowed: false, reasonCode: 'core.tenant_ended' });
      }
      // Nothing of the franchise's record disappears: its agreement, its
      // renewal history and its teach-out plan stay (FMS-08, REG-06).
      // The student's own record under an expired franchise is tested in the
      // students spec (student protection, task 28).
      const renewal = await readFranchiseRenewal(api.reader, await callerOf(directorA), tenantId);
      expect(renewal).toMatchObject({
        tenantStatus: 'expired',
        currentVersion: { id: versionId, expired: true },
      });
      const onboarding = await readOnboarding(api.writer, await callerOf(directorA), tenantId);
      expect(onboarding.funded).toBe(true);
      // An ended franchise signs no new version.
      const draftId = await asTableOwner(['franchise.agreement_versions'], async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO franchise.agreement_versions (tenant_id, agreement_id, version_no,
             franchise_type, effective_from, expires_on, renewal_notice_days, prepared_by)
           SELECT v.tenant_id, v.agreement_id, max(v.version_no) + 1, 'hybrid',
                  $2::date, $3::date, 30, $4
             FROM franchise.agreement_versions v WHERE v.tenant_id = $1
            GROUP BY v.tenant_id, v.agreement_id
           RETURNING id::text`,
          [tenantId, today(), addDays(today(), 1000), randomUUID()],
        );
        return rows[0]!.id;
      });
      expect((await failureOf(sign(tenantId, draftId))).message).toContain(
        'franchise.agreement_ended',
      );
    });
  });

  describe("the franchise's own side (FMS-10, owner decision 2026-12-24)", () => {
    /** A franchise admin of the tenant (the role holds the two franchise codes). */
    async function franchiseAdmin(tenantId: string): Promise<FakePerson> {
      const { person, membershipId } = await membership(tenantId, 'staff');
      await bootstrapGrant(DB, {
        tenantId,
        membershipId,
        roleCode: 'franchise_admin',
        requestedBy: runbookA.personId,
        approvedBy: runbookB.personId,
      });
      return person;
    }

    async function submitOwn(
      admin: FakePerson,
      tenantId: string,
      itemId: string,
      rowVersion: number,
    ) {
      const evidence = {
        fileId: await checkedFile(tenantId, 'franchise.remediation_evidence', admin),
        rowVersion,
      };
      return submitOwnRemediationEvidence(
        api.writer,
        await write(
          admin,
          tenantId,
          'POST /v1/franchises/:tenantId/renewal/own/remediation-items/:itemId/evidence',
          evidence,
        ),
        itemId,
        evidence,
      );
    }

    it('lets the franchise admin read its case and submit evidence only for franchise items; HQ accepts', async () => {
      const { tenantId } = await liveFranchise(addDays(today(), 220));
      await openCase(tenantId);
      const admin = await franchiseAdmin(tenantId);
      const { person: localStaff } = await membership(tenantId, 'staff');
      // A franchise staff owner makes the item the franchise's; an HQ owner HQ's.
      const local = await addItem(tenantId, localStaff);
      const hqItem = await addItem(tenantId, directorB);
      expect([local.assignedTo, hqItem.assignedTo]).toEqual(['franchise', 'hq']);

      const own = await readOwnRenewal(api.reader, await callerOf(admin), tenantId);
      expect(own.case!.items.map((item) => item.id).sort()).toEqual([local.id, hqItem.id].sort());
      // No HQ staff person id reaches the franchise (owner decision 2026-12-25):
      // the franchise's own staff owner stays, HQ's owner, creator and opener do not.
      expect(own.case!.openedBy).toBeNull();
      const byId = new Map(own.case!.items.map((item) => [item.id, item]));
      expect(byId.get(local.id)).toMatchObject({
        ownerPersonId: localStaff.personId,
        createdBy: null,
      });
      expect(byId.get(hqItem.id)).toMatchObject({ ownerPersonId: null, createdBy: null });
      expect(JSON.stringify(own)).not.toContain(directorA.personId);
      expect(JSON.stringify(own)).not.toContain(directorB.personId);
      // An HQ owner who also works at the franchise stays hidden on HQ's item.
      const dual = await hqHolder('franchise_director');
      await membership(tenantId, 'staff', dual);
      const dualItem = await addItem(tenantId, dual);
      expect(dualItem.assignedTo).toBe('hq');
      const again = await readOwnRenewal(api.reader, await callerOf(admin), tenantId);
      expect(again.case!.items.find((item) => item.id === dualItem.id)!.ownerPersonId).toBeNull();
      expect(JSON.stringify(again)).not.toContain(dual.personId);

      const submitted = await submitOwn(admin, tenantId, local.id, local.rowVersion);
      const after = submitted.renewal.case!.items.find((item) => item.id === local.id)!;
      expect(after).toMatchObject({ status: 'evidence_submitted' });
      // The franchise admin is franchise staff: their own submission stays named.
      expect(after.evidence[0]!.submittedBy).toBe(admin.personId);
      // An HQ item is not the franchise's to evidence: its row lock sees none.
      await expect(submitOwn(admin, tenantId, hqItem.id, hqItem.rowVersion)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      // HQ still decides, as another person than the submitter.
      const decision = { outcome: 'accepted' as const, rowVersion: after.rowVersion };
      const route = 'POST /v1/franchises/:tenantId/renewal/remediation-items/:itemId/decision';
      const closed = await decideRemediationItem(
        api.writer,
        await write(directorB, tenantId, route, decision),
        local.id,
        decision,
      );
      expect(closed.renewal.case!.items.find((item) => item.id === local.id)!.status).toBe(
        'closed',
      );
      // After HQ closes it, the franchise still sees no HQ id (closedBy null).
      const afterClose = await readOwnRenewal(api.reader, await callerOf(admin), tenantId);
      expect(afterClose.case!.items.find((item) => item.id === local.id)).toMatchObject({
        status: 'closed',
        closedBy: null,
      });
      expect(JSON.stringify(afterClose)).not.toContain(directorB.personId);
      // HQ's own evidence on a franchise item stays unnamed for the franchise.
      const second = await addItem(tenantId, localStaff);
      await submitEvidence(tenantId, second.id, second.rowVersion);
      const afterHqEvidence = await readOwnRenewal(api.reader, await callerOf(admin), tenantId);
      const hqEvidence = afterHqEvidence.case!.items.find((item) => item.id === second.id)!;
      expect(hqEvidence.evidence[0]!.submittedBy).toBeNull();
      expect(JSON.stringify(afterHqEvidence)).not.toContain(directorA.personId);
      // The franchise admin never reaches HQ's routes (no HQ in its scope).
      await expect(
        decideRemediationItem(
          api.writer,
          await write(admin, tenantId, route, decision),
          hqItem.id,
          decision,
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses in the database what the franchise may not do', async () => {
      const { tenantId } = await liveFranchise(addDays(today(), 230));
      await openCase(tenantId);
      const admin = await franchiseAdmin(tenantId);
      const hqItem = await addItem(tenantId, directorB);
      const context = staffContext(admin.personId, (await callerOf(admin)).tenantIds);
      // No direct move of an HQ item, no evidence on it, no case change.
      const moved = await withTransactionContext(api.writer, context, (tx) =>
        tx.execute<{ id: string }>(
          sql`UPDATE franchise.remediation_items SET status = 'evidence_submitted'
               WHERE tenant_id = ${tenantId}::uuid AND id = ${hqItem.id}::uuid
               RETURNING id::text`,
        ),
      );
      expect(moved.rows).toEqual([]);
      const fileId = await checkedFile(tenantId, 'franchise.remediation_evidence', admin);
      expect(
        await failureOf(
          withTransactionContext(api.writer, context, (tx) =>
            tx.execute(
              sql`INSERT INTO franchise.remediation_evidence (tenant_id, item_id, file_id, submitted_by)
                  VALUES (${tenantId}::uuid, ${hqItem.id}::uuid, ${fileId}::uuid,
                          ${admin.personId}::uuid)`,
            ),
          ),
        ),
      ).toMatchObject({ code: '42501' });
      expect(
        await failureOf(
          withTransactionContext(api.writer, context, (tx) =>
            tx.execute(
              sql`UPDATE franchise.renewal_cases SET status = 'not_renewed'
                   WHERE tenant_id = ${tenantId}::uuid`,
            ),
          ),
        ),
      ).toMatchObject({ code: '42501' });
    });

    it("keeps another franchise's admin and the franchise's other staff out", async () => {
      const { tenantId } = await liveFranchise(addDays(today(), 240));
      await openCase(tenantId);
      await addItem(tenantId, directorB);
      const other = await liveFranchise(addDays(today(), 241));
      const otherAdmin = await franchiseAdmin(other.tenantId);
      await expect(
        readOwnRenewal(api.reader, await callerOf(otherAdmin), tenantId),
      ).rejects.toBeInstanceOf(NotFoundException);
      // A counsellor of the franchise (in scope, without the read code) sees no row of the case.
      const { person: localStaff, membershipId } = await membership(tenantId, 'staff');
      await bootstrapGrant(DB, {
        tenantId,
        membershipId,
        roleCode: 'counsellor',
        requestedBy: runbookA.personId,
        approvedBy: runbookB.personId,
      });
      const own = await readOwnRenewal(api.reader, await callerOf(localStaff), tenantId);
      expect(own.case).toBeNull();
    });

    it("keeps a master franchise's admin out of a child franchise's case (own franchise only)", async () => {
      tenantCounter += 1;
      const master = await createNetworkTenant(
        DB,
        'master_franchise',
        HQ_TENANT_ID,
        `Example Master Franchise ${tenantCounter}`,
      );
      const child = await liveFranchise(addDays(today(), 250), master);
      await openCase(child.tenantId);
      const { person: childStaff } = await membership(child.tenantId, 'staff');
      const item = await addItem(child.tenantId, childStaff);
      expect(item.assignedTo).toBe('franchise');
      const masterAdmin = await franchiseAdmin(master);
      const caller = await callerOf(masterAdmin);
      // The admin role inherits down, so the child is in scope, yet the
      // franchise codes need staff of that very tenant: nothing is read.
      expect(caller.tenantIds).toContain(child.tenantId);
      const view = await readOwnRenewal(api.reader, caller, child.tenantId);
      expect(view.case).toBeNull();
      await expect(
        submitOwn(masterAdmin, child.tenantId, item.id, item.rowVersion),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('tenant walls (TEN-01)', () => {
    it('keeps the tenant wall on every renewal table', async () => {
      const own = await liveFranchise(addDays(today(), 15));
      const other = await liveFranchise(addDays(today(), 16));
      for (const { tenantId } of [own, other]) {
        await runRenewalReminders(worker.writerPool, { alert: () => undefined, now: on(today()) });
        const item = await addItem(tenantId, directorB);
        const evidence = {
          fileId: await checkedFile(tenantId, 'franchise.remediation_evidence', directorA),
          rowVersion: item.rowVersion,
        };
        await submitRemediationEvidence(
          api.writer,
          await write(
            directorA,
            tenantId,
            'POST /v1/franchises/:tenantId/renewal/remediation-items/:itemId/evidence',
            evidence,
          ),
          item.id,
          evidence,
        );
      }
      const probes = {
        'franchise.renewal_cases': { updateColumn: 'status', readers: ['app_api'] },
        'franchise.remediation_items': { updateColumn: 'status', readers: ['app_api'] },
        'franchise.remediation_evidence': { updateColumn: 'file_id', readers: ['app_api'] },
        'franchise.renewal_reminders': { updateColumn: 'milestone', readers: ['app_api'] },
        // No app role reads notices: only the worker's definers.
        'franchise.renewal_notices': { updateColumn: 'kind', readers: [] },
      } as const;
      for (const [table, probe] of Object.entries(probes)) {
        const violations = await checkCrossTenantIsolation({
          database: DB,
          table,
          tenantColumn: 'tenant_id',
          own: own.tenantId,
          other: other.tenantId,
          // HQ in scope, as for HQ staff.
          scope: [HQ_TENANT_ID, own.tenantId],
          updateColumn: probe.updateColumn,
          readers: probe.readers,
        });
        expect({ table, violations }).toEqual({ table, violations: [] });
      }
    });

    it('shows franchise staff none of the renewal rows of their own franchise', async () => {
      const { tenantId, owner } = await liveFranchise(addDays(today(), 17));
      await runRenewalReminders(worker.writerPool, { alert: () => undefined, now: on(today()) });
      const { rows } = await withTransactionContext(
        api.writer,
        staffContext(owner.personId, [tenantId]),
        (tx) =>
          tx.execute<{ count: number }>(
            sql`SELECT (SELECT count(*) FROM franchise.renewal_cases)
                     + (SELECT count(*) FROM franchise.renewal_reminders) AS count`,
          ),
      );
      expect(Number(rows[0]!.count)).toBe(0);
      await expect(
        readFranchiseRenewal(
          api.reader,
          { personId: owner.personId, tenantIds: [tenantId] },
          tenantId,
        ),
      ).rejects.toThrow();
    });
  });
});
