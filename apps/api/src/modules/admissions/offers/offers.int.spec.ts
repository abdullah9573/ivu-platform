import { randomUUID } from 'node:crypto';
import type { FormAnswers, TenantStatus } from '@ivu/contracts';
import { HttpException } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  MIGRATOR_ROLE,
  idempotencyRequestHash,
  loadCallerAccess,
  withTransactionContext,
  type DatabaseClients,
  type IdempotencyRequest,
  type TenantJobData,
  type TenantSourceRow,
  type TransactionContext,
} from '../../../platform/index.js';
import { signedAgreementFor } from '../../../platform/db/testing/agreement-fixtures.js';
import {
  bootstrapGrant,
  createNetworkTenant,
  failureOf,
  fakeEmail,
  joinTenant,
  registerFakePerson,
  seedOperator,
  staffContext,
  type FakePerson,
  type SeededOperator,
} from '../../../platform/db/testing/identity-fixtures.js';
import { asOwnerRole } from '../../../platform/db/testing/identity-fixtures.js';
import { lifecycleReadyFor } from '../../../platform/db/testing/onboarding-fixtures.js';
import { connect, createTestClients } from '../../../platform/db/testing/test-database.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import {
  createIntake,
  createCalendar,
  createSession,
  enrollAcceptedApplication,
} from '../../sis/index.js';
import { notificationJobSet, type EmailMessage } from '../../notifications/index.js';
import { transitionRule } from '../../tenancy/index.js';
import {
  acceptPrivacyNotice,
  attachDocument,
  confirmApplicantIdentity,
  createApplication,
  decideAppeal,
  decideApplication,
  decideConditionWaiver,
  decideOfferCondition,
  evaluateEligibility,
  expireOffers,
  fileAppeal,
  issueOffer,
  listConditionWaivers,
  listDecisionAppeals,
  publishApplicantNotices,
  readApplicantNotice,
  readHqOffers,
  readOwnOffers,
  readTenantEligibility,
  readTenantOffers,
  recordEligibilityCheck,
  requestConditionWaiver,
  requestEligibilityException,
  decideEligibilityException,
  respondToOffer,
  saveDraft,
  submitApplication,
  withdrawOffer,
  type ApplicantWrite,
} from '../index.js';

// Offers, waitlisting and decision appeals against the migrated database
// (Milestone 1 task 27 "Done when"; CMS-ADM-04, CMS-ADM-05; Q-16, Decisions
// 17, 50, 51; migrations 20261224200000 to 20261224200500): each transition
// is exercised and queues its applicant notice once; a second acceptance
// with the same key returns the first result; an appeal decided by an
// earlier decider is refused; a declined application cannot be reopened and
// the same intake refuses a new application.
//
// Countries are ISO user-assigned codes (XP), every person, signatory and
// value fake. The setup is the eligibility suite's (task 26).

const DB = 'scratch_offers';
const PROGRAM_VERSION = '019b2a01-0000-7000-8000-000000000412';
const RULE_IN_FORCE = '019b2a01-0000-7000-8000-000000000501';
/**
 * The fixture EX-CERT v1, which has no fixture rule: the rule-version test
 * gives it its own rules, so no other test sees them.
 */
const OTHER_VERSION = '019b2a01-0000-7000-8000-000000000402';
const AWARDING_BODY = 'Imperial Virtual University';
const APPLICANT_NOTICE = '019b2a03-0000-7000-8000-000000000302';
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
const NOW = () => new Date('2026-12-23T12:00:00Z');

const COMPLETE: FormAnswers = {
  countryOfResidence: 'XP',
  birthDate: '2000-05-20',
  highestQualification: 'Example secondary diploma',
  alternativeVerification: null,
};

function signoffs(): string {
  return JSON.stringify(
    ROLES.map((role, index) => ({
      role,
      signatory: `fixture_signatory_${'abcde'[index]}`,
      signed_on: '2026-12-20',
    })),
  );
}

function review(): string {
  return JSON.stringify(
    AREAS.map((area) => ({
      area,
      outcome: 'cleared',
      evidence_ref: `fixture/evidence/${area}`,
      reviewed_on: '2026-12-20',
    })),
  );
}

function idem(route: string, body: unknown = {}): IdempotencyRequest {
  return {
    key: `test-${randomUUID()}`,
    route,
    requestHash: idempotencyRequestHash({ method: route.split(' ')[0]!, route, body }),
  };
}

async function problemOf(call: Promise<unknown>): Promise<{ status: number; code: unknown }> {
  try {
    await call;
  } catch (error) {
    if (error instanceof HttpException) {
      const body = error.getResponse() as { code?: unknown };
      return { status: error.getStatus(), code: body.code };
    }
    throw error;
  }
  throw new Error('expected the call to fail');
}

const CHECKS = 'POST /v1/tenants/:tenantId/applications/:applicationId/eligibility/checks';
const EVALUATE = 'POST /v1/tenants/:tenantId/applications/:applicationId/eligibility/evaluate';
const CONFIRM = 'POST /v1/applications/:applicationId/identity-confirmations';

describe('offers, waitlist and appeals (M1-27, CMS-ADM-04)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let sealer: DatabaseClients;
  let worker: DatabaseClients;
  let seeded: SeededOperator;
  let privacyOfficer: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
  let officer: FakePerson;
  let officerB: FakePerson;
  let officerC: FakePerson;
  let franchiseA: string;
  let franchiseB: string;
  let counsellorA: FakePerson;
  let counsellorB: FakePerson;
  let intakeId: string;
  let otherIntakeId: string;
  let authorizationXp: string;
  let tenantCounter = 0;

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
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
      ...(roleCode === 'franchise_director' ? { secondApprovedBy: privacyOfficer.personId } : {}),
    });
    return person;
  }

  async function contextOf(person: FakePerson): Promise<TransactionContext> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return staffContext(person.personId, access.tenantIds);
  }

  async function callerOf(person: FakePerson) {
    const access = await loadCallerAccess(api.writer, person.personId);
    return { personId: person.personId, tenantIds: access.tenantIds };
  }

  async function as(person: FakePerson, query: SQL): Promise<Record<string, unknown>[]> {
    const result = await withTransactionContext(api.writer, await contextOf(person), (tx) =>
      tx.execute<Record<string, unknown>>(query),
    );
    return result.rows;
  }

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

  async function newFranchise(countryCode: string): Promise<string> {
    tenantCounter += 1;
    const tenantId = await createNetworkTenant(
      DB,
      'franchise',
      HQ_TENANT_ID,
      `Example Franchise ${tenantCounter}`,
      'approved',
      countryCode,
    );
    await signedAgreementFor(DB, tenantId, {
      programVersionIds: [PROGRAM_VERSION, OTHER_VERSION],
      countries: [countryCode],
      exclusivity: 'non_exclusive',
    });
    await lifecycleReadyFor(DB, tenantId);
    let from: TenantStatus = 'approved';
    for (const step of ['contracted', 'onboarding', 'active'] as const) {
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

  async function counsellor(tenantId: string, label: string): Promise<FakePerson> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(label));
    const access = await loadCallerAccess(api.writer, seeded.operator.personId);
    const membershipId = await joinTenant(
      api,
      staffContext(seeded.operator.personId, access.tenantIds),
      api,
      keyStore,
      person,
      tenantId,
    );
    await bootstrapGrant(DB, {
      tenantId,
      membershipId,
      roleCode: 'counsellor',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    return person;
  }

  const entries = new Map<string, Promise<string>>();
  function publishedEntry(tenantId: string, program = PROGRAM_VERSION): Promise<string> {
    const entryKey = `${tenantId}:${program}`;
    let entry = entries.get(entryKey);
    if (entry === undefined) {
      entry = (async () => {
        const id = randomUUID();
        await asTableOwner(['admissions.catalog_entries'], (client) =>
          client.query(
            `INSERT INTO admissions.catalog_entries (tenant_id, id, program_version_id, intake_id,
               country_code, delivery_mode, published_from, status, program_authorization_id,
               created_by, published_by, published_at)
             VALUES ($1, $2, $3, $4, 'XP', 'online', '2020-01-01T00:00:00Z', 'published', $5,
                     $6, $6, now())`,
            [
              tenantId,
              id,
              program,
              program === PROGRAM_VERSION ? intakeId : otherIntakeId,
              randomUUID(),
              randomUUID(),
            ],
          ),
        );
        return id;
      })();
      entries.set(entryKey, entry);
    }
    return entry;
  }

  async function checkedFile(
    person: FakePerson,
    purpose: 'admissions.evidence' | 'admissions.identity_document',
    status: 'available' | 'uploaded' = 'available',
  ): Promise<string> {
    const id = randomUUID();
    await asTableOwner(['core.files'], async (client) => {
      await client.query(
        `INSERT INTO core.files (tenant_id, id, purpose, module, owner_person_id, sha256,
           size_bytes, content_type, classification, retention_category, uploaded_by,
           upload_expires_at)
         VALUES ($1, $2, $3, 'admissions', $4, $5, 1024, 'application/pdf', $6, $7, $4,
                 now() + interval '5 minutes')`,
        [
          HQ_TENANT_ID,
          id,
          purpose,
          person.personId,
          Buffer.alloc(32, 7),
          purpose === 'admissions.identity_document' ? 'sensitive' : 'confidential',
          purpose === 'admissions.identity_document'
            ? 'admissions_identity_document'
            : 'admissions_evidence',
        ],
      );
      await client.query(
        `UPDATE core.files SET status = 'uploaded', uploaded_at = now() WHERE id = $1`,
        [id],
      );
      if (status === 'available') {
        await client.query(
          `UPDATE core.files SET status = 'available', scan_status = 'clean', scanned_at = now(),
                  s3_version_id = 'example-version' WHERE id = $1`,
          [id],
        );
      }
    });
    return id;
  }

  function write(person: FakePerson, route: string, body: unknown = {}): ApplicantWrite {
    return { caller: { personId: person.personId }, idempotency: idem(route, body) };
  }

  interface Submitted {
    readonly applicant: FakePerson;
    readonly id: string;
    readonly transcriptId: string;
    readonly englishTestId: string;
    readonly identityDocumentId: string;
  }

  /** A submitted application to franchise A with a transcript, an English test and an identity document. */
  async function submitted(
    label: string,
    tenantId = franchiseA,
    program = PROGRAM_VERSION,
    existing?: FakePerson,
  ): Promise<Submitted> {
    const applicant = existing ?? (await registerFakePerson(api, keyStore, fakeEmail(label)));
    const body = { catalogEntryId: await publishedEntry(tenantId, program) };
    const created = await createApplication(
      api.writer,
      keyStore,
      write(applicant, 'POST /v1/me/applications', body),
      body,
      NOW,
    );
    const id = created.application.id;
    const saved = await saveDraft(
      api.writer,
      keyStore,
      write(applicant, 'PATCH /v1/me/applications/{applicationId}'),
      id,
      { formAnswers: COMPLETE, rowVersion: created.application.rowVersion },
      NOW,
    );
    await acceptPrivacyNotice(
      api.writer,
      keyStore,
      write(applicant, 'POST /v1/me/applications/{applicationId}/privacy-notice'),
      id,
      { noticeVersionId: APPLICANT_NOTICE, rowVersion: saved.application.rowVersion },
    );
    const attach = async (
      kind: 'transcript' | 'english_test' | 'id',
      purpose: 'admissions.evidence' | 'admissions.identity_document',
    ) => {
      const fileId = await checkedFile(applicant, purpose);
      const result = await attachDocument(
        api.writer,
        keyStore,
        write(applicant, 'POST /v1/me/applications/{applicationId}/documents'),
        id,
        { kind, fileId },
      );
      return result.application.documents.find((document) => document.fileId === fileId)!.id;
    };
    const transcriptId = await attach('transcript', 'admissions.evidence');
    const englishTestId = await attach('english_test', 'admissions.evidence');
    const identityDocumentId = await attach('id', 'admissions.identity_document');
    await submitApplication(
      api.writer,
      keyStore,
      write(applicant, 'POST /v1/me/applications/{applicationId}/submit'),
      id,
      NOW,
    );
    return { applicant, id, transcriptId, englishTestId, identityDocumentId };
  }

  async function finding(
    who: FakePerson,
    tenantId: string,
    applicationId: string,
    body: {
      checkCode: string;
      finding: 'met' | 'not_met' | 'borderline' | 'foreign_credential';
      method: 'document' | 'video_call' | 'post';
      documentId?: string | null;
    },
  ) {
    const full = { ...body, documentId: body.documentId ?? null };
    return recordEligibilityCheck(
      api.writer,
      { caller: await callerOf(who), tenantId, idempotency: idem(CHECKS, full) },
      applicationId,
      full,
    );
  }

  async function evaluate(
    who: FakePerson,
    tenantId: string,
    applicationId: string,
    key?: IdempotencyRequest,
  ) {
    return evaluateEligibility(
      api.writer,
      { caller: await callerOf(who), tenantId, idempotency: key ?? idem(EVALUATE) },
      applicationId,
    );
  }

  beforeAll(async () => {
    api = createTestClients('app_api', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    worker = createTestClients('app_worker', DB);
    seeded = await seedOperator(DB, api, keyStore);
    privacyOfficer = await hqHolder('privacy_officer');
    directorB = await hqHolder('franchise_director');
    directorC = await hqHolder('franchise_director');
    officer = await hqHolder('admissions_officer');
    officerB = await hqHolder('admissions_officer');
    officerC = await hqHolder('admissions_officer');

    authorizationXp = randomUUID();
    const sync = await connect('app_refdata_sync', DB);
    try {
      await sync.query('BEGIN');
      await sync.query(
        `INSERT INTO ref.countries (code, name, default_currency, default_timezone)
         VALUES ('XP', 'Example Country XP', 'XTS', 'UTC') ON CONFLICT DO NOTHING`,
      );
      await sync.query(
        `INSERT INTO compliance.country_policies (id, country_code, version_no, launch_status,
           residency_rule, effective_from, approved_by, approval_ref, legal_review, signoffs)
         VALUES ($1, 'XP', 1, 'approved', 'none', '2020-01-01', 'test_fixture', 'fixture',
                 $2::jsonb, $3::jsonb)`,
        [randomUUID(), review(), signoffs()],
      );
      await sync.query(
        `INSERT INTO compliance.program_authorizations (id, program_version_id, country_code,
           delivery_mode, awarding_body, qualification_level, recognition_notes, valid_from,
           approved_by, approval_ref, signoffs)
         VALUES ($1, $2, 'XP', 'online', $3, 'ce', 'Example note', '2020-01-01T00:00:00Z',
                 'test_fixture', 'fixture', $4::jsonb)`,
        [authorizationXp, PROGRAM_VERSION, AWARDING_BODY, signoffs()],
      );
      await sync.query(
        `INSERT INTO compliance.program_authorization_locations
           (program_authorization_id, location_type, location_ref) VALUES ($1, 'online', '*')`,
        [authorizationXp],
      );
      const otherAuthorization = randomUUID();
      await sync.query(
        `INSERT INTO compliance.program_authorizations (id, program_version_id, country_code,
           delivery_mode, awarding_body, qualification_level, recognition_notes, valid_from,
           approved_by, approval_ref, signoffs)
         VALUES ($1, $2, 'XP', 'online', $3, 'ce', 'Example note', '2020-01-01T00:00:00Z',
                 'test_fixture', 'fixture', $4::jsonb)`,
        [otherAuthorization, OTHER_VERSION, AWARDING_BODY, signoffs()],
      );
      await sync.query(
        `INSERT INTO compliance.program_authorization_locations
           (program_authorization_id, location_type, location_ref) VALUES ($1, 'online', '*')`,
        [otherAuthorization],
      );
      await sync.query('COMMIT');
    } catch (error) {
      await sync.query('ROLLBACK');
      throw error;
    } finally {
      await sync.end();
    }

    franchiseA = await newFranchise('XP');
    franchiseB = await newFranchise('XP');
    counsellorA = await counsellor(franchiseA, 'counsellor-a');
    counsellorB = await counsellor(franchiseB, 'counsellor-b');

    const registrar = { personId: randomUUID(), tenantIds: [HQ_TENANT_ID] };
    const structure = () => ({ caller: registrar, idempotency: idem('POST /v1/test') });
    const calendar = await createCalendar(api.writer, structure(), {
      code: `CAL-${randomUUID().slice(0, 8).toUpperCase()}`,
      name: 'Example calendar',
    });
    const session = await createSession(api.writer, structure(), calendar.value.id, {
      sessionType: 'term',
      code: 'T2099A',
      name: 'Example term 2099',
      startsOn: '2099-09-01',
      endsOn: '2099-12-31',
      timezone: 'UTC',
    });
    const intake = await createIntake(api.writer, structure(), {
      programVersionId: PROGRAM_VERSION,
      sessionId: session.value.id,
      applicationDeadline: '2099-08-01T00:00:00Z',
    });
    intakeId = intake.value.id;
    const otherIntake = await createIntake(api.writer, structure(), {
      programVersionId: OTHER_VERSION,
      sessionId: session.value.id,
      applicationDeadline: '2099-08-01T00:00:00Z',
    });
    otherIntakeId = otherIntake.value.id;
  }, 240_000);

  afterAll(async () => {
    await Promise.all([api?.close(), sealer?.close(), worker?.close()]);
  });

  // -------------------------------------------------------------------------
  // Offer helpers
  // -------------------------------------------------------------------------

  const DECIDE_APP = 'POST /v1/tenants/:tenantId/applications/:applicationId/decisions';
  const ISSUE = 'POST /v1/tenants/:tenantId/applications/:applicationId/offers';
  const WITHDRAW =
    'POST /v1/tenants/:tenantId/applications/:applicationId/offers/:offerId/withdrawal';
  const CONDITION =
    'POST /v1/tenants/:tenantId/applications/:applicationId/offers/:offerId/conditions/:conditionId/decision';
  const RESPOND = 'POST /v1/me/applications/:applicationId/offers/:offerId/response';
  const APPEAL = 'POST /v1/me/applications/:applicationId/appeals';
  const DECIDE_APPEAL = 'POST /v1/decision-appeals/:appealId/decision';

  async function counsellorWrite(
    who: FakePerson,
    route: string,
    body: unknown = {},
    tenantId = franchiseA,
  ) {
    return { caller: await callerOf(who), tenantId, idempotency: idem(route, body) };
  }

  async function confirmIdentity(app: Submitted, who: FakePerson = officer): Promise<void> {
    await confirmApplicantIdentity(
      api.writer,
      { caller: await callerOf(who), idempotency: idem(CONFIRM) },
      app.id,
      { method: 'video_call', result: 'confirmed', reasonCode: null, documentId: null },
    );
  }

  /** A submitted application the rule found eligible, its identity confirmed by `officer`. */
  async function offerable(
    label: string,
    tenantId = franchiseA,
    who: FakePerson = counsellorA,
  ): Promise<Submitted> {
    const app = await submitted(label, tenantId);
    await finding(who, tenantId, app.id, {
      checkCode: 'academic_entry',
      finding: 'met',
      method: 'document',
      documentId: app.transcriptId,
    });
    await finding(who, tenantId, app.id, {
      checkCode: 'english_level',
      finding: 'met',
      method: 'video_call',
    });
    expect((await evaluate(who, tenantId, app.id)).eligibility.outcome).toBe('eligible');
    await confirmIdentity(app);
    return app;
  }

  async function issue(
    app: Submitted,
    body: { responseDays: number; conditions: ('final_transcript' | 'english_test_result')[] } = {
      responseDays: 14,
      conditions: [],
    },
  ) {
    return issueOffer(api.writer, await counsellorWrite(counsellorA, ISSUE, body), app.id, body);
  }

  async function issueIn(app: Submitted, tenantId: string, who: FakePerson) {
    const body = { responseDays: 14, conditions: [] };
    return issueOffer(api.writer, await counsellorWrite(who, ISSUE, body, tenantId), app.id, body);
  }

  function respond(
    app: Submitted,
    offerId: string,
    response: 'accept' | 'decline',
    key?: IdempotencyRequest,
  ) {
    const body = { response };
    return respondToOffer(
      api.writer,
      { caller: { personId: app.applicant.personId }, idempotency: key ?? idem(RESPOND, body) },
      app.id,
      offerId,
      body,
    );
  }

  async function decideApp(
    app: Submitted,
    body:
      | { toStatus: 'under_review'; reasonCode: null }
      | { toStatus: 'waitlisted'; reasonCode: 'cohort_full' }
      | {
          toStatus: 'rejected';
          reasonCode: 'not_eligible' | 'cohort_full' | 'offer_not_taken_up';
        },
    who: FakePerson = counsellorA,
  ) {
    return decideApplication(
      api.writer,
      await counsellorWrite(who, DECIDE_APP, body),
      app.id,
      body,
    );
  }

  async function noticeKinds(applicationId: string): Promise<string[]> {
    return asTableOwner(['admissions.applicant_notices'], async (client) => {
      const { rows } = await client.query<{ kind: string }>(
        `SELECT kind FROM admissions.applicant_notices WHERE application_id = $1
          ORDER BY created_at, id`,
        [applicationId],
      );
      return rows.map((row) => row.kind);
    });
  }

  async function offerTimeline(offerId: string): Promise<string[]> {
    return asTableOwner(['admissions.status_history'], async (client) => {
      const { rows } = await client.query<{ to_status: string; actor_type: string }>(
        `SELECT to_status, actor_type FROM admissions.status_history
          WHERE entity_type = 'admissions.offer' AND entity_id = $1
          ORDER BY effective_at, created_at, id`,
        [offerId],
      );
      return rows.map((row) => `${row.to_status}:${row.actor_type}`);
    });
  }

  async function auditCount(tenantId: string, applicationId: string, action: string) {
    const { rows } = await sealer.writerPool.query(
      `SELECT 1 FROM audit.events WHERE tenant_id = $1 AND target_id = $2 AND action = $3`,
      [tenantId, applicationId, action],
    );
    return rows.length;
  }

  // -------------------------------------------------------------------------
  // Offers (CMS-ADM-04)
  // -------------------------------------------------------------------------

  describe('offers only to eligible, identity-confirmed applicants (CMS-ADM-04, Decisions 51)', () => {
    it('refuses an offer before eligibility and identity are settled, then issues a conditional one', async () => {
      const app = await submitted('offer-blocked');
      expect(await problemOf(issue(app))).toEqual({
        status: 409,
        code: 'admissions.offer_blocked',
      });
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'academic_entry',
        finding: 'met',
        method: 'document',
        documentId: app.transcriptId,
      });
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'english_level',
        finding: 'met',
        method: 'post',
      });
      await evaluate(counsellorA, franchiseA, app.id);
      // Eligible, identity still unconfirmed: no offer (Decisions 51).
      expect(await problemOf(issue(app))).toEqual({
        status: 409,
        code: 'admissions.offer_blocked',
      });
      await confirmIdentity(app);
      const issued = await issue(app, { responseDays: 21, conditions: ['final_transcript'] });
      expect(issued.view.applicationStatus).toBe('offer_made');
      expect(issued.view.offers).toEqual([
        expect.objectContaining({
          kind: 'conditional',
          status: 'issued',
          issuedBy: counsellorA.personId,
          programAuthorizationId: authorizationXp,
          conditions: [expect.objectContaining({ code: 'final_transcript', status: 'pending' })],
        }),
      ]);
      const offer = issued.view.offers[0]!;
      expect(new Date(offer.expiresAt).getTime() - new Date(offer.issuedAt).getTime()).toBe(
        21 * 24 * 60 * 60 * 1000,
      );
      expect(issued.view.allowedActions).toEqual([
        'withdraw_offer',
        'decide_condition',
        'request_condition_waiver',
      ]);
      // A second live offer is refused.
      expect(await problemOf(issue(app))).toEqual({ status: 409, code: 'admissions.offer_live' });
      expect(await offerTimeline(offer.id)).toEqual(['issued:person']);
      expect(await noticeKinds(app.id)).toEqual(['offer_issued']);
      expect(await auditCount(franchiseA, app.id, 'admissions.offer.issued')).toBe(1);
    });

    it('lets only the counsellor of the handling tenant issue, never on their own application', async () => {
      // A counsellor who applies to their own franchise decides nothing on it.
      const selfCounsellor = await counsellor(franchiseA, 'self-counsellor');
      const own = await submitted('own', franchiseA, PROGRAM_VERSION, selfCounsellor);
      expect(
        await problemOf(
          decideApp(own, { toStatus: 'waitlisted', reasonCode: 'cohort_full' }, selfCounsellor),
        ),
      ).toEqual({ status: 403, code: 'admissions.offer_self_decision' });
      const app = await offerable('offer-other-tenant');
      const body = { responseDays: 14, conditions: [] };
      // Another franchise's counsellor: not found (TEN-01).
      expect(
        await problemOf(
          issueOffer(
            api.writer,
            {
              caller: await callerOf(counsellorB),
              tenantId: franchiseB,
              idempotency: idem(ISSUE, body),
            },
            app.id,
            body,
          ),
        ),
      ).toEqual({ status: 404, code: undefined });
      // The database's wall, past the route: an HQ officer is no counsellor.
      const direct = await failureOf(
        as(
          officer,
          sql`SELECT admissions.issue_offer(${app.id}::uuid, ARRAY[]::text[], 14,
                                                     ${authorizationXp}::uuid)`,
        ),
      );
      expect(direct.message).toMatch(/admissions\.(permission_denied|application_not_found)/);
    });

    it('refuses the gate is bypassed: an offer without an authorization fails in the database', async () => {
      const app = await offerable('offer-no-gate');
      const direct = await failureOf(
        as(
          counsellorA,
          sql`SELECT admissions.issue_offer(${app.id}::uuid, ARRAY[]::text[], 14, NULL)`,
        ),
      );
      expect(direct.message).toContain('admissions.gate_required');
    });
  });

  describe('the applicant answers their offer (CMS-ADM-04, CMS-ADM-05, Decisions 50)', () => {
    it('accepts once: the same key answers the first result, another key is refused', async () => {
      const app = await offerable('accept');
      const offerId = (await issue(app)).view.offers[0]!.id;
      const key = idem(RESPOND, { response: 'accept' });
      const first = await respond(app, offerId, 'accept', key);
      expect(first.outcome.replayed).toBe(false);
      expect(first.view.applicationStatus).toBe('accepted');
      expect(first.view.offers[0]).toMatchObject({ status: 'accepted' });
      expect(first.view.allowedActions).toEqual([]);
      const again = await respond(app, offerId, 'accept', key);
      expect(again.outcome.replayed).toBe(true);
      expect(again.outcome.result.resourceId).toBe(first.outcome.result.resourceId);
      expect(await problemOf(respond(app, offerId, 'accept'))).toEqual({
        status: 409,
        code: 'admissions.offer_not_open',
      });
      expect(await offerTimeline(offerId)).toEqual(['issued:person', 'accepted:person']);
      expect(await noticeKinds(app.id)).toEqual(['offer_issued', 'offer_accepted']);
      expect(await auditCount(HQ_TENANT_ID, app.id, 'admissions.offer.accepted')).toBe(1);
      // The acceptance kept the gate's authorization.
      const staff = await readTenantOffers(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        app.id,
      );
      expect(staff.offers[0]!.acceptedAuthorizationId).toBe(authorizationXp);
    });

    it('answers 404 to anyone but the applicant, staff included', async () => {
      const app = await offerable('accept-other');
      const offerId = (await issue(app)).view.offers[0]!.id;
      const stranger = await registerFakePerson(api, keyStore, fakeEmail('stranger'));
      const body = { response: 'accept' as const };
      expect(
        await problemOf(
          respondToOffer(
            api.writer,
            { caller: { personId: stranger.personId }, idempotency: idem(RESPOND, body) },
            app.id,
            offerId,
            body,
          ),
        ),
      ).toEqual({ status: 404, code: undefined });
      const direct = await failureOf(
        as(
          counsellorA,
          sql`SELECT admissions.respond_to_offer(${offerId}::uuid, true,
                                                              ${authorizationXp}::uuid)`,
        ),
      );
      expect(direct.message).toContain('admissions.offer_not_found');
    });

    it('a decline is final and closes the intake to a new application', async () => {
      const app = await offerable('decline');
      const offerId = (await issue(app)).view.offers[0]!.id;
      const declined = await respond(app, offerId, 'decline');
      expect(declined.view.applicationStatus).toBe('declined');
      expect(declined.view.offers[0]).toMatchObject({ status: 'declined' });
      // A declined application cannot be reopened.
      expect(
        await problemOf(decideApp(app, { toStatus: 'under_review', reasonCode: null })),
      ).toEqual({
        status: 409,
        code: 'admissions.application_status_invalid',
      });
      expect(await problemOf(issue(app))).toEqual({
        status: 409,
        code: 'admissions.application_not_open',
      });
      // The same intake refuses a new application (Decisions 50).
      const body = { catalogEntryId: await publishedEntry(franchiseA) };
      expect(
        await problemOf(
          createApplication(
            api.writer,
            keyStore,
            write(app.applicant, 'POST /v1/me/applications', body),
            body,
            NOW,
          ),
        ),
      ).toEqual({ status: 409, code: 'admissions.application_intake_declined' });
      expect(await noticeKinds(app.id)).toEqual(['offer_issued', 'offer_declined']);
    });

    it('expires an unanswered offer in the worker; it can no longer be accepted', async () => {
      const app = await offerable('expire');
      const offerId = (await issue(app)).view.offers[0]!.id;
      await asTableOwner(['admissions.offers'], (client) =>
        client.query(
          `UPDATE admissions.offers SET issued_at = now() - interval '15 days',
                  expires_at = now() - interval '1 day' WHERE id = $1`,
          [offerId],
        ),
      );
      expect(await expireOffers(worker.writer)).toBeGreaterThanOrEqual(1);
      expect(await problemOf(respond(app, offerId, 'accept'))).toEqual({
        status: 409,
        code: 'admissions.offer_not_open',
      });
      expect(await offerTimeline(offerId)).toEqual(['issued:person', 'expired:system']);
      expect(await noticeKinds(app.id)).toEqual(['offer_issued', 'offer_expired']);
      expect(await auditCount(HQ_TENANT_ID, app.id, 'admissions.offer.expired')).toBe(1);
      // Running again expires nothing more.
      expect(await expireOffers(worker.writer)).toBe(0);
      // The counsellor may now reject it as not taken up.
      const rejected = await decideApp(app, {
        toStatus: 'rejected',
        reasonCode: 'offer_not_taken_up',
      });
      expect(rejected.view.applicationStatus).toBe('rejected');
    });
  });

  describe('counsellor powers: withdraw, waitlist, conditions (owner decision 2026-12-21)', () => {
    it('withdraws an issued offer with a reason, then may offer again', async () => {
      const app = await offerable('withdraw');
      const offerId = (await issue(app)).view.offers[0]!.id;
      const body = { reasonCode: 'issued_in_error' as const };
      const withdrawn = await withdrawOffer(
        api.writer,
        await counsellorWrite(counsellorA, WITHDRAW, body),
        app.id,
        offerId,
        body,
      );
      expect(withdrawn.view.offers[0]).toMatchObject({
        status: 'withdrawn',
        withdrawalReasonCode: 'issued_in_error',
        decidedBy: counsellorA.personId,
      });
      expect(withdrawn.view.applicationStatus).toBe('offer_made');
      expect(await problemOf(respond(app, offerId, 'accept'))).toEqual({
        status: 409,
        code: 'admissions.offer_not_open',
      });
      const again = await issue(app);
      expect(again.view.offers.map((offer) => offer.status)).toEqual(['withdrawn', 'issued']);
      expect(await noticeKinds(app.id)).toEqual([
        'offer_issued',
        'offer_withdrawn',
        'offer_issued',
      ]);
      expect(await auditCount(franchiseA, app.id, 'admissions.offer.withdrawn')).toBe(1);
    });

    it('waitlists by staff only, with a reason; the applicant has no way to waitlist themself', async () => {
      const app = await submitted('waitlist');
      const listed = await decideApp(app, { toStatus: 'waitlisted', reasonCode: 'cohort_full' });
      expect(listed.view.applicationStatus).toBe('waitlisted');
      expect(listed.view.decisions).toEqual([
        expect.objectContaining({
          fromStatus: 'submitted',
          toStatus: 'waitlisted',
          reasonCode: 'cohort_full',
          decidedBy: counsellorA.personId,
        }),
      ]);
      expect(await noticeKinds(app.id)).toEqual(['application_waitlisted']);
      expect(await auditCount(franchiseA, app.id, 'admissions.application.waitlisted')).toBe(1);
      // The applicant's own update path takes no staff step (Decisions 17).
      const own = await failureOf(
        withTransactionContext(
          api.writer,
          { tenantIds: [], personId: app.applicant.personId, scopeAll: false },
          (tx) =>
            tx.execute(sql`UPDATE admissions.applications SET status = 'under_review'
                            WHERE id = ${app.id}::uuid`),
        ),
      );
      expect(own.message).toContain('admissions.application_status_invalid');
      const own2 = await failureOf(
        withTransactionContext(
          api.writer,
          { tenantIds: [], personId: app.applicant.personId, scopeAll: false },
          (tx) =>
            tx.execute(sql`SELECT admissions.decide_application(${app.id}::uuid, 'waitlisted',
                                                               'cohort_full')`),
        ),
      );
      expect(own2.message).toMatch(/admissions\.application_not_found/);
      // Off the waitlist again, back to review (no reason sent: the server sets it).
      const back = await decideApp(app, { toStatus: 'under_review', reasonCode: null });
      expect(back.view.decisions.at(-1)).toMatchObject({
        toStatus: 'under_review',
        reasonCode: 'removed_from_waitlist',
      });
      // A waitlisting reason must be one of the list.
      const wrong = await failureOf(
        as(
          counsellorA,
          sql`SELECT admissions.decide_application(${app.id}::uuid, 'waitlisted',
                                                                'not_eligible')`,
        ),
      );
      expect(wrong.message).toContain('admissions.decision_reason_invalid');
    });

    it('decides a condition of an accepted conditional offer by video call', async () => {
      const app = await offerable('condition');
      const issued = await issue(app, { responseDays: 14, conditions: ['final_transcript'] });
      const offer = issued.view.offers[0]!;
      await respond(app, offer.id, 'accept');
      const body = { status: 'met' as const, method: 'video_call' as const, documentId: null };
      const done = await decideOfferCondition(
        api.writer,
        await counsellorWrite(counsellorA, CONDITION, body),
        app.id,
        offer.id,
        offer.conditions[0]!.id,
        body,
      );
      expect(done.view.offers[0]!.conditions[0]).toMatchObject({
        status: 'met',
        method: 'video_call',
        decidedBy: counsellorA.personId,
      });
      expect(
        await problemOf(
          decideOfferCondition(
            api.writer,
            await counsellorWrite(counsellorA, CONDITION, body),
            app.id,
            offer.id,
            offer.conditions[0]!.id,
            body,
          ),
        ),
      ).toEqual({ status: 409, code: 'admissions.condition_decided' });
    });

    it('a rejection for not_eligible must match the record', async () => {
      const app = await offerable('reject-mismatch');
      expect(
        await problemOf(decideApp(app, { toStatus: 'rejected', reasonCode: 'not_eligible' })),
      ).toEqual({
        status: 422,
        code: 'admissions.decision_reason_invalid',
      });
    });
  });

  describe('an accepted offer whose condition fails', () => {
    it('is withdrawn by the counsellor and the application rejected, appealable', async () => {
      const app = await offerable('condition-failed');
      const issued = await issue(app, { responseDays: 14, conditions: ['english_test_result'] });
      const offer = issued.view.offers[0]!;
      await respond(app, offer.id, 'accept');
      const withdraw = { reasonCode: 'conditions_cannot_be_met' as const };
      // Not while every condition is pending or met.
      expect(
        await problemOf(
          withdrawOffer(
            api.writer,
            await counsellorWrite(counsellorA, WITHDRAW, withdraw),
            app.id,
            offer.id,
            withdraw,
          ),
        ),
      ).toEqual({ status: 409, code: 'admissions.offer_not_open' });
      const failed = { status: 'failed' as const, method: 'post' as const, documentId: null };
      const decided = await decideOfferCondition(
        api.writer,
        await counsellorWrite(counsellorA, CONDITION, failed),
        app.id,
        offer.id,
        offer.conditions[0]!.id,
        failed,
      );
      expect(decided.view.allowedActions).toEqual(['withdraw_offer']);
      const done = await withdrawOffer(
        api.writer,
        await counsellorWrite(counsellorA, WITHDRAW, withdraw),
        app.id,
        offer.id,
        withdraw,
      );
      expect(done.view.applicationStatus).toBe('rejected');
      expect(done.view.offers[0]).toMatchObject({
        status: 'withdrawn',
        withdrawalReasonCode: 'conditions_cannot_be_met',
        acceptedAuthorizationId: authorizationXp,
      });
      expect(done.view.decisions.at(-1)).toMatchObject({
        fromStatus: 'accepted',
        toStatus: 'rejected',
        reasonCode: 'conditions_not_met',
      });
      expect(await noticeKinds(app.id)).toEqual([
        'offer_issued',
        'offer_accepted',
        'condition_decided',
        'offer_withdrawn',
        'application_rejected',
      ]);
      const own = await readOwnOffers(api.reader, { personId: app.applicant.personId }, app.id);
      expect(own.allowedActions).toEqual(['appeal']);
    });
  });

  describe('the enrollment gate at the offer and the acceptance (task 16)', () => {
    it('a suspended franchise can neither offer nor have an offer accepted; nothing is written', async () => {
      // Its own franchise: the suspension below must not reach other tests.
      const franchiseG = await newFranchise('XP');
      const counsellorG = await counsellor(franchiseG, 'counsellor-gate');
      const toAccept = await offerable('gate-accept', franchiseG, counsellorG);
      const toOffer = await offerable('gate-offer', franchiseG, counsellorG);
      const offerId = (await issueIn(toAccept, franchiseG, counsellorG)).view.offers[0]!.id;
      await as(
        directorC,
        sql`SELECT core.set_tenant_status(${franchiseG}::uuid, 'suspended', 'setup_step',
                                          'Example reason text')`,
      );
      expect((await problemOf(issueIn(toOffer, franchiseG, counsellorG))).status).toBe(409);
      expect((await problemOf(respond(toAccept, offerId, 'accept'))).status).toBe(409);
      const after = await readTenantOffers(
        api.reader,
        await callerOf(counsellorG),
        franchiseG,
        toAccept.id,
      );
      expect(after.applicationStatus).toBe('offer_made');
      expect(after.offers.map((offer) => offer.status)).toEqual(['issued']);
      const untouched = await readTenantOffers(
        api.reader,
        await callerOf(counsellorG),
        franchiseG,
        toOffer.id,
      );
      expect(untouched.offers).toEqual([]);
    });
  });

  describe('cross-tenant writes', () => {
    it('another franchise cannot decide, withdraw or decide a condition (404)', async () => {
      const app = await offerable('cross-tenant');
      const offer = (await issue(app, { responseDays: 14, conditions: ['final_transcript'] })).view
        .offers[0]!;
      const decision = { toStatus: 'waitlisted' as const, reasonCode: 'cohort_full' as const };
      expect(
        await problemOf(
          decideApplication(
            api.writer,
            await counsellorWrite(counsellorB, DECIDE_APP, decision, franchiseB),
            app.id,
            decision,
          ),
        ),
      ).toEqual({ status: 404, code: undefined });
      const withdraw = { reasonCode: 'issued_in_error' as const };
      expect(
        await problemOf(
          withdrawOffer(
            api.writer,
            await counsellorWrite(counsellorB, WITHDRAW, withdraw, franchiseB),
            app.id,
            offer.id,
            withdraw,
          ),
        ),
      ).toEqual({ status: 404, code: undefined });
      const met = { status: 'met' as const, method: 'post' as const, documentId: null };
      expect(
        await problemOf(
          decideOfferCondition(
            api.writer,
            await counsellorWrite(counsellorB, CONDITION, met, franchiseB),
            app.id,
            offer.id,
            offer.conditions[0]!.id,
            met,
          ),
        ),
      ).toEqual({ status: 404, code: undefined });
      // Past the route: the database's wall answers not found too.
      const direct = await failureOf(
        as(
          counsellorB,
          sql`SELECT admissions.withdraw_offer(${offer.id}::uuid, 'issued_in_error')`,
        ),
      );
      expect(direct.message).toContain('admissions.application_not_found');
      const still = await readTenantOffers(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        app.id,
      );
      expect(still.offers[0]!.status).toBe('issued');
      expect(still.applicationStatus).toBe('offer_made');
    });
  });

  // -------------------------------------------------------------------------
  // Appeals (CMS-ADM-04, Q-16, Decisions 50)
  // -------------------------------------------------------------------------

  describe('appeals are decided by a different person (Decisions 50)', () => {
    async function rejectedNotEligible(
      label: string,
      beforeRejection?: (app: Submitted) => Promise<void>,
    ): Promise<Submitted> {
      const app = await submitted(label);
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'academic_entry',
        finding: 'not_met',
        method: 'document',
        documentId: app.transcriptId,
      });
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'english_level',
        finding: 'met',
        method: 'video_call',
      });
      expect((await evaluate(counsellorA, franchiseA, app.id)).eligibility.outcome).toBe(
        'not_eligible',
      );
      await beforeRejection?.(app);
      const rejected = await decideApp(app, { toStatus: 'rejected', reasonCode: 'not_eligible' });
      expect(rejected.view.applicationStatus).toBe('rejected');
      return app;
    }

    async function appeal(app: Submitted) {
      const body = { groundsCode: 'new_evidence' as const };
      return fileAppeal(
        api.writer,
        { caller: { personId: app.applicant.personId }, idempotency: idem(APPEAL, body) },
        app.id,
        body.groundsCode,
      );
    }

    async function decideTheAppeal(
      who: FakePerson,
      appealId: string,
      body:
        | { decision: 'uphold'; reasonCode: 'decision_error_found' }
        | { decision: 'dismiss'; reasonCode: 'decision_stands' },
    ) {
      return decideAppeal(
        api.writer,
        { caller: await callerOf(who), idempotency: idem(DECIDE_APPEAL, body) },
        appealId,
        body,
      );
    }

    it('refuses the original decider and upholds by an independent officer', async () => {
      // The officer confirms the identity before the rejection: a part in the record.
      const app = await rejectedNotEligible('appeal-upheld', (open) =>
        confirmIdentity(open, officer),
      );
      const own = await readOwnOffers(api.reader, { personId: app.applicant.personId }, app.id);
      expect(own.allowedActions).toEqual(['appeal']);
      expect(own.appealOpenUntil).not.toBeNull();
      const filed = await appeal(app);
      expect(filed.view.appeals).toEqual([
        expect.objectContaining({ groundsCode: 'new_evidence', status: 'submitted' }),
      ]);
      // Once per rejection.
      expect(await problemOf(appeal(app))).toEqual({
        status: 409,
        code: 'admissions.appeal_exists',
      });
      const appealId = filed.view.appeals[0]!.id;
      // The officer who confirmed the identity took part in the record: refused.
      expect(
        await problemOf(
          decideTheAppeal(officer, appealId, {
            decision: 'uphold',
            reasonCode: 'decision_error_found',
          }),
        ),
      ).toEqual({ status: 403, code: 'admissions.appeal_independence_required' });
      // The counsellor who rejected cannot decide it at all (no appeal code).
      const direct = await failureOf(
        as(
          counsellorA,
          sql`SELECT admissions.decide_appeal(${appealId}::uuid, true,
                                                           'decision_error_found',
                                                           ${authorizationXp}::uuid)`,
        ),
      );
      expect(direct.message).toMatch(/admissions\.(permission_denied|appeal_not_found)/);
      const queue = await listDecisionAppeals(api.reader, await callerOf(officerB), { limit: 100 });
      expect(queue.items.map((item) => item.appealId)).toContain(appealId);
      const hqView = await readHqOffers(api.reader, await callerOf(officerB), app.id);
      expect(hqView.allowedActions).toEqual(['decide_appeal']);
      // An eligibility appeal needs two different officers (owner decision
      // 2026-12-24): the first approval is recorded, nothing else changes.
      const first = await decideTheAppeal(officerB, appealId, {
        decision: 'uphold',
        reasonCode: 'decision_error_found',
      });
      expect(first.view.applicationStatus).toBe('rejected');
      expect(first.view.appeals[0]).toMatchObject({
        status: 'first_upheld',
        firstUpheldBy: officerB.personId,
        decidedBy: null,
      });
      expect(first.view.allowedActions).toEqual([]);
      expect(
        await problemOf(
          decideTheAppeal(officerB, appealId, {
            decision: 'uphold',
            reasonCode: 'decision_error_found',
          }),
        ),
      ).toEqual({ status: 403, code: 'admissions.appeal_second_officer_required' });
      const ownWhileFirst = await readOwnOffers(
        api.reader,
        { personId: app.applicant.personId },
        app.id,
      );
      expect(ownWhileFirst.appeals[0]!.status).toBe('submitted');
      expect(await auditCount(HQ_TENANT_ID, app.id, 'admissions.appeal.first_upheld')).toBe(1);
      const upheld = await decideTheAppeal(officerC, appealId, {
        decision: 'uphold',
        reasonCode: 'decision_error_found',
      });
      expect(upheld.view.applicationStatus).toBe('under_review');
      expect(upheld.view.appeals[0]).toMatchObject({
        status: 'upheld',
        outcomeReasonCode: 'decision_error_found',
        firstUpheldBy: officerB.personId,
        decidedBy: officerC.personId,
      });
      expect(upheld.view.decisions.at(-1)).toMatchObject({
        fromStatus: 'rejected',
        toStatus: 'under_review',
        reasonCode: 'appeal_upheld',
        actingTenantId: HQ_TENANT_ID,
      });
      // The not_eligible is set aside on the chain, with the gate's authorization.
      const eligibility = await readTenantEligibility(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        app.id,
      );
      expect(eligibility.outcome).toBe('appeal_upheld');
      expect(eligibility.decisions.at(-1)).toMatchObject({
        outcome: 'appeal_upheld',
        decidedBy: officerC.personId,
        programAuthorizationId: authorizationXp,
      });
      expect(eligibility.offerBlockers).toEqual([]);
      // So the counsellor may now offer.
      expect((await issue(app)).view.offers[0]).toMatchObject({ status: 'issued' });
      expect(await noticeKinds(app.id)).toEqual([
        'application_rejected',
        'appeal_received',
        'appeal_upheld',
        'offer_issued',
      ]);
      expect(await auditCount(HQ_TENANT_ID, app.id, 'admissions.appeal.upheld')).toBe(1);
      // A later appeal of the same application: both officers of this one
      // took part in the record and are refused (Decisions 50).
      const offerId = (
        await readTenantOffers(api.reader, await callerOf(counsellorA), franchiseA, app.id)
      ).offers[0]!.id;
      const withdraw = { reasonCode: 'programme_cancelled' as const };
      await withdrawOffer(
        api.writer,
        await counsellorWrite(counsellorA, WITHDRAW, withdraw),
        app.id,
        offerId,
        withdraw,
      );
      await decideApp(app, { toStatus: 'rejected', reasonCode: 'cohort_full' });
      const second = (await appeal(app)).view.appeals.at(-1)!;
      for (const earlier of [officerB, officerC]) {
        expect(
          await problemOf(
            decideTheAppeal(earlier, second.id, {
              decision: 'dismiss',
              reasonCode: 'decision_stands',
            }),
          ),
        ).toEqual({ status: 403, code: 'admissions.appeal_independence_required' });
      }
    });

    it('dismisses an appeal; a dismissed rejection is final', async () => {
      const app = await rejectedNotEligible('appeal-dismissed');
      const appealId = (await appeal(app)).view.appeals[0]!.id;
      const dismissed = await decideTheAppeal(officerB, appealId, {
        decision: 'dismiss',
        reasonCode: 'decision_stands',
      });
      expect(dismissed.view.applicationStatus).toBe('rejected');
      expect(
        await problemOf(
          decideTheAppeal(officer, appealId, {
            decision: 'dismiss',
            reasonCode: 'decision_stands',
          }),
        ),
      ).toEqual({ status: 409, code: 'admissions.appeal_decided' });
      const own = await readOwnOffers(api.reader, { personId: app.applicant.personId }, app.id);
      expect(own.allowedActions).toEqual([]);
      expect(own.appeals[0]).toMatchObject({
        status: 'dismissed',
        outcomeReasonCode: 'decision_stands',
      });
      expect(await noticeKinds(app.id)).toEqual([
        'application_rejected',
        'appeal_received',
        'appeal_dismissed',
      ]);
    });

    it('an appeal of a rejection for another reason never sets the eligibility aside', async () => {
      const app = await submitted('appeal-other-reason');
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'academic_entry',
        finding: 'not_met',
        method: 'post',
      });
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'english_level',
        finding: 'met',
        method: 'post',
      });
      await evaluate(counsellorA, franchiseA, app.id);
      await decideApp(app, { toStatus: 'rejected', reasonCode: 'cohort_full' });
      const appealId = (await appeal(app)).view.appeals[0]!.id;
      // One officer suffices: it is not an eligibility appeal.
      const upheld = await decideTheAppeal(officerB, appealId, {
        decision: 'uphold',
        reasonCode: 'decision_error_found',
      });
      expect(upheld.view.applicationStatus).toBe('under_review');
      expect(upheld.view.appeals[0]).toMatchObject({ status: 'upheld', firstUpheldBy: null });
      // The rule's not_eligible stands: still no offer (OPS-03).
      expect(upheld.view.offerBlockers).toContain('eligibility_not_positive');
      expect(await problemOf(issue(app))).toEqual({
        status: 409,
        code: 'admissions.offer_blocked',
      });
    });

    it('refuses the officer who refused the exception (the original decider)', async () => {
      const app = await submitted('appeal-exception-refuser');
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'academic_entry',
        finding: 'met',
        method: 'post',
      });
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'english_level',
        finding: 'borderline',
        method: 'post',
      });
      await evaluate(counsellorA, franchiseA, app.id);
      const request = { reasonCode: 'borderline_result' as const };
      await requestEligibilityException(
        api.writer,
        {
          caller: await callerOf(counsellorA),
          tenantId: franchiseA,
          idempotency: idem('POST /v1/test/exception-request', request),
        },
        app.id,
        request,
      );
      const refusal = {
        decision: 'refuse' as const,
        reasonCode: 'does_not_meet_criteria' as const,
      };
      await decideEligibilityException(
        api.writer,
        {
          caller: await callerOf(officerC),
          idempotency: idem('POST /v1/test/exception-decision', refusal),
        },
        app.id,
        refusal,
      );
      await decideApp(app, { toStatus: 'rejected', reasonCode: 'not_eligible' });
      const appealId = (await appeal(app)).view.appeals[0]!.id;
      expect(
        await problemOf(
          decideTheAppeal(officerC, appealId, {
            decision: 'dismiss',
            reasonCode: 'decision_stands',
          }),
        ),
      ).toEqual({ status: 403, code: 'admissions.appeal_independence_required' });
      const view = await readHqOffers(api.reader, await callerOf(officerC), app.id);
      expect(view.allowedActions).toEqual([]);
    });

    it('an upheld appeal never skips the equivalence workflow (CMS-ADM-06)', async () => {
      const app = await submitted('appeal-foreign');
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'academic_entry',
        finding: 'not_met',
        method: 'post',
      });
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'english_level',
        finding: 'met',
        method: 'post',
      });
      await evaluate(counsellorA, franchiseA, app.id);
      // A foreign credential recorded later (as the table owner: the
      // definer refuses findings after the rule decided).
      await asTableOwner(['admissions.eligibility_checks'], (client) =>
        client.query(
          `INSERT INTO admissions.eligibility_checks (application_id, rule_version_id, check_code,
             finding, method, recorded_by, recorded_for_tenant_id)
           VALUES ($1, $2, 'academic_entry', 'foreign_credential', 'post', $3, $4)`,
          [app.id, RULE_IN_FORCE, counsellorA.personId, franchiseA],
        ),
      );
      await decideApp(app, { toStatus: 'rejected', reasonCode: 'not_eligible' });
      const appealId = (await appeal(app)).view.appeals[0]!.id;
      expect(
        await problemOf(
          decideTheAppeal(officerB, appealId, {
            decision: 'uphold',
            reasonCode: 'decision_error_found',
          }),
        ),
      ).toEqual({ status: 409, code: 'admissions.equivalence_required' });
    });
  });

  // -------------------------------------------------------------------------
  // Notices (CMS-ADM-04 "confirm notifications")
  // -------------------------------------------------------------------------

  describe('applicant notices', () => {
    it('publishes each queued notice once as a core outbox event and reads it for its trigger', async () => {
      const app = await offerable('notices');
      await issue(app);
      // Earlier tests left notices too: publish everything, twice.
      const first = await publishApplicantNotices(worker.writer);
      expect(first).toBeGreaterThanOrEqual(1);
      expect(await publishApplicantNotices(worker.writer)).toBe(0);
      const notice = await asTableOwner(['admissions.applicant_notices'], async (client) => {
        const { rows } = await client.query<{ id: string; published_at: Date | null }>(
          `SELECT id::text, published_at FROM admissions.applicant_notices
            WHERE application_id = $1`,
          [app.id],
        );
        return rows[0]!;
      });
      expect(notice.published_at).not.toBeNull();
      const relay = await connect('app_outbox_relay', DB);
      try {
        const { rows } = await relay.query<{ event_type: string; payload: unknown }>(
          `SELECT event_type, payload FROM core.outbox WHERE aggregate_id = $1`,
          [notice.id],
        );
        expect(rows).toEqual([
          {
            event_type: 'admissions.applicant_notice.offer_issued',
            payload: { notice_id: notice.id },
          },
        ]);
      } finally {
        await relay.end();
      }
      const read = await withTransactionContext(
        worker.writer,
        { tenantIds: [franchiseA], personId: null, scopeAll: false },
        (tx) => readApplicantNotice(tx, notice.id),
      );
      expect(read).toEqual({
        noticeId: notice.id,
        tenantId: franchiseA,
        kind: 'offer_issued',
        personId: app.applicant.personId,
        applicationId: app.id,
        applicationNumber: expect.stringMatching(/^A\d{4}-\d{7,}$/),
      });
      // Outside the notice's tenant it is not visible.
      const outside = await withTransactionContext(
        worker.writer,
        { tenantIds: [franchiseB], personId: null, scopeAll: false },
        (tx) => readApplicantNotice(tx, notice.id),
      );
      expect(outside).toBeUndefined();
    });
  });

  describe('notification sent once (CMS-ADM-04, task 7)', () => {
    it('delivers one email and one in-app notice for a notice handled twice', async () => {
      const app = await offerable('sent-once');
      await issue(app);
      const noticeId = await asTableOwner(['admissions.applicant_notices'], async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `SELECT id::text FROM admissions.applicant_notices
            WHERE application_id = $1 AND kind = 'offer_issued'`,
          [app.id],
        );
        return rows[0]!.id;
      });
      const sent: EmailMessage[] = [];
      const jobs = notificationJobSet({
        sender: {
          provider: 'local-sink',
          send: (message: EmailMessage) => {
            sent.push(message);
            return Promise.resolve({ providerRef: `fake-${randomUUID()}` });
          },
        },
        keyStore,
        fromAddress: 'admissions@example.test',
      }).build({ db: worker.writer, pool: worker.writerPool, alert: () => undefined });
      const handler = jobs.handlers.find(
        (candidate) => candidate.jobName === 'notifications.admissions-offer-issued',
      )!;
      // The job runs on the event's tenant: the handling franchise.
      const job = { tenantId: franchiseA, sourceId: noticeId, correlationId: randomUUID() };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const row = await withTransactionContext(
          worker.writer,
          { tenantIds: [franchiseA], personId: null, scopeAll: false },
          (tx) => handler.load(tx, noticeId),
        );
        expect(row).not.toBeNull();
        await handler.afterCommit!(row as TenantSourceRow, job as TenantJobData);
      }
      expect(sent).toHaveLength(1);
      expect(sent[0]!.to).toBe(app.applicant.email);
      expect(sent[0]!.text).toContain('offer of a place');
      const notices = await asTableOwner(['notifications.in_app_notices'], async (client) => {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM notifications.in_app_notices WHERE person_id = $1`,
          [app.applicant.personId],
        );
        return rows[0]!.n;
      });
      expect(notices).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // Condition waivers (task 27b; Decisions 55; owner decision 2026-12-24)
  // -------------------------------------------------------------------------

  describe('offer condition waivers (M1-27b, two different HQ officers)', () => {
    const WAIVER_REQUEST =
      'POST /v1/tenants/:tenantId/applications/:applicationId/offers/:offerId/conditions/:conditionId/waiver-requests';
    const WAIVER_DECIDE = 'POST /v1/condition-waivers/:waiverId/decision';

    async function requestWaiver(
      app: Submitted,
      offerId: string,
      conditionId: string,
      who: FakePerson = counsellorA,
      tenantId = franchiseA,
    ) {
      const body = { reasonCode: 'equivalent_evidence_held' as const };
      return requestConditionWaiver(
        api.writer,
        await counsellorWrite(who, WAIVER_REQUEST, body, tenantId),
        app.id,
        offerId,
        conditionId,
        body,
      );
    }

    async function decideWaiver(
      who: FakePerson,
      waiverId: string,
      decision: 'approve' | 'refuse',
      key?: IdempotencyRequest,
    ) {
      const body =
        decision === 'approve'
          ? { decision, reasonCode: 'equivalent_evidence_accepted' as const }
          : { decision, reasonCode: 'insufficient_evidence' as const };
      return decideConditionWaiver(
        api.writer,
        { caller: await callerOf(who), idempotency: key ?? idem(WAIVER_DECIDE, body) },
        waiverId,
        body,
      );
    }

    /** An accepted conditional offer with one pending condition. */
    async function acceptedConditional(label: string) {
      const app = await offerable(label);
      const issued = await issue(app, { responseDays: 14, conditions: ['final_transcript'] });
      const offer = issued.view.offers[0]!;
      await respond(app, offer.id, 'accept');
      return { app, offer, conditionId: offer.conditions[0]!.id };
    }

    async function waiverSteps(conditionId: string): Promise<string[]> {
      return asTableOwner(['admissions.condition_waiver_decisions'], async (client) => {
        const { rows } = await client.query<{ step: string }>(
          `SELECT step FROM admissions.condition_waiver_decisions WHERE condition_id = $1
            ORDER BY sequence_no`,
          [conditionId],
        );
        return rows.map((row) => row.step);
      });
    }

    it('stays pending after one approval and is completed by a second, different officer', async () => {
      const { app, offer, conditionId } = await acceptedConditional('waiver-two-officers');
      const requested = await requestWaiver(app, offer.id, conditionId);
      const waiver = requested.view.conditionWaivers[0]!;
      expect(waiver).toMatchObject({
        offerId: offer.id,
        conditionId,
        conditionCode: 'final_transcript',
        status: 'requested',
        requestReasonCode: 'equivalent_evidence_held',
        requestedBy: counsellorA.personId,
        firstApprovedBy: null,
        decidedBy: null,
      });
      // One waiver per condition; the counsellor never decides one.
      expect(requested.view.allowedActions).not.toContain('request_condition_waiver');
      expect(requested.view.allowedActions).not.toContain('decide_condition_waiver');
      expect(await problemOf(requestWaiver(app, offer.id, conditionId))).toEqual({
        status: 409,
        code: 'admissions.waiver_exists',
      });

      // The HQ queue lists it.
      const queue = await listConditionWaivers(api.reader, await callerOf(officer), {
        limit: 100,
      });
      expect(queue.items.map((item) => item.waiverId)).toContain(waiver.id);

      const first = await decideWaiver(officer, waiver.id, 'approve');
      expect(first.view.conditionWaivers[0]).toMatchObject({
        status: 'first_approved',
        firstApprovedBy: officer.personId,
        firstApprovalReasonCode: 'equivalent_evidence_accepted',
        decidedBy: null,
      });
      // One approval: still pending, no student-making change.
      expect(first.view.offers[0]!.conditions[0]).toMatchObject({ status: 'pending' });
      expect(first.view.allowedActions).not.toContain('decide_condition_waiver');
      // The same person cannot give both approvals, nor refuse after approving.
      expect(await problemOf(decideWaiver(officer, waiver.id, 'approve'))).toEqual({
        status: 403,
        code: 'admissions.waiver_second_approver_required',
      });
      expect(await problemOf(decideWaiver(officer, waiver.id, 'refuse'))).toEqual({
        status: 403,
        code: 'admissions.waiver_second_approver_required',
      });

      const key = idem(WAIVER_DECIDE, {
        decision: 'approve',
        reasonCode: 'equivalent_evidence_accepted',
      });
      const approved = await decideWaiver(officerB, waiver.id, 'approve', key);
      expect(approved.view.conditionWaivers[0]).toMatchObject({
        status: 'approved',
        firstApprovedBy: officer.personId,
        decidedBy: officerB.personId,
        outcomeReasonCode: 'equivalent_evidence_accepted',
        programAuthorizationId: authorizationXp,
      });
      expect(approved.view.offers[0]!.conditions[0]).toMatchObject({
        status: 'waived',
        method: 'waiver',
        documentId: null,
        decidedBy: officerB.personId,
      });
      // A retried approval with the same key answers the first result; with
      // another key it is refused; no second waiver step either way.
      const replayed = await decideWaiver(officerB, waiver.id, 'approve', key);
      expect(replayed.outcome.replayed).toBe(true);
      expect(await problemOf(decideWaiver(officerC, waiver.id, 'approve'))).toEqual({
        status: 409,
        code: 'admissions.waiver_decided',
      });
      expect(await waiverSteps(conditionId)).toEqual(['requested', 'first_approval', 'approved']);
      // Decided waivers leave the queue.
      const after = await listConditionWaivers(api.reader, await callerOf(officer), {
        limit: 100,
      });
      expect(after.items.map((item) => item.waiverId)).not.toContain(waiver.id);

      // The applicant reads the waived condition, never the waiver itself.
      const own = await readOwnOffers(api.reader, { personId: app.applicant.personId }, app.id);
      expect(own.offers[0]!.conditions[0]).toMatchObject({ status: 'waived', method: 'waiver' });
      expect(own).not.toHaveProperty('conditionWaivers');
      expect(
        await as(
          app.applicant,
          sql`SELECT count(*)::int AS n FROM admissions.condition_waiver_decisions`,
        ),
      ).toEqual([{ n: 0 }]);
      // The applicant hears about the decided condition once.
      expect((await noticeKinds(app.id)).filter((kind) => kind === 'condition_decided')).toEqual([
        'condition_decided',
      ]);

      // One audit event per step, codes only.
      expect(await auditCount(franchiseA, waiver.id, 'admissions.condition_waiver.requested')).toBe(
        1,
      );
      expect(
        await auditCount(HQ_TENANT_ID, waiver.id, 'admissions.condition_waiver.first_approved'),
      ).toBe(1);
      expect(
        await auditCount(HQ_TENANT_ID, waiver.id, 'admissions.condition_waiver.approved'),
      ).toBe(1);
      const { rows } = await sealer.writerPool.query<{
        reason_code: string;
        details: unknown;
        target_type: string;
      }>(
        `SELECT reason_code, details, target_type FROM audit.events
          WHERE target_id = $1 AND action LIKE 'admissions.condition_waiver.%'`,
        [waiver.id],
      );
      expect(rows.map((row) => row.reason_code).sort()).toEqual([
        'equivalent_evidence_accepted',
        'equivalent_evidence_accepted',
        'equivalent_evidence_held',
      ]);
      // The waiver is the target: it names the offer and the condition.
      expect(
        rows.every(
          (row) => row.details === null && row.target_type === 'admissions.condition_waiver',
        ),
      ).toBe(true);
    });

    it('a waived last condition creates the student like a met one (task 28)', async () => {
      const { app, offer, conditionId } = await acceptedConditional('waiver-enrol');
      const enrollments = async () =>
        asTableOwner(['sis.program_enrollments'], async (client) => {
          const { rows } = await client.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM sis.program_enrollments WHERE application_id = $1`,
            [app.id],
          );
          return rows[0]!.n;
        });
      const waiverId = (await requestWaiver(app, offer.id, conditionId)).view.conditionWaivers[0]!
        .id;
      // One approval: the condition still waits, no enrollment.
      await decideWaiver(officer, waiverId, 'approve');
      expect(await enrollments()).toBe(0);
      // The suite's fake applicants share one identity, so the duplicate-person
      // match (task 25) flags them; an HQ officer keeps them separate (the
      // flag's guard is lifted for the fixture write, as in the student suite).
      await asTableOwner(
        ['admissions.duplicate_person_flags', 'admissions.duplicate_person_events'],
        async (client) => {
          await client.query('ALTER TABLE admissions.duplicate_person_flags DISABLE TRIGGER USER');
          await client.query(
            `UPDATE admissions.duplicate_person_flags
                SET status = 'kept_separate', decided_by = $2, decided_at = now()
              WHERE $1 IN (person_id, other_person_id) AND status <> 'kept_separate'`,
            [app.applicant.personId, officerC.personId],
          );
          await client.query('ALTER TABLE admissions.duplicate_person_flags ENABLE TRIGGER USER');
        },
      );
      // The second approval enrolls at once (the API's step, not the sweep).
      await decideWaiver(officerB, waiverId, 'approve');
      expect(await enrollments()).toBe(1);
      // The sweep's step finds that enrollment again and creates nothing.
      const again = await enrollAcceptedApplication(
        worker.writer,
        {
          context: { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
          actor: { type: 'system', id: null },
        },
        app.id,
        {
          tenantId: franchiseA,
          programVersionId: PROGRAM_VERSION,
          countryCode: 'XP',
          deliveryMode: 'online',
        },
      );
      expect(again).toMatchObject({ kind: 'enrolled', created: false, studentCreated: false });
    });

    it('refuses the requester, the counsellor, the applicant and another franchise; a refusal is final', async () => {
      const { app, offer, conditionId } = await acceptedConditional('waiver-refusals');
      // Another franchise's counsellor cannot even see the condition.
      expect(
        (await problemOf(requestWaiver(app, offer.id, conditionId, counsellorB, franchiseB)))
          .status,
      ).toBe(404);
      // The role catalog keeps counsellors and HQ admissions officers apart
      // (a role conflict), so a requester who is also an HQ officer cannot be
      // set up through grants: the request is written as the table owner, as
      // if the officer had made it, to test the database's own wall.
      const waiverId = randomUUID();
      await asTableOwner(['admissions.condition_waiver_decisions'], (client) =>
        client.query(
          `INSERT INTO admissions.condition_waiver_decisions (id, condition_id, application_id,
             sequence_no, step, reason_code, decided_by, acting_tenant_id)
           VALUES ($1, $2, $3, 1, 'requested', 'issued_in_error', $4, $5)`,
          [waiverId, conditionId, app.id, officer.personId, franchiseA],
        ),
      );
      expect(await problemOf(decideWaiver(officer, waiverId, 'approve'))).toEqual({
        status: 403,
        code: 'admissions.waiver_self_decision',
      });
      // The counsellor, another franchise and the applicant are not HQ: not found.
      expect((await problemOf(decideWaiver(counsellorA, waiverId, 'approve'))).status).toBe(404);
      expect((await problemOf(decideWaiver(counsellorB, waiverId, 'approve'))).status).toBe(404);
      expect((await problemOf(decideWaiver(app.applicant, waiverId, 'approve'))).status).toBe(404);
      // In the database too, whatever the route: the counsellor holds no HQ code.
      const viaDatabase = await failureOf(
        as(
          counsellorA,
          sql`SELECT admissions.decide_condition_waiver(${waiverId}::uuid, true,
                 'equivalent_evidence_accepted', ${authorizationXp}::uuid)`,
        ),
      );
      expect(viaDatabase.message).toContain('admissions.waiver_not_found');
      // No path writes the waiver method or a waiver step directly.
      const method = await failureOf(
        as(
          counsellorA,
          sql`SELECT admissions.decide_offer_condition(${conditionId}::uuid, 'met', 'waiver', NULL)`,
        ),
      );
      expect(method.message).toContain('admissions.condition_invalid');
      const insert = await failureOf(
        as(
          officer,
          sql`INSERT INTO admissions.condition_waiver_decisions (condition_id, application_id,
                sequence_no, step, reason_code, decided_by, acting_tenant_id)
              VALUES (${conditionId}::uuid, ${app.id}::uuid, 2, 'first_approval',
                      'condition_not_required', ${officer.personId}::uuid, ${HQ_TENANT_ID}::uuid)`,
        ),
      );
      expect(insert.message).toContain('permission denied');
      expect(await waiverSteps(conditionId)).toEqual(['requested']);

      // A refusal ends the waiver: the condition stays pending for the counsellor.
      const refused = await decideWaiver(officerB, waiverId, 'refuse');
      expect(refused.view.conditionWaivers[0]).toMatchObject({
        status: 'refused',
        decidedBy: officerB.personId,
        outcomeReasonCode: 'insufficient_evidence',
      });
      expect(refused.view.offers[0]!.conditions[0]!.status).toBe('pending');
      expect(await problemOf(decideWaiver(officerC, waiverId, 'approve'))).toEqual({
        status: 409,
        code: 'admissions.waiver_decided',
      });
      expect(await problemOf(requestWaiver(app, offer.id, conditionId))).toEqual({
        status: 409,
        code: 'admissions.waiver_exists',
      });
      expect(await auditCount(HQ_TENANT_ID, waiverId, 'admissions.condition_waiver.refused')).toBe(
        1,
      );
    });

    it('lapses when the condition is decided otherwise; an ended offer takes no waiver', async () => {
      const { app, offer, conditionId } = await acceptedConditional('waiver-lapsed');
      const waiverId = (await requestWaiver(app, offer.id, conditionId)).view.conditionWaivers[0]!
        .id;
      const met = { status: 'met' as const, method: 'post' as const, documentId: null };
      const decided = await decideOfferCondition(
        api.writer,
        await counsellorWrite(counsellorA, CONDITION, met),
        app.id,
        offer.id,
        conditionId,
        met,
      );
      expect(decided.view.conditionWaivers[0]!.status).toBe('lapsed');
      expect(await problemOf(decideWaiver(officer, waiverId, 'approve'))).toEqual({
        status: 409,
        code: 'admissions.waiver_not_open',
      });

      // A withdrawn offer's condition cannot be waived.
      const other = await offerable('waiver-withdrawn');
      const issued = await issue(other, { responseDays: 14, conditions: ['final_transcript'] });
      const otherOffer = issued.view.offers[0]!;
      const withdraw = { reasonCode: 'issued_in_error' as const };
      await withdrawOffer(
        api.writer,
        await counsellorWrite(counsellorA, WITHDRAW, withdraw),
        other.id,
        otherOffer.id,
        withdraw,
      );
      expect(
        await problemOf(requestWaiver(other, otherOffer.id, otherOffer.conditions[0]!.id)),
      ).toEqual({ status: 409, code: 'admissions.waiver_not_open' });
    });

    it('an officer who took a waiver step never decides the application appeal (Decisions 50)', async () => {
      const { app, offer, conditionId } = await acceptedConditional('waiver-appeal');
      const waiverId = (await requestWaiver(app, offer.id, conditionId)).view.conditionWaivers[0]!
        .id;
      await decideWaiver(officer, waiverId, 'approve');
      await decideWaiver(officerB, waiverId, 'refuse');
      const failed = { status: 'failed' as const, method: 'post' as const, documentId: null };
      await decideOfferCondition(
        api.writer,
        await counsellorWrite(counsellorA, CONDITION, failed),
        app.id,
        offer.id,
        conditionId,
        failed,
      );
      const withdraw = { reasonCode: 'conditions_cannot_be_met' as const };
      await withdrawOffer(
        api.writer,
        await counsellorWrite(counsellorA, WITHDRAW, withdraw),
        app.id,
        offer.id,
        withdraw,
      );
      const grounds = { groundsCode: 'decision_error' as const };
      const filed = await fileAppeal(
        api.writer,
        { caller: { personId: app.applicant.personId }, idempotency: idem(APPEAL, grounds) },
        app.id,
        grounds.groundsCode,
      );
      const appealId = filed.view.appeals[0]!.id;
      const dismiss = { decision: 'dismiss' as const, reasonCode: 'decision_stands' as const };
      const decide = async (who: FakePerson) =>
        decideAppeal(
          api.writer,
          { caller: await callerOf(who), idempotency: idem(DECIDE_APPEAL, dismiss) },
          appealId,
          dismiss,
        );
      // The first approver and the refuser of the waiver: the view offers
      // them nothing and the database refuses them.
      for (const who of [officer, officerB]) {
        const view = await readHqOffers(api.reader, await callerOf(who), app.id);
        expect(view.allowedActions).not.toContain('decide_appeal');
        expect(await problemOf(decide(who))).toEqual({
          status: 403,
          code: 'admissions.appeal_independence_required',
        });
      }
      // In the database too, whatever the route.
      const direct = await failureOf(
        as(
          officerB,
          sql`SELECT admissions.decide_appeal(${appealId}::uuid, false, 'decision_stands', NULL)`,
        ),
      );
      expect(direct.message).toContain('admissions.appeal_independence_required');
      // An officer with no part in the record decides it.
      const decided = await decide(officerC);
      expect(decided.view.appeals[0]!.status).toBe('dismissed');
    });

    it('the counsellor cannot fail a condition while HQ decides its waiver', async () => {
      const { app, offer, conditionId } = await acceptedConditional('waiver-open-failed');
      const waiverId = (await requestWaiver(app, offer.id, conditionId)).view.conditionWaivers[0]!
        .id;
      await decideWaiver(officer, waiverId, 'approve');
      const failed = { status: 'failed' as const, method: 'post' as const, documentId: null };
      expect(
        await problemOf(
          decideOfferCondition(
            api.writer,
            await counsellorWrite(counsellorA, CONDITION, failed),
            app.id,
            offer.id,
            conditionId,
            failed,
          ),
        ),
      ).toEqual({ status: 409, code: 'admissions.waiver_open' });
      // Once HQ refuses, the counsellor decides the condition again.
      await decideWaiver(officerB, waiverId, 'refuse');
      const decided = await decideOfferCondition(
        api.writer,
        await counsellorWrite(counsellorA, CONDITION, failed),
        app.id,
        offer.id,
        conditionId,
        failed,
      );
      expect(decided.view.offers[0]!.conditions[0]!.status).toBe('failed');
    });

    it('an issued offer past its window takes no waiver step, before the expiry job too', async () => {
      const app = await offerable('waiver-expired');
      const issued = await issue(app, {
        responseDays: 14,
        conditions: ['final_transcript', 'english_test_result'],
      });
      const offer = issued.view.offers[0]!;
      const [first, second] = offer.conditions;
      const waiverId = (await requestWaiver(app, offer.id, first!.id)).view.conditionWaivers[0]!.id;
      await asTableOwner(['admissions.offers'], (client) =>
        client.query(
          `UPDATE admissions.offers SET issued_at = now() - interval '15 days',
                  expires_at = now() - interval '1 day' WHERE id = $1`,
          [offer.id],
        ),
      );
      expect(await problemOf(requestWaiver(app, offer.id, second!.id))).toEqual({
        status: 409,
        code: 'admissions.offer_expired',
      });
      expect(await problemOf(decideWaiver(officerB, waiverId, 'approve'))).toEqual({
        status: 409,
        code: 'admissions.offer_expired',
      });
      // The views agree: nothing to request or decide, the waiver lapsed.
      const view = await readTenantOffers(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        app.id,
      );
      expect(view.allowedActions).not.toContain('request_condition_waiver');
      expect(view.conditionWaivers[0]!.status).toBe('lapsed');
      const hq = await readHqOffers(api.reader, await callerOf(officerB), app.id);
      expect(hq.allowedActions).not.toContain('decide_condition_waiver');
      const queue = await listConditionWaivers(api.reader, await callerOf(officerB), {
        limit: 100,
      });
      expect(queue.items.map((item) => item.waiverId)).not.toContain(waiverId);
    });

    it('another franchise reads none of the waiver rows', async () => {
      const { app, offer, conditionId } = await acceptedConditional('waiver-walls');
      await requestWaiver(app, offer.id, conditionId);
      expect(
        await as(
          counsellorB,
          sql`SELECT count(*)::int AS n FROM admissions.condition_waiver_decisions
               WHERE application_id = ${app.id}::uuid`,
        ),
      ).toEqual([{ n: 0 }]);
      expect(
        await as(
          counsellorA,
          sql`SELECT count(*)::int AS n FROM admissions.condition_waiver_decisions
               WHERE application_id = ${app.id}::uuid`,
        ),
      ).toEqual([{ n: 1 }]);
    });
  });

  describe('tenant walls', () => {
    it('another franchise reads none of the offer rows', async () => {
      const app = await offerable('walls');
      await issue(app, { responseDays: 14, conditions: ['english_test_result'] });
      for (const table of [
        'admissions.offers',
        'admissions.application_decisions',
        'admissions.decision_appeals',
      ]) {
        const rows = await as(
          counsellorB,
          sql`SELECT count(*)::int AS n FROM ${sql.raw(table)} WHERE ${sql.raw(
            table === 'admissions.offers' ? 'application_id' : 'application_id',
          )} = ${app.id}::uuid`,
        );
        expect(rows[0]!.n).toBe(0);
      }
      const conditions = await as(
        counsellorB,
        sql`SELECT count(*)::int AS n FROM admissions.offer_conditions`,
      );
      expect(conditions[0]!.n).toBe(0);
      const notices = await failureOf(
        as(counsellorA, sql`SELECT count(*) FROM admissions.applicant_notices`),
      );
      expect(notices.message).toContain('permission denied');
    });
  });
});
