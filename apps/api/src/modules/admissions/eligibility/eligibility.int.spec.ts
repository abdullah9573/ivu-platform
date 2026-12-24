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
import type { ObjectStorage } from '../../files/index.js';
import { createIntake, createCalendar, createSession } from '../../sis/index.js';
import { transitionRule } from '../../tenancy/index.js';
import {
  acceptPrivacyNotice,
  attachDocument,
  confirmApplicantIdentity,
  createApplication,
  decideEligibilityException,
  evaluateEligibility,
  issueStaffDocumentDownload,
  listEligibilityExceptions,
  readHqEligibility,
  readTenantEligibility,
  recordEligibilityCheck,
  requestEligibilityException,
  saveDraft,
  submitApplication,
  withdrawApplication,
  type ApplicantWrite,
} from '../index.js';

// Eligibility decisions against the migrated database (Milestone 1 task 26
// "Done when"; CMS-ADM-02, CMS-ADM-03, CMS-ADM-06, OPS-03; Q-16, Decisions
// 51; migrations 20261224110000 to 20261224110300): a borderline applicant's
// exception goes to the authorized HQ officer; an ineligible applicant
// cannot be made eligible by a local override; a foreign credential is not
// decided without the equivalence workflow; a verification by video call or
// post is recorded with its method; an offer is blocked until the identity
// is confirmed, and the confirmation keeps its method.
//
// Countries are ISO user-assigned codes (XP), every person, signatory and
// value fake. The rule in force is the fixture EX-CERT v2 rule 1 (2020); its
// rule 2 takes effect in 2099 and must never be used.

const DB = 'scratch_eligibility';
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

/** A storage that presigns without a network: the download's object is what the test checks. */
function fakeStorage(): ObjectStorage & {
  readonly presigned: { key: string; versionId: string }[];
} {
  const presigned: { key: string; versionId: string }[] = [];
  return {
    presigned,
    presignDownload: async (input: { key: string; versionId: string }) => {
      presigned.push({ key: input.key, versionId: input.versionId });
      return {
        url: `https://files.example.test/${input.key}?v=${input.versionId}`,
        expiresAt: new Date(Date.now() + 60_000),
      };
    },
  } as unknown as ObjectStorage & { readonly presigned: { key: string; versionId: string }[] };
}

const CHECKS = 'POST /v1/tenants/:tenantId/applications/:applicationId/eligibility/checks';
const EVALUATE = 'POST /v1/tenants/:tenantId/applications/:applicationId/eligibility/evaluate';
const REQUEST =
  'POST /v1/tenants/:tenantId/applications/:applicationId/eligibility/exception-request';
const DECIDE = 'POST /v1/applications/:applicationId/eligibility/exception-decision';
const CONFIRM = 'POST /v1/applications/:applicationId/identity-confirmations';

describe('eligibility decisions (M1-26, CMS-ADM-03, OPS-03)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let sealer: DatabaseClients;
  let seeded: SeededOperator;
  let privacyOfficer: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
  let officer: FakePerson;
  let officerB: FakePerson;
  let franchiseA: string;
  let franchiseB: string;
  let counsellorA: FakePerson;
  let counsellorB: FakePerson;
  let intakeId: string;
  let otherIntakeId: string;
  let franchiseC: string;
  let counsellorC: FakePerson;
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
  ): Promise<Submitted> {
    const applicant = await registerFakePerson(api, keyStore, fakeEmail(label));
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

  /** A minimal submitted application of an existing person (for the own-application rule). */
  async function submittedBy(person: FakePerson, tenantId: string): Promise<string> {
    const body = { catalogEntryId: await publishedEntry(tenantId) };
    const created = await createApplication(
      api.writer,
      keyStore,
      write(person, 'POST /v1/me/applications', body),
      body,
      NOW,
    );
    const id = created.application.id;
    const saved = await saveDraft(
      api.writer,
      keyStore,
      write(person, 'PATCH /v1/me/applications/{applicationId}'),
      id,
      { formAnswers: COMPLETE, rowVersion: created.application.rowVersion },
      NOW,
    );
    await acceptPrivacyNotice(
      api.writer,
      keyStore,
      write(person, 'POST /v1/me/applications/{applicationId}/privacy-notice'),
      id,
      { noticeVersionId: APPLICANT_NOTICE, rowVersion: saved.application.rowVersion },
    );
    await attachDocument(
      api.writer,
      keyStore,
      write(person, 'POST /v1/me/applications/{applicationId}/documents'),
      id,
      { kind: 'transcript', fileId: await checkedFile(person, 'admissions.evidence') },
    );
    await submitApplication(
      api.writer,
      keyStore,
      write(person, 'POST /v1/me/applications/{applicationId}/submit'),
      id,
      NOW,
    );
    return id;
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

  async function requestException(who: FakePerson, applicationId: string) {
    const body = { reasonCode: 'borderline_result' as const };
    return requestEligibilityException(
      api.writer,
      { caller: await callerOf(who), tenantId: franchiseA, idempotency: idem(REQUEST, body) },
      applicationId,
      body,
    );
  }

  async function decide(
    who: FakePerson,
    applicationId: string,
    body:
      | { decision: 'approve'; reasonCode: 'meets_program_intent' }
      | { decision: 'refuse'; reasonCode: 'does_not_meet_criteria' },
  ) {
    return decideEligibilityException(
      api.writer,
      { caller: await callerOf(who), idempotency: idem(DECIDE, body) },
      applicationId,
      body,
    );
  }

  /** The rule's not_eligible for a borderline English level (the CMS-ADM-03 borderline applicant). */
  async function borderline(label: string): Promise<Submitted> {
    const app = await submitted(label);
    await finding(counsellorA, franchiseA, app.id, {
      checkCode: 'academic_entry',
      finding: 'met',
      method: 'document',
      documentId: app.transcriptId,
    });
    await finding(counsellorA, franchiseA, app.id, {
      checkCode: 'english_level',
      finding: 'borderline',
      method: 'document',
      documentId: app.englishTestId,
    });
    const decided = await evaluate(counsellorA, franchiseA, app.id);
    expect(decided.eligibility.decisions.map((d) => [d.outcome, d.reasonCode])).toEqual([
      ['not_eligible', 'checks_borderline'],
    ]);
    return app;
  }

  beforeAll(async () => {
    api = createTestClients('app_api', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    seeded = await seedOperator(DB, api, keyStore);
    privacyOfficer = await hqHolder('privacy_officer');
    directorB = await hqHolder('franchise_director');
    directorC = await hqHolder('franchise_director');
    officer = await hqHolder('admissions_officer');
    officerB = await hqHolder('admissions_officer');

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
    franchiseC = await newFranchise('XP');
    counsellorC = await counsellor(franchiseC, 'counsellor-c');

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
    await Promise.all([api?.close(), sealer?.close()]);
  });

  describe('the rule decides first (CMS-ADM-03)', () => {
    it('shows the approved rule in force, never one that takes effect later', async () => {
      const app = await submitted('rule-in-force');
      const view = await readTenantEligibility(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        app.id,
      );
      expect(view).toMatchObject({
        applicationId: app.id,
        handlingTenantId: franchiseA,
        outcome: 'pending',
        rule: { id: RULE_IN_FORCE, versionNo: 1, effectiveFrom: '2020-01-01' },
        offerBlockers: ['eligibility_not_positive', 'identity_not_confirmed'],
        allowedActions: ['record_check', 'evaluate'],
      });
      expect(view.rule!.checks.map((check) => check.code)).toEqual([
        'academic_entry',
        'english_level',
      ]);
    });

    it('decides eligible from verified findings, keeps the gate authorization and the video-call method', async () => {
      const app = await submitted('eligible');
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'academic_entry',
        finding: 'met',
        method: 'document',
        documentId: app.transcriptId,
      });
      // The accessible alternative (CMS-ADM-02): a video call, recorded with its method.
      const viaCall = await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'english_level',
        finding: 'met',
        method: 'video_call',
      });
      expect(viaCall.eligibility.checks.at(-1)).toMatchObject({
        checkCode: 'english_level',
        method: 'video_call',
        documentId: null,
        recordedBy: counsellorA.personId,
      });
      const decided = await evaluate(counsellorA, franchiseA, app.id);
      expect(decided.eligibility.outcome).toBe('eligible');
      expect(decided.eligibility.decisions).toEqual([
        expect.objectContaining({
          sequenceNo: 1,
          ruleVersionId: RULE_IN_FORCE,
          outcome: 'eligible',
          decidedByKind: 'rule',
          decidedBy: counsellorA.personId,
          reasonCode: 'all_checks_met',
          programAuthorizationId: authorizationXp,
        }),
      ]);
      // Decisions 51: no offer before the identity is confirmed.
      expect(decided.eligibility.offerBlockers).toEqual(['identity_not_confirmed']);
      expect(decided.eligibility.allowedActions).toEqual([]);
      // The audit event is on the handling tenant's stream (SEC-07).
      const audit = await sealer.writerPool.query(
        `SELECT 1 FROM audit.events WHERE tenant_id = $1 AND target_id = $2
            AND action = 'admissions.eligibility.evaluated'`,
        [franchiseA, app.id],
      );
      expect(audit.rows).toHaveLength(1);
    });

    it('records a postal verification with its method and lets a later finding replace an earlier one', async () => {
      const app = await submitted('post');
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'academic_entry',
        finding: 'not_met',
        method: 'post',
      });
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'academic_entry',
        finding: 'met',
        method: 'post',
      });
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'english_level',
        finding: 'met',
        method: 'post',
      });
      const decided = await evaluate(counsellorA, franchiseA, app.id);
      expect(decided.eligibility.outcome).toBe('eligible');
      // Both findings stay (append-only); the latest counted.
      expect(decided.eligibility.checks.map((c) => [c.checkCode, c.finding, c.method])).toEqual([
        ['academic_entry', 'not_met', 'post'],
        ['academic_entry', 'met', 'post'],
        ['english_level', 'met', 'post'],
      ]);
    });

    it('refuses to decide while a check has no finding', async () => {
      const app = await submitted('missing');
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'academic_entry',
        finding: 'met',
        method: 'document',
        documentId: app.transcriptId,
      });
      expect(await problemOf(evaluate(counsellorA, franchiseA, app.id))).toEqual({
        status: 409,
        code: 'admissions.eligibility_checks_missing',
      });
    });

    it('never decides a foreign credential: it waits for the equivalence workflow (CMS-ADM-06)', async () => {
      const app = await submitted('foreign');
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'english_level',
        finding: 'met',
        method: 'video_call',
      });
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'academic_entry',
        finding: 'foreign_credential',
        method: 'document',
        documentId: app.transcriptId,
      });
      expect(await problemOf(evaluate(counsellorA, franchiseA, app.id))).toEqual({
        status: 409,
        code: 'admissions.equivalence_required',
      });
      const view = await readTenantEligibility(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        app.id,
      );
      expect(view.decisions).toEqual([]);
      // Nor can an exception be requested: there is no rule refusal to except.
      expect(await problemOf(requestException(counsellorA, app.id))).toMatchObject({
        status: 409,
      });
    });

    it('keeps a foreign credential: a newer finding can neither replace nor hide it', async () => {
      const app = await submitted('foreign-sticky');
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'english_level',
        finding: 'foreign_credential',
        method: 'document',
        documentId: app.englishTestId,
      });
      expect(
        await problemOf(
          finding(counsellorA, franchiseA, app.id, {
            checkCode: 'english_level',
            finding: 'met',
            method: 'video_call',
          }),
        ),
      ).toEqual({ status: 409, code: 'admissions.foreign_credential_recorded' });
      // The block belongs to the application: no finding for any check.
      expect(
        await problemOf(
          finding(counsellorA, franchiseA, app.id, {
            checkCode: 'academic_entry',
            finding: 'met',
            method: 'video_call',
          }),
        ),
      ).toEqual({ status: 409, code: 'admissions.foreign_credential_recorded' });
      // Even a newer finding slipped in past the API (as the table owner)
      // does not hide it: any foreign-credential finding stops the rule.
      await asTableOwner(['admissions.eligibility_checks'], (client) =>
        client.query(
          `INSERT INTO admissions.eligibility_checks (application_id, rule_version_id, check_code,
             finding, method, recorded_by, recorded_for_tenant_id)
           VALUES ($1, $2, 'english_level', 'met', 'video_call', $3, $4),
                  ($1, $2, 'academic_entry', 'met', 'video_call', $3, $4)`,
          [app.id, RULE_IN_FORCE, counsellorA.personId, franchiseA],
        ),
      );
      expect(await problemOf(evaluate(counsellorA, franchiseA, app.id))).toEqual({
        status: 409,
        code: 'admissions.equivalence_required',
      });
    });

    it('bounds the findings of one check (at most 10)', async () => {
      const app = await submitted('limit');
      for (let index = 0; index < 10; index += 1) {
        await finding(counsellorA, franchiseA, app.id, {
          checkCode: 'english_level',
          finding: index % 2 === 0 ? 'met' : 'borderline',
          method: 'video_call',
        });
      }
      expect(
        await problemOf(
          finding(counsellorA, franchiseA, app.id, {
            checkCode: 'english_level',
            finding: 'met',
            method: 'video_call',
          }),
        ),
      ).toEqual({ status: 409, code: 'admissions.eligibility_check_limit' });
    });

    it('refuses an unknown check, a document of another kind and an identity document', async () => {
      const app = await submitted('kinds');
      expect(
        await problemOf(
          finding(counsellorA, franchiseA, app.id, {
            checkCode: 'work_experience',
            finding: 'met',
            method: 'video_call',
          }),
        ),
      ).toEqual({ status: 422, code: 'admissions.eligibility_check_unknown' });
      expect(
        await problemOf(
          finding(counsellorA, franchiseA, app.id, {
            checkCode: 'english_level',
            finding: 'met',
            method: 'document',
            documentId: app.transcriptId,
          }),
        ),
      ).toEqual({ status: 422, code: 'admissions.eligibility_document_invalid' });
      expect(
        await problemOf(
          finding(counsellorA, franchiseA, app.id, {
            checkCode: 'academic_entry',
            finding: 'met',
            method: 'document',
            documentId: app.identityDocumentId,
          }),
        ),
      ).toEqual({ status: 422, code: 'admissions.eligibility_document_invalid' });
    });

    it('answers a replayed evaluation from its key without a second decision', async () => {
      const app = await submitted('replay');
      for (const checkCode of ['academic_entry', 'english_level']) {
        await finding(counsellorA, franchiseA, app.id, {
          checkCode,
          finding: 'met',
          method: 'video_call',
        });
      }
      const key = idem(EVALUATE);
      const first = await evaluate(counsellorA, franchiseA, app.id, key);
      const second = await evaluate(counsellorA, franchiseA, app.id, key);
      expect(second.outcome.replayed).toBe(true);
      expect(second.eligibility.decisions).toEqual(first.eligibility.decisions);
    });

    it('keeps another franchise and its counsellor out (404, no rows)', async () => {
      const app = await submitted('walls');
      expect(
        await problemOf(
          readTenantEligibility(api.reader, await callerOf(counsellorB), franchiseB, app.id),
        ),
      ).toMatchObject({ status: 404 });
      expect(
        await problemOf(
          finding(counsellorB, franchiseB, app.id, {
            checkCode: 'academic_entry',
            finding: 'met',
            method: 'video_call',
          }),
        ),
      ).toMatchObject({ status: 404 });
      // Even through the definer with franchise A in the path, B is not in scope.
      const failure = await failureOf(
        withTransactionContext(api.writer, await contextOf(counsellorB), (tx) =>
          tx.execute(
            sql`SELECT admissions.record_eligibility_check(${app.id}::uuid, 'academic_entry',
                                                           'met', 'video_call', NULL)`,
          ),
        ),
      );
      expect(failure.message).toContain('admissions.application_not_found');
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'academic_entry',
        finding: 'met',
        method: 'video_call',
      });
      for (const table of [
        'admissions.eligibility_checks',
        'admissions.eligibility_decisions',
        'admissions.identity_confirmations',
      ]) {
        expect(
          await as(
            counsellorB,
            sql`SELECT t.id FROM ${sql.raw(table)} t WHERE t.application_id = ${app.id}::uuid`,
          ),
        ).toEqual([]);
      }
    });
  });

  describe('no local override; exceptions only by the HQ officer (OPS-03, Q-16)', () => {
    it('routes a borderline applicant’s exception to the authorized HQ officer, who approves it', async () => {
      const app = await borderline('borderline');
      const requested = await requestException(counsellorA, app.id);
      expect(requested.eligibility.outcome).toBe('exception_requested');
      expect(requested.eligibility.allowedActions).toEqual([]);
      const queue = await listEligibilityExceptions(api.reader, await callerOf(officer), {
        limit: 100,
      });
      expect(queue.items).toContainEqual(
        expect.objectContaining({
          applicationId: app.id,
          handlingTenantId: franchiseA,
          ruleReasonCode: 'checks_borderline',
          requestReasonCode: 'borderline_result',
          requestedBy: counsellorA.personId,
        }),
      );
      const hqView = await readHqEligibility(api.reader, await callerOf(officer), app.id);
      expect(hqView.allowedActions).toEqual(['decide_exception', 'confirm_identity']);
      // Two different HQ officers approve (owner decision 2026-12-24).
      const first = await decide(officer, app.id, {
        decision: 'approve',
        reasonCode: 'meets_program_intent',
      });
      expect(first.eligibility.outcome).toBe('exception_first_approval');
      expect(first.eligibility.decisions.at(-1)?.programAuthorizationId).toBeNull();
      expect(first.eligibility.offerBlockers).toContain('eligibility_not_positive');
      const waiting = await listEligibilityExceptions(api.reader, await callerOf(officerB), {
        limit: 100,
      });
      expect(waiting.items).toContainEqual(
        expect.objectContaining({ applicationId: app.id, firstApprovedBy: officer.personId }),
      );
      // The same officer twice is refused.
      expect(
        await problemOf(
          decide(officer, app.id, { decision: 'approve', reasonCode: 'meets_program_intent' }),
        ),
      ).toEqual({ status: 403, code: 'admissions.eligibility_second_approver_required' });
      const approved = await decide(officerB, app.id, {
        decision: 'approve',
        reasonCode: 'meets_program_intent',
      });
      expect(approved.eligibility.decisions.map((d) => [d.outcome, d.decidedByKind])).toEqual([
        ['not_eligible', 'rule'],
        ['exception_requested', 'person'],
        ['exception_first_approval', 'person'],
        ['exception_approved', 'person'],
      ]);
      expect(approved.eligibility.decisions.at(-1)).toMatchObject({
        decidedBy: officerB.personId,
        reasonCode: 'meets_program_intent',
        programAuthorizationId: authorizationXp,
        ruleVersionId: RULE_IN_FORCE,
      });
      // Off the queue once decided.
      const after = await listEligibilityExceptions(api.reader, await callerOf(officer), {
        limit: 100,
      });
      expect(after.items.map((item) => item.applicationId)).not.toContain(app.id);
    });

    it('never lets the franchise override not_eligible: no re-run, no new finding, no decision', async () => {
      const app = await borderline('no-override');
      expect(await problemOf(evaluate(counsellorA, franchiseA, app.id))).toEqual({
        status: 409,
        code: 'admissions.eligibility_decided',
      });
      expect(
        await problemOf(
          finding(counsellorA, franchiseA, app.id, {
            checkCode: 'english_level',
            finding: 'met',
            method: 'video_call',
          }),
        ),
      ).toEqual({ status: 409, code: 'admissions.eligibility_decided' });
      // The counsellor cannot decide an exception, even through the definer.
      await requestException(counsellorA, app.id);
      const decideFailure = await failureOf(
        withTransactionContext(api.writer, await contextOf(counsellorA), (tx) =>
          tx.execute(
            sql`SELECT admissions.decide_eligibility_exception(${app.id}::uuid, true,
                         'meets_program_intent', ${authorizationXp}::uuid)`,
          ),
        ),
      );
      expect(decideFailure.message).toContain('admissions.application_not_found');
      // No app role writes a decision directly, and history never changes.
      for (const statement of [
        sql`INSERT INTO admissions.eligibility_decisions (application_id, sequence_no,
              rule_version_id, outcome, decided_by_kind, decided_by, acting_tenant_id,
              reason_code, program_authorization_id, check_ids)
            VALUES (${app.id}::uuid, 4, ${RULE_IN_FORCE}::uuid, 'eligible', 'rule',
                    ${counsellorA.personId}::uuid, ${franchiseA}::uuid, 'all_checks_met',
                    ${authorizationXp}::uuid, ARRAY[]::uuid[])`,
        sql`UPDATE admissions.eligibility_decisions SET outcome = 'eligible'
             WHERE application_id = ${app.id}::uuid`,
        sql`DELETE FROM admissions.eligibility_decisions WHERE application_id = ${app.id}::uuid`,
      ]) {
        const failure = await failureOf(
          withTransactionContext(api.writer, await contextOf(counsellorA), (tx) =>
            tx.execute(statement),
          ),
        );
        expect(failure.code).toBe('42501');
      }
      // The table owner's own path is append-only too.
      const ownerFailure = await failureOf(
        asTableOwner(['admissions.eligibility_decisions'], (client) =>
          client.query(
            `UPDATE admissions.eligibility_decisions SET reason_code = 'checks_not_met'
              WHERE application_id = $1`,
            [app.id],
          ),
        ),
      );
      expect(ownerFailure.message).toMatch(/append-only|append_only/);
    });

    it('records a refusal as the officer’s not_eligible, after which the chain has ended', async () => {
      const app = await borderline('refused');
      await requestException(counsellorA, app.id);
      const refused = await decide(officer, app.id, {
        decision: 'refuse',
        reasonCode: 'does_not_meet_criteria',
      });
      expect(refused.eligibility.outcome).toBe('not_eligible');
      expect(refused.eligibility.decisions.at(-1)).toMatchObject({
        decidedByKind: 'person',
        decidedBy: officer.personId,
        programAuthorizationId: null,
      });
      expect(await problemOf(requestException(counsellorA, app.id))).toEqual({
        status: 409,
        code: 'admissions.eligibility_decided',
      });
      expect(
        await problemOf(
          decide(officer, app.id, { decision: 'approve', reasonCode: 'meets_program_intent' }),
        ),
      ).toEqual({ status: 409, code: 'admissions.eligibility_decided' });
    });

    it('lets the second officer refuse after a first approval: the chain ends not eligible', async () => {
      const app = await borderline('second-refuses');
      await requestException(counsellorA, app.id);
      await decide(officer, app.id, { decision: 'approve', reasonCode: 'meets_program_intent' });
      const refused = await decide(officerB, app.id, {
        decision: 'refuse',
        reasonCode: 'does_not_meet_criteria',
      });
      expect(refused.eligibility.decisions.map((d) => d.outcome)).toEqual([
        'not_eligible',
        'exception_requested',
        'exception_first_approval',
        'not_eligible',
      ]);
      expect(refused.eligibility.offerBlockers).toContain('eligibility_not_positive');
    });

    it('refuses an exception decision when none was requested', async () => {
      const app = await borderline('no-request');
      expect(
        await problemOf(
          decide(officer, app.id, { decision: 'approve', reasonCode: 'meets_program_intent' }),
        ),
      ).toEqual({ status: 409, code: 'admissions.eligibility_step_invalid' });
    });

    it('never lets the requester decide the exception (the chain guard), nor staff act on their own application', async () => {
      const app = await borderline('self-decision');
      await requestException(counsellorA, app.id);
      // Past every definer, as the table owner with the requester signed in:
      // the guard trigger still refuses the requester as decider.
      const failure = await failureOf(
        asTableOwner(['admissions.eligibility_decisions'], async (client) => {
          await client.query(`SELECT set_config('app.person_id', $1, true)`, [
            counsellorA.personId,
          ]);
          await client.query(
            `INSERT INTO admissions.eligibility_decisions (application_id, sequence_no,
               rule_version_id, outcome, decided_by_kind, decided_by, acting_tenant_id,
               reason_code, program_authorization_id)
             VALUES ($1, 3, $2, 'exception_first_approval', 'person', $3, $4,
                     'meets_program_intent', NULL)`,
            [app.id, RULE_IN_FORCE, counsellorA.personId, HQ_TENANT_ID],
          );
        }),
      );
      expect(failure.message).toContain('admissions.eligibility_self_decision');
      // Nor may the requester complete an approval another officer began.
      await decide(officer, app.id, { decision: 'approve', reasonCode: 'meets_program_intent' });
      const second = await failureOf(
        asTableOwner(['admissions.eligibility_decisions'], async (client) => {
          await client.query(`SELECT set_config('app.person_id', $1, true)`, [
            counsellorA.personId,
          ]);
          await client.query(
            `INSERT INTO admissions.eligibility_decisions (application_id, sequence_no,
               rule_version_id, outcome, decided_by_kind, decided_by, acting_tenant_id,
               reason_code, program_authorization_id)
             VALUES ($1, 4, $2, 'exception_approved', 'person', $3, $4, 'meets_program_intent',
                     $5)`,
            [app.id, RULE_IN_FORCE, counsellorA.personId, HQ_TENANT_ID, authorizationXp],
          );
        }),
      );
      expect(second.message).toContain('admissions.eligibility_self_decision');
      // A counsellor who applies to their own franchise never acts on it.
      const own = await submittedBy(counsellorC, franchiseC);
      expect(
        await problemOf(
          finding(counsellorC, franchiseC, own, {
            checkCode: 'academic_entry',
            finding: 'met',
            method: 'video_call',
          }),
        ),
      ).toEqual({ status: 403, code: 'admissions.eligibility_self_decision' });
    });

    it('applies the enrollment gate: a suspended franchise gets no positive decision', async () => {
      // Its own franchise: the suspension below must not reach other tests.
      const franchiseG = await newFranchise('XP');
      const counsellorG = await counsellor(franchiseG, 'counsellor-g');
      const toEvaluate = await submitted('gate-evaluate', franchiseG);
      const toApprove = await submitted('gate-approve', franchiseG);
      for (const checkCode of ['academic_entry', 'english_level']) {
        await finding(counsellorG, franchiseG, toEvaluate.id, {
          checkCode,
          finding: 'met',
          method: 'video_call',
        });
      }
      await finding(counsellorG, franchiseG, toApprove.id, {
        checkCode: 'academic_entry',
        finding: 'met',
        method: 'video_call',
      });
      await finding(counsellorG, franchiseG, toApprove.id, {
        checkCode: 'english_level',
        finding: 'borderline',
        method: 'video_call',
      });
      await evaluateEligibility(
        api.writer,
        { caller: await callerOf(counsellorG), tenantId: franchiseG, idempotency: idem(EVALUATE) },
        toApprove.id,
      );
      const body = { reasonCode: 'borderline_result' as const };
      await requestEligibilityException(
        api.writer,
        {
          caller: await callerOf(counsellorG),
          tenantId: franchiseG,
          idempotency: idem(REQUEST, body),
        },
        toApprove.id,
        body,
      );
      await as(
        directorC,
        sql`SELECT core.set_tenant_status(${franchiseG}::uuid, 'suspended', 'setup_step',
                                          'Example reason text')`,
      );
      const refused = await problemOf(
        evaluateEligibility(
          api.writer,
          {
            caller: await callerOf(counsellorG),
            tenantId: franchiseG,
            idempotency: idem(EVALUATE),
          },
          toEvaluate.id,
        ),
      );
      expect(refused.status).toBe(409);
      const approveRefused = await problemOf(
        decide(officer, toApprove.id, { decision: 'approve', reasonCode: 'meets_program_intent' }),
      );
      expect(approveRefused.status).toBe(409);
      // No decision was written by either refusal.
      expect(
        (await readHqEligibility(api.reader, await callerOf(officer), toEvaluate.id)).decisions,
      ).toEqual([]);
      expect(
        (await readHqEligibility(api.reader, await callerOf(officer), toApprove.id)).decisions.map(
          (d) => d.outcome,
        ),
      ).toEqual(['not_eligible', 'exception_requested']);
    });

    it('takes no eligibility step on a withdrawn application', async () => {
      const app = await submitted('withdrawn');
      await withdrawApplication(
        api.writer,
        keyStore,
        write(app.applicant, 'POST /v1/me/applications/{applicationId}/withdraw'),
        app.id,
      );
      expect(
        await problemOf(
          finding(counsellorA, franchiseA, app.id, {
            checkCode: 'academic_entry',
            finding: 'met',
            method: 'video_call',
          }),
        ),
      ).toMatchObject({ status: 404 });
    });
  });

  describe('identity confirmation (Decisions 51)', () => {
    it('blocks the offer until the HQ officer confirms the identity, kept with its method', async () => {
      const app = await submitted('identity');
      for (const checkCode of ['academic_entry', 'english_level']) {
        await finding(counsellorA, franchiseA, app.id, {
          checkCode,
          finding: 'met',
          method: 'video_call',
        });
      }
      const decided = await evaluate(counsellorA, franchiseA, app.id);
      expect(decided.eligibility.offerBlockers).toEqual(['identity_not_confirmed']);
      const failed = await confirmApplicantIdentity(
        api.writer,
        {
          caller: await callerOf(officer),
          idempotency: idem(CONFIRM),
        },
        app.id,
        {
          method: 'document_check',
          result: 'not_confirmed',
          reasonCode: 'document_unreadable',
          documentId: app.identityDocumentId,
        },
      );
      expect(failed.eligibility.offerBlockers).toEqual(['identity_not_confirmed']);
      const confirmed = await confirmApplicantIdentity(
        api.writer,
        { caller: await callerOf(officer), idempotency: idem(CONFIRM) },
        app.id,
        { method: 'video_call', result: 'confirmed', reasonCode: null, documentId: null },
      );
      expect(confirmed.eligibility.offerBlockers).toEqual([]);
      expect(confirmed.eligibility.identityConfirmations.map((c) => [c.method, c.result])).toEqual([
        ['document_check', 'not_confirmed'],
        ['video_call', 'confirmed'],
      ]);
      expect(confirmed.eligibility.identityConfirmations.at(-1)?.confirmedBy).toBe(
        officer.personId,
      );
      // The counsellor sees the same blockers (no offer path skips them).
      const tenantView = await readTenantEligibility(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        app.id,
      );
      expect(tenantView.offerBlockers).toEqual([]);
    });

    it('refuses a document check of anything but the identity document, and any franchise caller', async () => {
      const app = await submitted('identity-walls');
      expect(
        await problemOf(
          confirmApplicantIdentity(
            api.writer,
            { caller: await callerOf(officer), idempotency: idem(CONFIRM) },
            app.id,
            {
              method: 'document_check',
              result: 'confirmed',
              reasonCode: null,
              documentId: app.transcriptId,
            },
          ),
        ),
      ).toEqual({ status: 422, code: 'admissions.identity_document_invalid' });
      const failure = await failureOf(
        withTransactionContext(api.writer, await contextOf(counsellorA), (tx) =>
          tx.execute(
            sql`SELECT admissions.confirm_applicant_identity(${app.id}::uuid, 'video_call',
                                                             'confirmed', NULL, NULL)`,
          ),
        ),
      );
      expect(failure.message).toContain('admissions.application_not_found');
    });
  });

  describe('staff document downloads (CMS-ADM-02, Decisions 51)', () => {
    it('serves HQ academic evidence only while an exception request is open', async () => {
      const app = await borderline('hq-evidence');
      const storage = fakeStorage();
      const hqEvidence = async () =>
        issueStaffDocumentDownload(api.writer, storage, {
          caller: await callerOf(officer),
          tenantId: null,
          applicationId: app.id,
          documentId: app.transcriptId,
          expect: 'evidence',
          enabled: true,
          route: '/v1/applications/:applicationId/documents/:documentId/download',
        });
      expect(await problemOf(hqEvidence())).toMatchObject({ status: 404 });
      await requestException(counsellorA, app.id);
      expect((await hqEvidence()).url).toContain('example-version');
    });

    it('serves the counsellor academic evidence, audited, and never the identity document', async () => {
      const app = await submitted('download');
      const storage = fakeStorage();
      const link = await issueStaffDocumentDownload(api.writer, storage, {
        caller: await callerOf(counsellorA),
        tenantId: franchiseA,
        applicationId: app.id,
        documentId: app.transcriptId,
        expect: 'evidence',
        enabled: true,
        route: '/v1/tenants/:tenantId/applications/:applicationId/documents/:documentId/download',
      });
      expect(link.url).toContain('example-version');
      expect(storage.presigned.at(-1)?.key).toMatch(/^tenants\//);
      const audit = await sealer.writerPool.query(
        `SELECT reason_code FROM audit.events WHERE tenant_id = $1 AND target_id = $2
            AND action = 'admissions.application_document.download_issued'`,
        [franchiseA, app.transcriptId],
      );
      expect(audit.rows).toEqual([{ reason_code: 'academic_evidence' }]);
      expect(
        await problemOf(
          issueStaffDocumentDownload(api.writer, storage, {
            caller: await callerOf(counsellorA),
            tenantId: franchiseA,
            applicationId: app.id,
            documentId: app.identityDocumentId,
            expect: 'evidence',
            enabled: true,
            route:
              '/v1/tenants/:tenantId/applications/:applicationId/documents/:documentId/download',
          }),
        ),
      ).toMatchObject({ status: 404 });
      expect(
        await problemOf(
          issueStaffDocumentDownload(api.writer, storage, {
            caller: await callerOf(counsellorB),
            tenantId: franchiseB,
            applicationId: app.id,
            documentId: app.transcriptId,
            expect: 'evidence',
            enabled: true,
            route:
              '/v1/tenants/:tenantId/applications/:applicationId/documents/:documentId/download',
          }),
        ),
      ).toMatchObject({ status: 404 });
    });

    it('serves the identity document to the HQ identity officer only, from its sensitive key', async () => {
      const app = await submitted('identity-download');
      const storage = fakeStorage();
      await issueStaffDocumentDownload(api.writer, storage, {
        caller: await callerOf(officer),
        tenantId: null,
        applicationId: app.id,
        documentId: app.identityDocumentId,
        expect: 'identity',
        enabled: true,
        route: '/v1/applications/:applicationId/identity-documents/:documentId/download',
      });
      expect(storage.presigned.at(-1)?.key).toMatch(/^sensitive\//);
      // Never through the evidence route (no step-up there), and never
      // evidence through the identity route.
      expect(
        await problemOf(
          issueStaffDocumentDownload(api.writer, storage, {
            caller: await callerOf(officer),
            tenantId: null,
            applicationId: app.id,
            documentId: app.identityDocumentId,
            expect: 'evidence',
            enabled: true,
            route: '/v1/applications/:applicationId/documents/:documentId/download',
          }),
        ),
      ).toMatchObject({ status: 404 });
      expect(
        await problemOf(
          issueStaffDocumentDownload(api.writer, storage, {
            caller: await callerOf(officer),
            tenantId: null,
            applicationId: app.id,
            documentId: app.transcriptId,
            expect: 'identity',
            enabled: true,
            route: '/v1/applications/:applicationId/identity-documents/:documentId/download',
          }),
        ),
      ).toMatchObject({ status: 404 });
      const audit = await sealer.writerPool.query(
        `SELECT reason_code FROM audit.events WHERE tenant_id = $1 AND target_id = $2
            AND action = 'admissions.application_document.download_issued'`,
        [HQ_TENANT_ID, app.identityDocumentId],
      );
      expect(audit.rows).toEqual([{ reason_code: 'identity_document' }]);
    });
  });
  describe('a newer rule version (security review of task 26)', () => {
    /** Brings an approved rule for EX-CERT v1 into force (only this test uses that program). */
    async function ruleForOther(versionNo: number, effectiveFrom: string, codes: string[]) {
      const id = randomUUID();
      const sync = await connect('app_refdata_sync', DB);
      try {
        await sync.query(
          `INSERT INTO curriculum.eligibility_rule_versions (id, program_version_id, version_no,
             status, effective_from, checks, approved_by, approval_ref)
           VALUES ($1, $2, $3, 'approved', $4, $5::jsonb, 'test_fixture', 'fixture')`,
          [
            id,
            OTHER_VERSION,
            versionNo,
            effectiveFrom,
            JSON.stringify(
              codes.map((code) => ({ code, kind: 'academic', evidence: 'transcript' })),
            ),
          ],
        );
      } finally {
        await sync.end();
      }
      return id;
    }

    it('keeps the foreign-credential block of the application under a newer rule version', async () => {
      await ruleForOther(1, '2020-01-01', ['academic_entry']);
      const app = await submitted('foreign-new-rule', franchiseA, OTHER_VERSION);
      await finding(counsellorA, franchiseA, app.id, {
        checkCode: 'academic_entry',
        finding: 'foreign_credential',
        method: 'document',
        documentId: app.transcriptId,
      });
      const newer = await ruleForOther(2, '2025-01-01', ['prior_study', 'english_level']);
      const view = await readTenantEligibility(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        app.id,
      );
      expect(view.rule?.id).toBe(newer);
      expect(
        await problemOf(
          finding(counsellorA, franchiseA, app.id, {
            checkCode: 'prior_study',
            finding: 'met',
            method: 'video_call',
          }),
        ),
      ).toEqual({ status: 409, code: 'admissions.foreign_credential_recorded' });
      // Even with findings for the new checks slipped in as the table owner.
      await asTableOwner(['admissions.eligibility_checks'], (client) =>
        client.query(
          `INSERT INTO admissions.eligibility_checks (application_id, rule_version_id, check_code,
             finding, method, recorded_by, recorded_for_tenant_id)
           VALUES ($1, $2, 'prior_study', 'met', 'video_call', $3, $4),
                  ($1, $2, 'english_level', 'met', 'video_call', $3, $4)`,
          [app.id, newer, counsellorA.personId, franchiseA],
        ),
      );
      expect(await problemOf(evaluate(counsellorA, franchiseA, app.id))).toEqual({
        status: 409,
        code: 'admissions.equivalence_required',
      });
    });
  });
});
