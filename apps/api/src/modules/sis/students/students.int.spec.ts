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
import { createIntake, createCalendar, createSession } from '../index.js';
import { transitionRule } from '../../tenancy/index.js';
import {
  acceptPrivacyNotice,
  attachDocument,
  confirmApplicantIdentity,
  createApplication,
  decideOfferCondition,
  evaluateEligibility,
  issueOffer,
  recordEligibilityCheck,
  respondToOffer,
  saveDraft,
  submitApplication,
  type ApplicantWrite,
} from '../../admissions/index.js';
import { readOwnEmergencyContact, setOwnEmergencyContact } from '../../identity/index.js';
import { notificationJobSet, type EmailMessage } from '../../notifications/index.js';
import { publishEnrollmentAlerts } from './application/enrollment-alerts.js';
import {
  publishEnrollmentWindowAlerts,
  readEnrollmentWindowAlert,
} from './application/enrollment-window-alerts.js';
import {
  enrollAcceptedApplication,
  reconcileStudentPersonLinks,
  runEnrollmentSweep,
} from './application/enrollment.js';
import { isStudent, readOwnStudentRecord } from './application/student-records.js';
import { STUDENT_NUMBER_PATTERN } from './domain/student-rules.js';

// The student record and program enrollment against the migrated database
// (Milestone 1 task 28 "Done when"; CMS-ADM-05, CMS-SIS-01, CMS-SIS-02,
// HEF-01, FMS-08, REG-06; migrations 20261225000000 to 20261225000400): a
// retried acceptance creates no second student ID; a student cannot read
// another record; enrollment in an unapproved country is denied and
// logged; an existing cohort keeps its version after a new one is approved;
// a suspended franchise's student still reads their record.
//
// Countries are ISO user-assigned codes (XP, XR), every person, signatory
// and value fake. The setup is the offers suite's (task 27).

const DB = 'scratch_students';
const PROGRAM_VERSION = '019b2a01-0000-7000-8000-000000000412';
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

let birthDays = 0;

/** A civil date `days` from today (UTC). */
function dateFromToday(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
/** The complete answers in a market, with a birth date no other applicant of this file has. */
function uniqueAnswers(countryOfResidence: string): FormAnswers {
  birthDays += 1;
  const birthDate = new Date(Date.UTC(1980, 0, 1) + birthDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  return { ...COMPLETE, countryOfResidence, birthDate };
}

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

describe('student record and program enrollment (M1-28, CMS-ADM-05, CMS-SIS-01)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let sealer: DatabaseClients;
  let worker: DatabaseClients;
  let seeded: SeededOperator;
  let privacyOfficer: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
  let officer: FakePerson;
  let franchiseA: string;
  let franchiseB: string;
  let counsellorA: FakePerson;
  let counsellorB: FakePerson;
  let intakeId: string;
  let otherIntakeId: string;
  /** A second intake of the same program version, for a person's second program enrollment. */
  let secondIntakeId: string;
  let authorizationXp: string;
  /** Franchise R sells in XR, whose approval the gate test withdraws. */
  let franchiseR: string;
  let counsellorR: FakePerson;
  let authorizationXr: string;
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
  function publishedEntry(
    tenantId: string,
    program = PROGRAM_VERSION,
    intake?: string,
  ): Promise<string> {
    const entryKey = `${tenantId}:${program}:${intake ?? ''}`;
    const country = tenantId === franchiseR ? 'XR' : 'XP';
    let entry = entries.get(entryKey);
    if (entry === undefined) {
      entry = (async () => {
        const id = randomUUID();
        await asTableOwner(['admissions.catalog_entries'], (client) =>
          client.query(
            `INSERT INTO admissions.catalog_entries (tenant_id, id, program_version_id, intake_id,
               country_code, delivery_mode, published_from, status, program_authorization_id,
               created_by, published_by, published_at)
             VALUES ($1, $2, $3, $4, $7, 'online', '2020-01-01T00:00:00Z', 'published', $5,
                     $6, $6, now())`,
            [
              tenantId,
              id,
              program,
              intake ?? (program === PROGRAM_VERSION ? intakeId : otherIntakeId),
              randomUUID(),
              randomUUID(),
              country,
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
    intake?: string,
  ): Promise<Submitted> {
    const applicant = existing ?? (await registerFakePerson(api, keyStore, fakeEmail(label)));
    const body = { catalogEntryId: await publishedEntry(tenantId, program, intake) };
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
      // A birth date of its own per applicant: the fake persons share a name,
      // and the same name and birth date would flag them as possible
      // duplicates of each other (task 25), which holds the enrollment.
      {
        formAnswers: uniqueAnswers(tenantId === franchiseR ? 'XR' : 'XP'),
        rowVersion: created.application.rowVersion,
      },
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
      // XR: a second approved market with its own authorization (task 28's
      // gate test blocks it later, so no other test sells there).
      await sync.query(
        `INSERT INTO ref.countries (code, name, default_currency, default_timezone)
         VALUES ('XR', 'Example Country XR', 'XTS', 'UTC') ON CONFLICT DO NOTHING`,
      );
      await sync.query(
        `INSERT INTO compliance.country_policies (id, country_code, version_no, launch_status,
           residency_rule, effective_from, approved_by, approval_ref, legal_review, signoffs)
         VALUES ($1, 'XR', 1, 'approved', 'none', '2020-01-01', 'test_fixture', 'fixture',
                 $2::jsonb, $3::jsonb)`,
        [randomUUID(), review(), signoffs()],
      );
      authorizationXr = randomUUID();
      await sync.query(
        `INSERT INTO compliance.program_authorizations (id, program_version_id, country_code,
           delivery_mode, awarding_body, qualification_level, recognition_notes, valid_from,
           approved_by, approval_ref, signoffs)
         VALUES ($1, $2, 'XR', 'online', $3, 'ce', 'Example note', '2020-01-01T00:00:00Z',
                 'test_fixture', 'fixture', $4::jsonb)`,
        [authorizationXr, PROGRAM_VERSION, AWARDING_BODY, signoffs()],
      );
      await sync.query(
        `INSERT INTO compliance.program_authorization_locations
           (program_authorization_id, location_type, location_ref) VALUES ($1, 'online', '*')`,
        [authorizationXr],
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
    franchiseR = await newFranchise('XR');
    counsellorA = await counsellor(franchiseA, 'counsellor-a');
    counsellorB = await counsellor(franchiseB, 'counsellor-b');
    counsellorR = await counsellor(franchiseR, 'counsellor-r');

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
    const laterSession = await createSession(api.writer, structure(), calendar.value.id, {
      sessionType: 'term',
      code: 'T2099B',
      name: 'Example later term 2099',
      startsOn: '2099-10-01',
      endsOn: '2099-12-31',
      timezone: 'UTC',
    });
    const secondIntake = await createIntake(api.writer, structure(), {
      programVersionId: PROGRAM_VERSION,
      sessionId: laterSession.value.id,
      applicationDeadline: '2099-08-01T00:00:00Z',
    });
    secondIntakeId = secondIntake.value.id;
  }, 240_000);

  afterAll(async () => {
    await Promise.all([api?.close(), sealer?.close(), worker?.close()]);
  });

  // -------------------------------------------------------------------------
  // Helpers of the student record
  // -------------------------------------------------------------------------

  const RESPOND = 'POST /v1/me/applications/:applicationId/offers/:offerId/response';
  const ISSUE = 'POST /v1/tenants/:tenantId/applications/:applicationId/offers';
  const CONDITION =
    'POST /v1/tenants/:tenantId/applications/:applicationId/offers/:offerId/conditions/:conditionId/decision';

  async function counsellorWrite(
    who: FakePerson,
    route: string,
    body: unknown = {},
    tenantId = franchiseA,
  ) {
    return { caller: await callerOf(who), tenantId, idempotency: idem(route, body) };
  }

  async function confirmIdentity(app: Submitted): Promise<void> {
    await confirmApplicantIdentity(
      api.writer,
      { caller: await callerOf(officer), idempotency: idem(CONFIRM) },
      app.id,
      { method: 'video_call', result: 'confirmed', reasonCode: null, documentId: null },
    );
  }

  /** A submitted application the rule found eligible, its identity confirmed. */
  async function offerable(
    label: string,
    tenantId = franchiseA,
    who: FakePerson = counsellorA,
  ): Promise<Submitted> {
    return readyForOffer(await submitted(label, tenantId), tenantId, who);
  }

  /** Eligible by the rule and identity confirmed. */
  async function readyForOffer(
    app: Submitted,
    tenantId = franchiseA,
    who: FakePerson = counsellorA,
  ): Promise<Submitted> {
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
    conditions: 'final_transcript'[] = [],
    tenantId = franchiseA,
    who: FakePerson = counsellorA,
  ) {
    const body = { responseDays: 14, conditions };
    return issueOffer(api.writer, await counsellorWrite(who, ISSUE, body, tenantId), app.id, body);
  }

  function respond(app: Submitted, offerId: string, key?: IdempotencyRequest) {
    const body = { response: 'accept' as const };
    return respondToOffer(
      api.writer,
      { caller: { personId: app.applicant.personId }, idempotency: key ?? idem(RESPOND, body) },
      app.id,
      offerId,
      body,
    );
  }

  /** An accepted unconditional offer: the student exists afterwards. */
  async function enrolled(label: string, tenantId = franchiseA, who: FakePerson = counsellorA) {
    const app = await offerable(label, tenantId, who);
    const offer = (await issue(app, [], tenantId, who)).view.offers[0]!;
    await respond(app, offer.id);
    return app;
  }

  /** Rows as the table owner, with FORCE lifted for the read only. */
  async function ownerRows<T extends Record<string, unknown>>(
    tables: readonly string[],
    text: string,
    values: unknown[],
  ): Promise<T[]> {
    return asTableOwner(tables, async (client) => (await client.query<T>(text, values)).rows);
  }

  async function enrollmentsOf(applicationId: string) {
    return ownerRows<{
      id: string;
      student_id: string;
      program_version_id: string;
      intake_id: string;
      enrolled_via_tenant_id: string;
      status: string;
      program_authorization_id: string;
    }>(
      ['sis.program_enrollments'],
      `SELECT id::text, student_id::text, program_version_id::text, intake_id::text,
              enrolled_via_tenant_id::text, status, program_authorization_id::text
         FROM sis.program_enrollments WHERE application_id = $1`,
      [applicationId],
    );
  }

  async function studentsOf(personId: string) {
    return ownerRows<{ student_number: string }>(
      ['sis.students'],
      `SELECT student_number FROM sis.students WHERE student_id = $1`,
      [personId],
    );
  }

  async function auditActions(subjectPersonId: string, action: string): Promise<number> {
    const { rows } = await sealer.writerPool.query(
      `SELECT 1 FROM audit.events WHERE subject_person_id = $1 AND action = $2`,
      [subjectPersonId, action],
    );
    return rows.length;
  }

  /** Every message along an error's cause chain (Drizzle wraps the database error). */
  async function failureText(call: Promise<unknown>): Promise<string> {
    try {
      await call;
    } catch (error) {
      const messages: string[] = [];
      let current: unknown = error;
      for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
        messages.push(current.message);
        current = current.cause;
      }
      return messages.join(' | ');
    }
    throw new Error('expected the call to fail');
  }

  function selfOf(person: FakePerson): TransactionContext {
    return { tenantIds: [], personId: person.personId, scopeAll: false };
  }

  // -------------------------------------------------------------------------
  // CMS-ADM-05: one student record, created once
  // -------------------------------------------------------------------------

  describe('the student record after an accepted offer (CMS-ADM-05)', () => {
    it('creates one student and one enrollment; a retried acceptance creates neither again', async () => {
      const app = await offerable('enrol-once');
      const offer = (await issue(app)).view.offers[0]!;
      const key = idem(RESPOND, { response: 'accept' });
      await respond(app, offer.id, key);
      // The same key replays the first answer and the enrollment step again.
      await respond(app, offer.id, key);
      // A new key is refused by the offer, and creates nothing either.
      expect((await problemOf(respond(app, offer.id))).status).toBe(409);

      const students = await studentsOf(app.applicant.personId);
      expect(students).toHaveLength(1);
      expect(students[0]!.student_number).toMatch(STUDENT_NUMBER_PATTERN);
      const enrollments = await enrollmentsOf(app.id);
      expect(enrollments).toEqual([
        expect.objectContaining({
          student_id: app.applicant.personId,
          program_version_id: PROGRAM_VERSION,
          intake_id: intakeId,
          enrolled_via_tenant_id: franchiseA,
          status: 'active',
          program_authorization_id: authorizationXp,
        }),
      ]);
      // The step itself, asked again by the worker, finds the same record.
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
      expect(again).toEqual({
        kind: 'enrolled',
        studentId: app.applicant.personId,
        programEnrollmentId: enrollments[0]!.id,
        created: false,
        studentCreated: false,
      });

      const history = await ownerRows<{ to_status: string; reason_code: string; actor_id: string }>(
        ['sis.status_history'],
        `SELECT to_status, reason_code, actor_id::text FROM sis.status_history
          WHERE entity_id = $1`,
        [enrollments[0]!.id],
      );
      expect(history).toEqual([
        { to_status: 'active', reason_code: 'offer_accepted', actor_id: app.applicant.personId },
      ]);
      const links = await ownerRows<{ tenant_id: string; reason: string; source_type: string }>(
        ['sis.student_tenant_links'],
        `SELECT tenant_id::text, reason, source_type FROM sis.student_tenant_links
          WHERE student_id = $1`,
        [app.applicant.personId],
      );
      expect(links).toEqual([
        { tenant_id: franchiseA, reason: 'delivering', source_type: 'program_enrollment' },
      ]);
      const personLinks = await ownerRows<{ tenant_id: string }>(
        ['core.person_tenant_links'],
        `SELECT tenant_id::text FROM core.person_tenant_links
          WHERE person_id = $1 AND reason = 'student' AND valid_to IS NULL`,
        [app.applicant.personId],
      );
      expect(personLinks).toEqual([{ tenant_id: franchiseA }]);
      expect(await auditActions(app.applicant.personId, 'sis.student.enrolled')).toBe(1);
      expect(await isStudent(api.reader, app.applicant.personId)).toBe(true);
    });

    it('waits for every condition; the last one found met creates the student', async () => {
      const app = await offerable('enrol-conditional');
      const offer = (await issue(app, ['final_transcript'])).view.offers[0]!;
      await respond(app, offer.id);
      expect(await studentsOf(app.applicant.personId)).toEqual([]);
      expect(await isStudent(api.reader, app.applicant.personId)).toBe(false);
      // A condition still pending is a normal wait: nobody is alerted.
      expect(
        await ownerRows<{ n: number }>(
          ['sis.enrollment_alerts'],
          `SELECT count(*)::int AS n FROM sis.enrollment_alerts WHERE application_id = $1`,
          [app.id],
        ),
      ).toEqual([{ n: 0 }]);

      const body = { status: 'met' as const, method: 'video_call' as const, documentId: null };
      await decideOfferCondition(
        api.writer,
        await counsellorWrite(counsellorA, CONDITION, body),
        app.id,
        offer.id,
        offer.conditions[0]!.id,
        body,
      );
      expect(await studentsOf(app.applicant.personId)).toHaveLength(1);
      const enrollments = await enrollmentsOf(app.id);
      expect(enrollments).toHaveLength(1);
      expect(
        await ownerRows<{ actor_id: string }>(
          ['sis.status_history'],
          `SELECT actor_id::text FROM sis.status_history WHERE entity_id = $1`,
          [enrollments[0]!.id],
        ),
      ).toEqual([{ actor_id: counsellorA.personId }]);

      // Once it is a student record, the accepted offer is never withdrawn
      // (the open item task 27 left for task 28), whoever tries.
      expect(
        await failureText(
          asTableOwner(['admissions.offers'], async (client) => {
            await client.query('ALTER TABLE admissions.offers DISABLE TRIGGER guard_change');
            await client.query(
              `UPDATE admissions.offers SET status = 'withdrawn', decided_at = now(),
                    decided_by = $2, withdrawal_reason_code = 'conditions_cannot_be_met'
              WHERE id = $1`,
              [offer.id, counsellorA.personId],
            );
          }),
        ),
      ).toMatch(/admissions\.offer_enrolled/);
    });

    it('waits while the person is under duplicate review; the worker sweep enrolls once it is resolved', async () => {
      const other = await registerFakePerson(api, keyStore, fakeEmail('dup-other'));
      const app = await offerable('enrol-duplicate');
      const flagId = randomUUID();
      await asTableOwner(
        ['admissions.duplicate_person_flags', 'admissions.duplicate_person_events'],
        (client) =>
          client.query(
            `INSERT INTO admissions.duplicate_person_flags (tenant_id, id, person_id,
             other_person_id, application_id) VALUES ($1, $2, $3, $4, $5)`,
            [HQ_TENANT_ID, flagId, app.applicant.personId, other.personId, app.id],
          ),
      );
      const offer = (await issue(app)).view.offers[0]!;
      await respond(app, offer.id);
      expect(await studentsOf(app.applicant.personId)).toEqual([]);
      // Only HQ's worker learns why (task 25): the applicant and the
      // franchise see a generic code.
      const facts = {
        tenantId: franchiseA,
        programVersionId: PROGRAM_VERSION,
        countryCode: 'XP',
        deliveryMode: 'online' as const,
      };
      expect(
        await enrollAcceptedApplication(
          api.writer,
          { context: selfOf(app.applicant), actor: { type: 'person', id: app.applicant.personId } },
          app.id,
          facts,
        ),
      ).toEqual({ kind: 'waiting', code: 'checks_not_passed' });
      expect(
        await enrollAcceptedApplication(
          api.writer,
          {
            context: await contextOf(counsellorA),
            actor: { type: 'person', id: counsellorA.personId },
          },
          app.id,
          facts,
        ),
      ).toEqual({ kind: 'waiting', code: 'checks_not_passed' });
      expect(
        await enrollAcceptedApplication(
          worker.writer,
          {
            context: { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
            actor: { type: 'system', id: null },
          },
          app.id,
          facts,
        ),
      ).toEqual({ kind: 'waiting', code: 'duplicate_person_review' });

      // The counsellor and HQ's admissions officer are told once each,
      // without the reason (owner decision 2026-12-24).
      const alerts = await ownerRows<{ tenant_id: string; recipient: string; audience: string }>(
        ['sis.enrollment_alerts'],
        `SELECT tenant_id::text, recipient_person_id::text AS recipient, audience
           FROM sis.enrollment_alerts WHERE application_id = $1 ORDER BY audience`,
        [app.id],
      );
      expect(alerts).toEqual([
        { tenant_id: franchiseA, recipient: counsellorA.personId, audience: 'franchise' },
        { tenant_id: HQ_TENANT_ID, recipient: officer.personId, audience: 'hq' },
      ]);
      expect(await publishEnrollmentAlerts(worker.writer)).toBeGreaterThanOrEqual(2);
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
      const alertIds = await ownerRows<{ id: string; tenant_id: string; audience: string }>(
        ['sis.enrollment_alerts'],
        `SELECT id::text, tenant_id::text, audience FROM sis.enrollment_alerts
          WHERE application_id = $1 AND published_at IS NOT NULL`,
        [app.id],
      );
      expect(alertIds).toHaveLength(2);
      for (const alert of alertIds) {
        const handler = jobs.handlers.find(
          (candidate) =>
            candidate.jobName === `notifications.sis-enrollment-on-hold-${alert.audience}`,
        )!;
        const job = { tenantId: alert.tenant_id, sourceId: alert.id, correlationId: randomUUID() };
        // Handled twice: told once.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const row = await withTransactionContext(
            worker.writer,
            { tenantIds: [alert.tenant_id], personId: null, scopeAll: false },
            (tx) => handler.load(tx, alert.id),
          );
          expect(row).not.toBeNull();
          // A seeded HQ holder has no staff link through which the email
          // job reads an address: its email is rejected for good, after
          // the in-app notice was planned beside it.
          await handler.afterCommit!(row as TenantSourceRow, job as TenantJobData).catch(
            (error: unknown) => {
              if (!(error instanceof Error) || error.message !== 'notifications.no_address') {
                throw error;
              }
            },
          );
        }
        // Another tenant's job never reads the alert.
        const other = alert.tenant_id === HQ_TENANT_ID ? franchiseB : HQ_TENANT_ID;
        expect(
          await withTransactionContext(
            worker.writer,
            { tenantIds: [other], personId: null, scopeAll: false },
            (tx) => handler.load(tx, alert.id),
          ),
        ).toBeNull();
      }
      const notices = await ownerRows<{ person_id: string }>(
        ['notifications.in_app_notices'],
        `SELECT person_id::text FROM notifications.in_app_notices
          WHERE subject_type = 'sis.enrollment_alert' AND subject_id = ANY ($1::uuid[])
          ORDER BY person_id`,
        [alertIds.map((alert) => alert.id)],
      );
      expect(notices.map((notice) => notice.person_id).sort()).toEqual(
        [counsellorA.personId, officer.personId].sort(),
      );
      // Never the reason, never a name: the application number only.
      for (const message of sent) {
        expect(message.text).not.toMatch(/duplicate|reason|refus/i);
      }
      // The counsellor's email at least (a seeded HQ holder has no staff
      // link for the email job to read an address through).
      expect(sent.map((message) => message.to)).toContain(counsellorA.email);
      // A caller unrelated to the application raises nothing, even with no
      // person in its session: with this application's alerts cleared, its
      // call writes none, and the worker's call raises them again.
      const alertCount = async () =>
        (
          await ownerRows<{ n: number }>(
            ['sis.enrollment_alerts'],
            `SELECT count(*)::int AS n FROM sis.enrollment_alerts WHERE application_id = $1`,
            [app.id],
          )
        )[0]!.n;
      await asTableOwner(['sis.enrollment_alerts'], (client) =>
        client.query(`DELETE FROM sis.enrollment_alerts WHERE application_id = $1`, [app.id]),
      );
      await withTransactionContext(
        api.writer,
        { tenantIds: [franchiseB], personId: null, scopeAll: false },
        (tx) => tx.execute(sql`SELECT sis.raise_enrollment_alert(${app.id}::uuid)`),
      );
      expect(await alertCount()).toBe(0);
      await withTransactionContext(
        worker.writer,
        { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
        (tx) => tx.execute(sql`SELECT sis.raise_enrollment_alert(${app.id}::uuid)`),
      );
      expect(await alertCount()).toBe(2);
      // Raising again tells nobody twice.
      await enrollAcceptedApplication(
        api.writer,
        { context: selfOf(app.applicant), actor: { type: 'person', id: app.applicant.personId } },
        app.id,
        facts,
      );
      expect(
        await ownerRows<{ n: number }>(
          ['sis.enrollment_alerts'],
          `SELECT count(*)::int AS n FROM sis.enrollment_alerts WHERE application_id = $1`,
          [app.id],
        ),
      ).toEqual([{ n: 2 }]);

      // An HQ officer keeps the two persons separate (two officers are not
      // needed for that; the flag's guard is lifted for the fixture write).
      await asTableOwner(
        ['admissions.duplicate_person_flags', 'admissions.duplicate_person_events'],
        async (client) => {
          await client.query('ALTER TABLE admissions.duplicate_person_flags DISABLE TRIGGER USER');
          await client.query(
            `UPDATE admissions.duplicate_person_flags
              SET status = 'kept_separate', decided_by = $2, decided_at = now()
            WHERE id = $1`,
            [flagId, officer.personId],
          );
          await client.query('ALTER TABLE admissions.duplicate_person_flags ENABLE TRIGGER USER');
        },
      );
      // One application per page: the sweep pages through every earlier
      // accepted application and still reaches this one.
      const swept = await runEnrollmentSweep(worker.writer, { batchSize: 1, maxPages: 10_000 });
      expect(swept.enrolled).toBeGreaterThanOrEqual(1);
      expect(swept.failed).toBe(0);
      expect(swept.nextCursor).toBeNull();
      expect(await enrollmentsOf(app.id)).toHaveLength(1);
      expect(await studentsOf(app.applicant.personId)).toHaveLength(1);
      // An alert of an application enrolled since is no longer sent.
      // (The alerts raised again above have their own ids.)
      const current = await ownerRows<{ id: string }>(
        ['sis.enrollment_alerts'],
        `SELECT id::text FROM sis.enrollment_alerts
          WHERE application_id = $1 AND audience = 'franchise'`,
        [app.id],
      );
      const lateSource = await withTransactionContext(
        worker.writer,
        { tenantIds: [franchiseA], personId: null, scopeAll: false },
        (tx) =>
          jobs.handlers
            .find((h) => h.jobName === 'notifications.sis-enrollment-on-hold-franchise')!
            .load(tx, current[0]!.id),
      );
      expect(lateSource).toMatchObject({ active: false });
      // A second run finds nothing left to do for it.
      await runEnrollmentSweep(worker.writer);
      expect(await enrollmentsOf(app.id)).toHaveLength(1);
      expect(await auditActions(app.applicant.personId, 'sis.student.enrolled')).toBe(1);
    });

    it('a second accepted application of the person keeps one student record and adds an enrollment', async () => {
      const first = await enrolled('two-programs');
      const number = (await studentsOf(first.applicant.personId))[0]!.student_number;
      const second = await readyForOffer(
        await submitted(
          'two-programs',
          franchiseA,
          PROGRAM_VERSION,
          first.applicant,
          secondIntakeId,
        ),
      );
      const offer = (await issue(second)).view.offers[0]!;
      await respond(second, offer.id);
      expect(await studentsOf(first.applicant.personId)).toEqual([{ student_number: number }]);
      expect((await enrollmentsOf(second.id))[0]).toMatchObject({
        student_id: first.applicant.personId,
        intake_id: secondIntakeId,
      });
      const record = await readOwnStudentRecord(api.reader, first.applicant.personId);
      expect(record!.enrollments.map((row) => row.cohort.intakeId)).toEqual([
        intakeId,
        secondIntakeId,
      ]);
      // One open delivering link to the franchise serves both enrollments.
      const open = await ownerRows<{ n: number }>(
        ['sis.student_tenant_links'],
        `SELECT count(*)::int AS n FROM sis.student_tenant_links
          WHERE student_id = $1 AND valid_to IS NULL`,
        [first.applicant.personId],
      );
      expect(open[0]!.n).toBe(1);
    });

    it('two parallel enrollment steps of one application create one enrollment', async () => {
      const app = await offerable('enrol-parallel');
      const offer = (await issue(app, ['final_transcript'])).view.offers[0]!;
      await respond(app, offer.id);
      // The condition is found met in the record only, so both steps see a
      // ready application at once.
      await asTableOwner(['admissions.offer_conditions'], async (client) => {
        await client.query('ALTER TABLE admissions.offer_conditions DISABLE TRIGGER guard_change');
        await client.query(
          `UPDATE admissions.offer_conditions SET status = 'met', method = 'post',
                  decided_by = $2, decided_at = now() WHERE offer_id = $1`,
          [offer.id, counsellorA.personId],
        );
        await client.query('ALTER TABLE admissions.offer_conditions ENABLE TRIGGER guard_change');
      });
      const facts = {
        tenantId: franchiseA,
        programVersionId: PROGRAM_VERSION,
        countryCode: 'XP',
        deliveryMode: 'online' as const,
      };
      const outcomes = await Promise.all([
        enrollAcceptedApplication(
          api.writer,
          { context: selfOf(app.applicant), actor: { type: 'person', id: app.applicant.personId } },
          app.id,
          facts,
        ),
        enrollAcceptedApplication(
          worker.writer,
          {
            context: { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
            actor: { type: 'system', id: null },
          },
          app.id,
          facts,
        ),
      ]);
      expect(outcomes.map((outcome) => outcome.kind)).toEqual(['enrolled', 'enrolled']);
      expect(
        outcomes.filter((outcome) => outcome.kind === 'enrolled' && outcome.created),
      ).toHaveLength(1);
      expect(await enrollmentsOf(app.id)).toHaveLength(1);
      expect(await auditActions(app.applicant.personId, 'sis.student.enrolled')).toBe(1);
      expect(await auditActions(app.applicant.personId, 'sis.student_link.opened')).toBe(1);
    });

    it('the worker repairs a missing student person link, once', async () => {
      const app = await enrolled('person-link-repair');
      await asTableOwner(['core.person_tenant_links'], (client) =>
        client.query(
          `DELETE FROM core.person_tenant_links WHERE person_id = $1 AND reason = 'student'`,
          [app.applicant.personId],
        ),
      );
      expect(await reconcileStudentPersonLinks(worker.writerPool)).toBeGreaterThanOrEqual(1);
      const links = await ownerRows<{ tenant_id: string }>(
        ['core.person_tenant_links'],
        `SELECT tenant_id::text FROM core.person_tenant_links
          WHERE person_id = $1 AND reason = 'student' AND valid_to IS NULL`,
        [app.applicant.personId],
      );
      expect(links).toEqual([{ tenant_id: franchiseA }]);
      expect(await reconcileStudentPersonLinks(worker.writerPool)).toBe(0);
    });

    it('holds a person HQ linked to another for HQ, as an open flag, and tells staff without the reason', async () => {
      // Owner decision 2026-12-24 item 2 (enrol under the surviving record)
      // is suspended pending the owner: it conflicts with TEN-01 and the
      // task 25 rule, so a linked person waits for HQ.
      const survivor = await enrolled('linked-survivor');
      const app = await offerable('linked-newcomer');
      await asTableOwner(
        ['admissions.duplicate_person_flags', 'admissions.duplicate_person_events'],
        async (client) => {
          await client.query('ALTER TABLE admissions.duplicate_person_flags DISABLE TRIGGER USER');
          await client.query(
            `INSERT INTO admissions.duplicate_person_flags (tenant_id, id, person_id,
               other_person_id, application_id, status, proposed_by, proposed_at, decided_by,
               decided_at)
             VALUES ($1, $2, $3, $4, $5, 'linked', $6, now(), $7, now())`,
            [
              HQ_TENANT_ID,
              randomUUID(),
              app.applicant.personId,
              survivor.applicant.personId,
              app.id,
              officer.personId,
              directorB.personId,
            ],
          );
          // The applicant is also linked to the franchise's own counsellor:
          // a linked person is never told of the hold.
          await client.query(
            `INSERT INTO admissions.duplicate_person_flags (tenant_id, id, person_id,
               other_person_id, application_id, status, proposed_by, proposed_at, decided_by,
               decided_at)
             VALUES ($1, $2, $3, $4, $5, 'linked', $6, now(), $7, now())`,
            [
              HQ_TENANT_ID,
              randomUUID(),
              app.applicant.personId,
              counsellorA.personId,
              app.id,
              officer.personId,
              directorB.personId,
            ],
          );
          await client.query('ALTER TABLE admissions.duplicate_person_flags ENABLE TRIGGER USER');
        },
      );
      const offer = (await issue(app)).view.offers[0]!;
      await respond(app, offer.id);
      // Nothing joins the survivor's record, and no record is made.
      expect(await enrollmentsOf(app.id)).toEqual([]);
      expect(await studentsOf(app.applicant.personId)).toEqual([]);
      expect(
        await ownerRows<{ n: number }>(
          ['sis.program_enrollments'],
          `SELECT count(*)::int AS n FROM sis.program_enrollments WHERE student_id = $1`,
          [survivor.applicant.personId],
        ),
      ).toEqual([{ n: 1 }]);
      const facts = {
        tenantId: franchiseA,
        programVersionId: PROGRAM_VERSION,
        countryCode: 'XP',
        deliveryMode: 'online' as const,
      };
      expect(
        await enrollAcceptedApplication(
          worker.writer,
          {
            context: { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
            actor: { type: 'system', id: null },
          },
          app.id,
          facts,
        ),
      ).toEqual({ kind: 'waiting', code: 'duplicate_person_review' });
      // The applicant and the franchise hear only the generic code.
      expect(
        await enrollAcceptedApplication(
          api.writer,
          { context: selfOf(app.applicant), actor: { type: 'person', id: app.applicant.personId } },
          app.id,
          facts,
        ),
      ).toEqual({ kind: 'waiting', code: 'checks_not_passed' });
      // HQ is told it is held, never why; the franchise's only counsellor is
      // a person linked to the applicant, so the franchise is not told.
      expect(
        await ownerRows<{ audience: string; recipient: string }>(
          ['sis.enrollment_alerts'],
          `SELECT audience, recipient_person_id::text AS recipient FROM sis.enrollment_alerts
            WHERE application_id = $1 ORDER BY audience`,
          [app.id],
        ),
      ).toEqual([{ audience: 'hq', recipient: officer.personId }]);
      // Task 28c: once the intake closes within the alert days (14), HQ
      // admissions hears again, once, with the days left and no reason.
      const window = await ownerRows<{ session_id: string; starts_on: string; ends_on: string }>(
        ['admissions.applications'],
        `SELECT s.id::text AS session_id, s.starts_on::text, s.ends_on::text
           FROM admissions.applications a JOIN sis.intakes i ON i.id = a.intake_id
           JOIN sis.academic_sessions s ON s.id = i.session_id WHERE a.id = $1`,
        [app.id],
      );
      const moveSession = (startsOn: string, endsOn: string) =>
        ownerRows(
          [],
          `UPDATE sis.academic_sessions SET starts_on = $2::date, ends_on = $3::date
            WHERE id = $1 RETURNING id`,
          [window[0]!.session_id, startsOn, endsOn],
        );
      const workerCaller = {
        context: { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
        actor: { type: 'system' as const, id: null },
      };
      const windowRows = () =>
        ownerRows<{ recipient: string; closes: string }>(
          ['sis.enrollment_window_alerts'],
          `SELECT recipient_person_id::text AS recipient, window_closes_at::text AS closes
             FROM sis.enrollment_window_alerts WHERE application_id = $1`,
          [app.id],
        );
      try {
        // Outside the 14 days, or already closed: nobody is told.
        await moveSession(dateFromToday(-30), dateFromToday(30));
        await enrollAcceptedApplication(worker.writer, workerCaller, app.id, facts);
        await moveSession(dateFromToday(-30), dateFromToday(-2));
        await enrollAcceptedApplication(worker.writer, workerCaller, app.id, facts);
        expect(await windowRows()).toEqual([]);
        // Within the window (no add deadline set: the session's end), an API
        // caller writes nothing; the worker raises one alert per HQ officer,
        // never the franchise or a person linked to the applicant.
        await moveSession(dateFromToday(-30), dateFromToday(10));
        await enrollAcceptedApplication(
          api.writer,
          { context: selfOf(app.applicant), actor: { type: 'person', id: app.applicant.personId } },
          app.id,
          facts,
        );
        expect(await windowRows()).toEqual([]);
        for (let run = 0; run < 2; run += 1) {
          await enrollAcceptedApplication(worker.writer, workerCaller, app.id, facts);
        }
        const rows = await windowRows();
        expect(rows.map((row) => row.recipient)).toEqual([officer.personId]);
        expect(await publishEnrollmentWindowAlerts(worker.writer)).toBeGreaterThanOrEqual(1);
        const [alert] = await ownerRows<{ id: string }>(
          ['sis.enrollment_window_alerts'],
          `SELECT id::text FROM sis.enrollment_window_alerts WHERE application_id = $1`,
          [app.id],
        );
        const read = await withTransactionContext(worker.writer, workerCaller.context, (tx) =>
          readEnrollmentWindowAlert(tx, alert!.id),
        );
        expect(read?.recipientCurrent).toBe(true);
        expect(read?.daysLeft).toBeGreaterThanOrEqual(10);
        expect(read?.daysLeft).toBeLessThanOrEqual(12);
        // The window moved: the pre-send re-check no longer sends it.
        await moveSession(dateFromToday(-30), dateFromToday(20));
        const moved = await withTransactionContext(worker.writer, workerCaller.context, (tx) =>
          readEnrollmentWindowAlert(tx, alert!.id),
        );
        expect(moved?.recipientCurrent).toBe(false);
        // The add deadline closes the window when set (default (b)); a new
        // window alerts again, once.
        await moveSession(dateFromToday(-30), dateFromToday(30));
        const deadline = await ownerRows<{ at: string }>(
          [],
          `INSERT INTO sis.session_dates (session_id, kind, at, created_by, updated_by)
           VALUES ($1, 'add_deadline', now() + interval '5 days', $2, $2)
           ON CONFLICT (session_id, kind) DO UPDATE SET at = EXCLUDED.at
           RETURNING at::text`,
          [window[0]!.session_id, officer.personId],
        );
        await enrollAcceptedApplication(worker.writer, workerCaller, app.id, facts);
        expect((await windowRows()).map((row) => row.closes)).toContain(deadline[0]!.at);
        // An officer linked to the applicant since the raise is not told.
        const linkId = randomUUID();
        await asTableOwner(['admissions.duplicate_person_flags'], async (client) => {
          await client.query('ALTER TABLE admissions.duplicate_person_flags DISABLE TRIGGER USER');
          await client.query(
            `INSERT INTO admissions.duplicate_person_flags (tenant_id, id, person_id,
               other_person_id, application_id, status, proposed_by, proposed_at, decided_by,
               decided_at)
             VALUES ($1, $2, $3, $4, $5, 'linked', $6, now(), $7, now())`,
            [
              HQ_TENANT_ID,
              linkId,
              app.applicant.personId,
              officer.personId,
              app.id,
              directorB.personId,
              directorC.personId,
            ],
          );
          await client.query('ALTER TABLE admissions.duplicate_person_flags ENABLE TRIGGER USER');
        });
        const [latest] = await ownerRows<{ id: string }>(
          ['sis.enrollment_window_alerts'],
          `SELECT id::text FROM sis.enrollment_window_alerts
            WHERE application_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [app.id],
        );
        const linkedRead = await withTransactionContext(worker.writer, workerCaller.context, (tx) =>
          readEnrollmentWindowAlert(tx, latest!.id),
        );
        expect(linkedRead?.recipientCurrent).toBe(false);
        await asTableOwner(['admissions.duplicate_person_flags'], async (client) => {
          await client.query('ALTER TABLE admissions.duplicate_person_flags DISABLE TRIGGER USER');
          await client.query('DELETE FROM admissions.duplicate_person_flags WHERE id = $1', [
            linkId,
          ]);
          await client.query('ALTER TABLE admissions.duplicate_person_flags ENABLE TRIGGER USER');
          await client.query(
            `DELETE FROM sis.session_dates WHERE session_id = $1 AND kind = 'add_deadline'`,
            [window[0]!.session_id],
          );
        });
      } finally {
        await moveSession(window[0]!.starts_on, window[0]!.ends_on);
      }
      // The history the franchise reads has the neutral reason only, and it
      // reads neither when the student first enrolled nor the record's time.
      const franchiseView = await as(
        counsellorA,
        sql`SELECT h.reason_code FROM sis.status_history h
             WHERE h.student_id = ${survivor.applicant.personId}::uuid`,
      );
      expect(franchiseView.map((row) => row.reason_code)).toEqual(['offer_accepted']);
      for (const column of [
        sql`SELECT s.first_enrolled_at FROM sis.students s
             WHERE s.student_id = ${survivor.applicant.personId}::uuid`,
        sql`SELECT s.created_at FROM sis.students s
             WHERE s.student_id = ${survivor.applicant.personId}::uuid`,
      ]) {
        expect(await failureText(as(counsellorA, column))).toMatch(/permission denied/);
      }
    });
  });

  // -------------------------------------------------------------------------
  // CMS-SIS-01: scoped access
  // -------------------------------------------------------------------------

  describe('scoped access to the record (CMS-SIS-01, D4)', () => {
    it('a student reads their own record and never another', async () => {
      const first = await enrolled('scope-first');
      const second = await enrolled('scope-second');
      const own = await readOwnStudentRecord(api.reader, first.applicant.personId);
      expect(own).toMatchObject({
        studentId: first.applicant.personId,
        enrollments: [
          {
            status: 'active',
            program: { programVersionId: PROGRAM_VERSION, versionNo: expect.any(Number) },
            cohort: { intakeId, sessionName: 'Example term 2099', startsOn: '2099-09-01' },
          },
        ],
      });
      expect(own!.studentNumber).toMatch(STUDENT_NUMBER_PATTERN);
      const otherNumber = (await studentsOf(second.applicant.personId))[0]!.student_number;
      expect(own!.studentNumber).not.toBe(otherNumber);

      const seen = await withTransactionContext(
        api.reader,
        selfOf(first.applicant),
        async (tx) => ({
          students: (
            await tx.execute<{ id: string }>(sql`SELECT student_id::text AS id FROM sis.students`)
          ).rows,
          enrollments: (
            await tx.execute<{ id: string }>(
              sql`SELECT student_id::text AS id FROM sis.program_enrollments`,
            )
          ).rows,
          history: (
            await tx.execute<{ id: string }>(
              sql`SELECT student_id::text AS id FROM sis.status_history`,
            )
          ).rows,
          links: (
            await tx.execute<{ id: string }>(
              sql`SELECT student_id::text AS id FROM sis.student_tenant_links`,
            )
          ).rows,
          theOther: (
            await tx.execute<{ id: string }>(
              sql`SELECT student_id::text AS id FROM sis.students
                 WHERE student_id = ${second.applicant.personId}::uuid`,
            )
          ).rows,
        }),
      );
      const mine = [{ id: first.applicant.personId }];
      expect(seen).toEqual({
        students: mine,
        enrollments: mine,
        history: mine,
        links: mine,
        theOther: [],
      });
      // Nobody without a record has one to read.
      const stranger = await registerFakePerson(api, keyStore, fakeEmail('scope-stranger'));
      expect(await readOwnStudentRecord(api.reader, stranger.personId)).toBeUndefined();
    });

    it('the recruiting franchise sees its student; another franchise sees nothing', async () => {
      const app = await enrolled('scope-franchise');
      const count = async (who: FakePerson) =>
        (
          await as(
            who,
            sql`SELECT count(*)::int AS n FROM sis.program_enrollments
                 WHERE student_id = ${app.applicant.personId}::uuid`,
          )
        )[0]!.n;
      expect(await count(counsellorA)).toBe(1);
      expect(await count(counsellorB)).toBe(0);
      // App roles never write the record or its links.
      expect(
        await failureText(
          as(
            counsellorA,
            sql`UPDATE sis.student_tenant_links SET valid_to = now()
               WHERE student_id = ${app.applicant.personId}::uuid`,
          ),
        ),
      ).toMatch(/permission denied/);
      expect(
        await failureText(
          as(counsellorA, sql`SELECT sis.open_enrollment_link(${randomUUID()}::uuid, NULL)`),
        ),
      ).toMatch(/permission denied/);
    });

    it('a franchise sees only the enrollments made through it, never one made elsewhere', async () => {
      const first = await enrolled('per-enrollment');
      const counsellorB2 = counsellorB;
      const second = await readyForOffer(
        await submitted(
          'per-enrollment',
          franchiseB,
          PROGRAM_VERSION,
          first.applicant,
          secondIntakeId,
        ),
        franchiseB,
        counsellorB2,
      );
      const offer = (await issue(second, [], franchiseB, counsellorB2)).view.offers[0]!;
      await respond(second, offer.id);
      const seen = async (who: FakePerson) =>
        (
          await as(
            who,
            sql`SELECT e.enrolled_via_tenant_id::text AS via FROM sis.program_enrollments e
                 WHERE e.student_id = ${first.applicant.personId}::uuid`,
          )
        ).map((row) => row.via);
      // Each franchise is linked to the student, and sees only its own.
      expect(await seen(counsellorA)).toEqual([franchiseA]);
      expect(await seen(counsellorB2)).toEqual([franchiseB]);
      const history = async (who: FakePerson) =>
        (
          await as(
            who,
            sql`SELECT count(*)::int AS n FROM sis.status_history
                 WHERE student_id = ${first.applicant.personId}::uuid`,
          )
        )[0]!.n;
      expect(await history(counsellorA)).toBe(1);
      expect(await history(counsellorB2)).toBe(1);
      // The student sees both.
      const record = await readOwnStudentRecord(api.reader, first.applicant.personId);
      expect(record!.enrollments).toHaveLength(2);

      // What franchise B reads of this returning student cannot be told
      // apart from what it reads of a new student it enrolled (task 25): an
      // opaque number, one enrollment, one neutral history row, one link.
      const fresh = await readyForOffer(
        await submitted(
          'per-enrollment-new',
          franchiseB,
          PROGRAM_VERSION,
          undefined,
          secondIntakeId,
        ),
        franchiseB,
        counsellorB2,
      );
      await respond(fresh, (await issue(fresh, [], franchiseB, counsellorB2)).view.offers[0]!.id);
      const visible = async (studentId: string) => {
        const [student] = await as(
          counsellorB2,
          sql`SELECT s.student_number FROM sis.students s
               WHERE s.student_id = ${studentId}::uuid`,
        );
        const enrollments = await as(
          counsellorB2,
          sql`SELECT e.enrolled_via_tenant_id::text AS via, e.started_on::text AS started
                FROM sis.program_enrollments e WHERE e.student_id = ${studentId}::uuid`,
        );
        const history = await as(
          counsellorB2,
          sql`SELECT h.from_status, h.to_status, h.reason_code FROM sis.status_history h
               WHERE h.student_id = ${studentId}::uuid`,
        );
        const links = await as(
          counsellorB2,
          sql`SELECT l.tenant_id::text AS tenant, l.reason, l.source_type
                FROM sis.student_tenant_links l WHERE l.student_id = ${studentId}::uuid`,
        );
        return {
          numberShape: STUDENT_NUMBER_PATTERN.test(String(student?.student_number)),
          enrollments,
          history,
          links,
        };
      };
      const returning = await visible(first.applicant.personId);
      expect(returning).toEqual(await visible(fresh.applicant.personId));
      expect(returning).toEqual({
        numberShape: true,
        enrollments: [{ via: franchiseB, started: '2099-10-01' }],
        history: [{ from_status: null, to_status: 'active', reason_code: 'offer_accepted' }],
        links: [{ tenant: franchiseB, reason: 'delivering', source_type: 'program_enrollment' }],
      });
    });
  });

  // -------------------------------------------------------------------------
  // HEF-01: the gate at enrollment
  // -------------------------------------------------------------------------

  describe('the enrollment gate at enrollment (HEF-01)', () => {
    it('denies and logs enrollment once the country is no longer approved; nothing is created', async () => {
      const app = await offerable('gate-country', franchiseR, counsellorR);
      const offer = (await issue(app, ['final_transcript'], franchiseR, counsellorR)).view
        .offers[0]!;
      await respond(app, offer.id);
      // XR is blocked from today on (a new policy version, reviewed data).
      const sync = await connect('app_refdata_sync', DB);
      try {
        await sync.query(
          `INSERT INTO compliance.country_policies (id, country_code, version_no, launch_status,
             residency_rule, effective_from, approved_by, approval_ref)
           VALUES ($1, 'XR', 2, 'blocked', 'none', current_date, 'test_fixture', 'fixture')`,
          [randomUUID()],
        );
      } finally {
        await sync.end();
      }
      const body = { status: 'met' as const, method: 'post' as const, documentId: null };
      await decideOfferCondition(
        api.writer,
        await counsellorWrite(counsellorR, CONDITION, body, franchiseR),
        app.id,
        offer.id,
        offer.conditions[0]!.id,
        body,
      );
      expect(await studentsOf(app.applicant.personId)).toEqual([]);
      expect(await enrollmentsOf(app.id)).toEqual([]);
      // The franchise's counsellor and HQ are told it is held (no reason).
      expect(
        (
          await ownerRows<{ audience: string }>(
            ['sis.enrollment_alerts'],
            `SELECT audience FROM sis.enrollment_alerts WHERE application_id = $1
              ORDER BY audience`,
            [app.id],
          )
        ).map((row) => row.audience),
      ).toEqual(['franchise', 'hq']);
      const { rows } = await sealer.writerPool.query<{ reason_code: string }>(
        `SELECT reason_code FROM audit.events
          WHERE action = 'compliance.enrollment.denied' AND actor_id = $1`,
        [counsellorR.personId],
      );
      expect(rows.map((row) => row.reason_code)).toContain('compliance.country_not_approved');
    });

    it('refuses an enrollment with an authorization of another market in the database', async () => {
      const app = await offerable('gate-bypass');
      const offer = (await issue(app, ['final_transcript'])).view.offers[0]!;
      await respond(app, offer.id);
      // Conditions met in the record only, so the definer is ready; the
      // API's gate would pass, but this authorization is XR's, not XP's.
      await asTableOwner(['admissions.offer_conditions'], async (client) => {
        await client.query('ALTER TABLE admissions.offer_conditions DISABLE TRIGGER guard_change');
        await client.query(
          `UPDATE admissions.offer_conditions SET status = 'met', method = 'post',
                  decided_by = $2, decided_at = now() WHERE offer_id = $1`,
          [offer.id, counsellorA.personId],
        );
        await client.query('ALTER TABLE admissions.offer_conditions ENABLE TRIGGER guard_change');
      });
      expect(
        await failureText(
          withTransactionContext(api.writer, selfOf(app.applicant), (tx) =>
            tx.execute(
              sql`SELECT * FROM sis.enroll_accepted_application(${app.id}::uuid,
                                                              ${authorizationXr}::uuid, NULL)`,
            ),
          ),
        ),
      ).toMatch(/sis\.gate_required/);
      expect(await enrollmentsOf(app.id)).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // CMS-SIS-02 and D4: history that never changes
  // -------------------------------------------------------------------------

  describe('history kept for life (CMS-SIS-02, D4)', () => {
    it('an existing cohort keeps its version after a new one is approved', async () => {
      const app = await enrolled('version-kept');
      const newVersion = randomUUID();
      const sync = await connect('app_refdata_sync', DB);
      try {
        await sync.query(
          `INSERT INTO curriculum.program_versions
           SELECT (jsonb_populate_record(NULL::curriculum.program_versions,
                     to_jsonb(v) || jsonb_build_object('id', $1::uuid,
                                                       'version_no', v.version_no + 100))).*
             FROM curriculum.program_versions v WHERE v.id = $2`,
          [newVersion, PROGRAM_VERSION],
        );
      } finally {
        await sync.end();
      }
      const record = await readOwnStudentRecord(api.reader, app.applicant.personId);
      expect(record!.enrollments.map((row) => row.program.programVersionId)).toEqual([
        PROGRAM_VERSION,
      ]);
      expect((await enrollmentsOf(app.id))[0]!.program_version_id).toBe(PROGRAM_VERSION);

      // Not even the table owner moves the version, the cohort or the
      // recruiting tenant, or deletes the enrollment or the student.
      for (const change of [
        `UPDATE sis.program_enrollments SET program_version_id = '${newVersion}' WHERE application_id = $1`,
        `UPDATE sis.program_enrollments SET enrolled_via_tenant_id = '${franchiseB}' WHERE application_id = $1`,
        `DELETE FROM sis.program_enrollments WHERE application_id = $1`,
      ]) {
        expect(
          await failureText(
            asTableOwner(['sis.program_enrollments'], (client) => client.query(change, [app.id])),
          ),
        ).toMatch(/sis\.enrollment_immutable/);
      }
      expect(
        await failureText(
          asTableOwner(['sis.students'], (client) =>
            client.query(
              `UPDATE sis.students SET student_number = 'S000000001' WHERE student_id = $1`,
              [app.applicant.personId],
            ),
          ),
        ),
      ).toMatch(/append-only/);
      expect(
        await failureText(
          asTableOwner(['sis.status_history'], (client) =>
            client.query(`DELETE FROM sis.status_history WHERE student_id = $1`, [
              app.applicant.personId,
            ]),
          ),
        ),
      ).toMatch(/append-only/);
    });
  });

  // -------------------------------------------------------------------------
  // FMS-08, REG-06: students are protected
  // -------------------------------------------------------------------------

  describe('student protection (FMS-08, REG-06)', () => {
    it("a suspended franchise's student still reads their record and keeps the student role", async () => {
      const franchiseS = await newFranchise('XP');
      const counsellorS = await counsellor(franchiseS, 'counsellor-suspended');
      const app = await enrolled('protected', franchiseS, counsellorS);
      await as(
        directorC,
        sql`SELECT core.set_tenant_status(${franchiseS}::uuid, 'suspended', 'setup_step',
                                          'Example reason text')`,
      );
      const record = await readOwnStudentRecord(api.reader, app.applicant.personId);
      expect(record?.enrollments.map((row) => row.status)).toEqual(['active']);
      expect(await isStudent(api.reader, app.applicant.personId)).toBe(true);
      // The franchise's staff keep their access to the student too (FMS-08).
      const seen = await as(
        counsellorS,
        sql`SELECT count(*)::int AS n FROM sis.program_enrollments
             WHERE student_id = ${app.applicant.personId}::uuid`,
      );
      expect(seen[0]!.n).toBe(1);
    });

    it("an expired franchise's student still reads their record and keeps the student role (task 50)", async () => {
      const franchiseE = await newFranchise('XP');
      const counsellorE = await counsellor(franchiseE, 'counsellor-expired');
      const app = await enrolled('expired', franchiseE, counsellorE);
      // The agreement lapses (a newer signed version that has already
      // expired, task 20 fixture); two HQ people then record the expiry.
      await signedAgreementFor(DB, franchiseE, {
        programVersionIds: [],
        effectiveFrom: '2025-01-01',
        expiresOn: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
      });
      const [change] = await as(
        directorC,
        sql`SELECT core.set_tenant_status(${franchiseE}::uuid, 'expired', 'agreement_lapsed',
                                          'Example reason text')::text AS id`,
      );
      await as(
        directorB,
        sql`SELECT core.approve_tenant_status_change(${change!.id as string}::uuid)`,
      );
      const record = await readOwnStudentRecord(api.reader, app.applicant.personId);
      expect(record?.enrollments.map((row) => row.status)).toEqual(['active']);
      expect(await isStudent(api.reader, app.applicant.personId)).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // CMS-SIS-01: the own emergency contact
  // -------------------------------------------------------------------------

  describe('the own emergency contact (CMS-SIS-01, IDN-12)', () => {
    const CONTACT_ROUTE = 'PUT /v1/me/emergency-contact';
    const contact = { name: 'Example Person', relationship: 'parent', phone: '+1 555 0100' };

    it('is set, read back, cleared, and refuses a stale row version', async () => {
      const app = await enrolled('contact');
      const me = app.applicant.personId;
      const before = await readOwnEmergencyContact(api.writer, keyStore, me);
      expect(before.emergencyContact).toBeNull();
      const body = { emergencyContact: contact, rowVersion: before.rowVersion };
      const set = await setOwnEmergencyContact(
        api.writer,
        keyStore,
        { personId: me, idempotency: idem(CONTACT_ROUTE, body) },
        body,
      );
      expect(set.value).toEqual({ emergencyContact: contact, rowVersion: before.rowVersion + 1 });
      expect(await readOwnEmergencyContact(api.writer, keyStore, me)).toEqual(set.value);
      // Stored as an envelope under the person's key, never as text.
      const stored = await ownerRows<{ enc: Buffer }>(
        ['core.person_pii'],
        `SELECT emergency_contact_enc AS enc FROM core.person_pii WHERE person_id = $1`,
        [me],
      );
      expect(stored[0]!.enc.subarray(0, 4).toString('hex')).toBe('49564501');
      expect(stored[0]!.enc.toString('utf8')).not.toContain('Example Person');

      const stale = { emergencyContact: null, rowVersion: before.rowVersion };
      expect(
        await problemOf(
          setOwnEmergencyContact(
            api.writer,
            keyStore,
            { personId: me, idempotency: idem(CONTACT_ROUTE, stale) },
            stale,
          ),
        ),
      ).toEqual({ status: 409, code: 'identity.row_version_conflict' });
      const clear = { emergencyContact: null, rowVersion: set.value.rowVersion };
      const cleared = await setOwnEmergencyContact(
        api.writer,
        keyStore,
        { personId: me, idempotency: idem(CONTACT_ROUTE, clear) },
        clear,
      );
      expect(cleared.value.emergencyContact).toBeNull();
      expect(await auditActions(me, 'core.emergency_contact.updated')).toBe(2);
    });

    it("never writes another person's record or the email, even through the database", async () => {
      const app = await enrolled('contact-wall');
      const other = await enrolled('contact-other');
      const before = await ownerRows<{ email_enc: Buffer | null; row_version: number }>(
        ['core.person_pii'],
        `SELECT email_enc, row_version FROM core.person_pii WHERE person_id = $1`,
        [other.applicant.personId],
      );
      // The definer acts on the caller's own row only: no person id in its
      // arguments, so the other row is out of reach.
      await withTransactionContext(api.writer, selfOf(app.applicant), (tx) =>
        tx.execute(sql`SELECT core.set_own_emergency_contact(NULL, 1)`),
      ).catch(() => undefined);
      // app_api has no UPDATE on person_pii at all (IDN-12: the email too).
      expect(
        await failureText(
          withTransactionContext(api.writer, selfOf(app.applicant), (tx) =>
            tx.execute(
              sql`UPDATE core.person_pii SET email_enc = NULL WHERE person_id = ${app.applicant.personId}::uuid`,
            ),
          ),
        ),
      ).toMatch(/permission denied/);
      const after = await ownerRows<{ email_enc: Buffer | null; row_version: number }>(
        ['core.person_pii'],
        `SELECT email_enc, row_version FROM core.person_pii WHERE person_id = $1`,
        [other.applicant.personId],
      );
      expect(after).toEqual(before);
    });
  });
});
