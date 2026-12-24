import { randomUUID } from 'node:crypto';
import type {
  CreateCreditTransferRequest,
  DecideCreditTransferRequest,
  FormAnswers,
  TenantStatus,
} from '@ivu/contracts';
import { HttpException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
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
  asOwnerRole,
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
import { lifecycleReadyFor } from '../../../platform/db/testing/onboarding-fixtures.js';
import { connect, createTestClients } from '../../../platform/db/testing/test-database.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import type { ObjectStorage } from '../../files/index.js';
import { createCalendar, createIntake, createSession } from '../../sis/index.js';
import { transitionRule } from '../../tenancy/index.js';
import {
  acceptPrivacyNotice,
  attachDocument,
  createApplication,
  createCreditTransferRequest,
  decideAppeal,
  decideApplication,
  decideCreditTransfer,
  decideEligibilityException,
  evaluateEligibility,
  fileAppeal,
  issueCreditTransferDocumentDownload,
  listCreditTransferQueue,
  listTenantCreditTransfers,
  readApprovedTransferCredits,
  readCreditTransferCase,
  readTenantEligibility,
  recordEligibilityCheck,
  requestEligibilityException,
  saveDraft,
  submitApplication,
  type ApplicantWrite,
} from '../index.js';

// The equivalence and transfer-credit workflow against the migrated
// database (Milestone 1 task 56 "Done when"; CMS-ADM-06, HEF-02; migrations
// 20261226100000 to 20261226100300): a foreign credential is routed to the
// equivalence workflow; transfer credit appears only after authorized
// academic approval (two different approvers); no mapping is applied
// between frameworks without an approved row; a franchise role cannot
// decide a request; the outcome of a foreign credential feeds the
// eligibility rule of task 26, and nobody overwrites it.
//
// Countries are ISO user-assigned codes (XP), every person, institution and
// value fake. The fixture mappings (refdata/fixtures/curriculum.json): FC-101
// of "Example Foreign College" in US semester hours (at least 3) maps to
// EX101 (in force; a second row ended in 2021), FC-102 to EX102 (retired).

const DB = 'scratch_equivalence';
const PROGRAM_VERSION = '019b2a01-0000-7000-8000-000000000412';
const RULE_IN_FORCE = '019b2a01-0000-7000-8000-000000000501';
/** EX101 v1 and EX102 v1 (7.5 ECTS each) of the program version. */
const EX101 = '019b2a01-0000-7000-8000-000000000302';
const EX102 = '019b2a01-0000-7000-8000-000000000312';
const MAPPING_IN_FORCE = '019b2a01-0000-7000-8000-000000000611';
const MAPPING_RETIRED = '019b2a01-0000-7000-8000-000000000612';
const MAPPING_ENDED = '019b2a01-0000-7000-8000-000000000613';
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
  highestQualification: 'Example foreign diploma',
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
function fakeStorage(): ObjectStorage & { readonly presigned: string[] } {
  const presigned: string[] = [];
  return {
    presigned,
    presignDownload: async (input: { key: string; versionId: string }) => {
      presigned.push(input.key);
      return {
        url: `https://files.example.test/${input.key}?v=${input.versionId}`,
        expiresAt: new Date(Date.now() + 60_000),
      };
    },
  } as unknown as ObjectStorage & { readonly presigned: string[] };
}

const CHECKS = 'POST /v1/tenants/:tenantId/applications/:applicationId/eligibility/checks';
const EVALUATE = 'POST /v1/tenants/:tenantId/applications/:applicationId/eligibility/evaluate';
const REQUEST =
  'POST /v1/tenants/:tenantId/applications/:applicationId/eligibility/exception-request';
const CREATE = 'POST /v1/tenants/:tenantId/applications/:applicationId/credit-transfer-requests';
const DECIDE = 'POST /v1/credit-transfer-requests/:requestId/decision';
const DOWNLOAD = '/v1/credit-transfer-requests/:requestId/document/download';
const EXCEPTION_DECIDE = 'POST /v1/applications/:applicationId/eligibility/exception-decision';
const DECIDE_APP = 'POST /v1/tenants/:tenantId/applications/:applicationId/decisions';
const APPEAL = 'POST /v1/me/applications/:applicationId/appeals';
const DECIDE_APPEAL = 'POST /v1/decision-appeals/:appealId/decision';

describe('equivalence and transfer credit (M1-56, CMS-ADM-06, HEF-02)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let sealer: DatabaseClients;
  let seeded: SeededOperator;
  let privacyOfficer: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
  let officer: FakePerson;
  let approverA: FakePerson;
  let approverB: FakePerson;
  /** An HQ person who is both an admissions officer and an equivalence approver. */
  let dualRole: FakePerson;
  /** A second HQ person with both roles. */
  let dualRoleB: FakePerson;
  let franchiseA: string;
  let franchiseB: string;
  let counsellorA: FakePerson;
  let counsellorB: FakePerson;
  let intakeId: string;
  let tenantCounter = 0;

  async function hqHolder(roleCode: string, ...moreRoles: string[]): Promise<FakePerson> {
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
    for (const more of moreRoles) {
      await bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId,
        roleCode: more,
        requestedBy: seeded.runbookA.personId,
        approvedBy: seeded.runbookB.personId,
      });
    }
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
      programVersionIds: [PROGRAM_VERSION],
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
  function publishedEntry(tenantId: string): Promise<string> {
    let entry = entries.get(tenantId);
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
            [tenantId, id, PROGRAM_VERSION, intakeId, randomUUID(), randomUUID()],
          ),
        );
        return id;
      })();
      entries.set(tenantId, entry);
    }
    return entry;
  }

  async function checkedFile(
    person: FakePerson,
    purpose: 'admissions.evidence' | 'admissions.identity_document',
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
      await client.query(
        `UPDATE core.files SET status = 'available', scan_status = 'clean', scanned_at = now(),
                s3_version_id = 'example-version' WHERE id = $1`,
        [id],
      );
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

  /** A submitted application to a franchise with a transcript, an English test and an identity document. */
  async function submitted(label: string, tenantId = franchiseA): Promise<Submitted> {
    const applicant = await registerFakePerson(api, keyStore, fakeEmail(label));
    const body = { catalogEntryId: await publishedEntry(tenantId) };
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
      {
        caller: await callerOf(counsellorA),
        tenantId: franchiseA,
        idempotency: idem(CHECKS, full),
      },
      applicationId,
      full,
    );
  }

  async function evaluate(applicationId: string) {
    return evaluateEligibility(
      api.writer,
      { caller: await callerOf(counsellorA), tenantId: franchiseA, idempotency: idem(EVALUATE) },
      applicationId,
    );
  }

  async function ask(
    who: FakePerson,
    tenantId: string,
    applicationId: string,
    body: Partial<CreateCreditTransferRequest> & Pick<CreateCreditTransferRequest, 'kind'>,
    key?: IdempotencyRequest,
  ) {
    const full: CreateCreditTransferRequest = {
      targetCourseVersionId: EX101,
      sourceInstitution: 'Example Foreign College',
      sourceCourseCode: null,
      sourceCourseTitle: null,
      sourceCreditsX100: null,
      sourceCreditType: null,
      method: 'video_call',
      documentId: null,
      ...body,
    };
    return createCreditTransferRequest(
      api.writer,
      { caller: await callerOf(who), tenantId, idempotency: key ?? idem(CREATE, full) },
      applicationId,
      full,
    );
  }

  /** A transfer of FC-101 (3 US semester hours) to EX101, from the transcript. */
  async function transfer(app: Submitted, overrides: Partial<CreateCreditTransferRequest> = {}) {
    const asked = await ask(counsellorA, franchiseA, app.id, {
      kind: 'transfer_credit',
      sourceCourseCode: 'FC-101',
      sourceCreditsX100: 300,
      sourceCreditType: 'us_semester_hour',
      method: 'document',
      documentId: app.transcriptId,
      ...overrides,
    });
    return asked.list.items.at(-1)!;
  }

  async function decide(
    who: FakePerson,
    requestId: string,
    body: Partial<DecideCreditTransferRequest> &
      Pick<DecideCreditTransferRequest, 'decision' | 'reasonCode'>,
  ) {
    const full: DecideCreditTransferRequest = { mappingId: null, ...body };
    return decideCreditTransfer(
      api.writer,
      { caller: await callerOf(who), idempotency: idem(DECIDE, full) },
      requestId,
      full,
    );
  }

  /**
   * An application whose English check is met and whose academic check is a
   * foreign credential, already routed (the block takes no later finding).
   */
  async function foreign(label: string): Promise<{ app: Submitted; requestId: string }> {
    const app = await submitted(label);
    await finding(app.id, { checkCode: 'english_level', finding: 'met', method: 'video_call' });
    await finding(app.id, {
      checkCode: 'academic_entry',
      finding: 'foreign_credential',
      method: 'document',
      documentId: app.transcriptId,
    });
    const list = await listTenantCreditTransfers(
      api.reader,
      await callerOf(counsellorA),
      franchiseA,
      app.id,
    );
    return { app, requestId: list.items[0]!.id };
  }

  beforeAll(async () => {
    api = createTestClients('app_api', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    seeded = await seedOperator(DB, api, keyStore);
    privacyOfficer = await hqHolder('privacy_officer');
    directorB = await hqHolder('franchise_director');
    directorC = await hqHolder('franchise_director');
    officer = await hqHolder('admissions_officer');
    approverA = await hqHolder('equivalence_approver');
    approverB = await hqHolder('equivalence_approver');
    dualRole = await hqHolder('admissions_officer', 'equivalence_approver');
    dualRoleB = await hqHolder('admissions_officer', 'equivalence_approver');

    const authorizationXp = randomUUID();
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
  }, 240_000);

  afterAll(async () => {
    await Promise.all([api?.close(), sealer?.close()]);
  });

  describe('a foreign credential (CMS-ADM-06)', () => {
    it('is routed to the equivalence workflow at once and keeps blocking until decided', async () => {
      const { app, requestId } = await foreign('routed');
      const list = await listTenantCreditTransfers(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        app.id,
      );
      expect(list.items).toEqual([
        expect.objectContaining({
          id: requestId,
          kind: 'foreign_credential',
          status: 'submitted',
          checkCode: 'academic_entry',
          method: 'document',
          documentId: app.transcriptId,
          requestedBy: counsellorA.personId,
          decisions: [],
        }),
      ]);
      const queue = await listCreditTransferQueue(api.reader, await callerOf(approverA), {
        limit: 100,
      });
      expect(queue.items).toContainEqual(
        expect.objectContaining({ requestId, applicationId: app.id, status: 'submitted' }),
      );
      expect(await problemOf(evaluate(app.id))).toEqual({
        status: 409,
        code: 'admissions.equivalence_required',
      });
    });

    it('clears the block after two different approvers find it equivalent: the rule then decides', async () => {
      const { app, requestId } = await foreign('equivalent');
      const first = await decide(approverA, requestId, {
        decision: 'approve',
        reasonCode: 'equivalent_qualification',
      });
      expect(first.view.request.status).toBe('first_approval');
      expect(first.view.allowedActions).toEqual([]);
      // One approval is not enough (HEF-02 authorized approval with a second).
      expect(await problemOf(evaluate(app.id))).toEqual({
        status: 409,
        code: 'admissions.equivalence_required',
      });
      expect(
        await problemOf(
          decide(approverA, requestId, {
            decision: 'approve',
            reasonCode: 'equivalent_qualification',
          }),
        ),
      ).toEqual({ status: 403, code: 'admissions.equivalence_second_approver_required' });
      const second = await readCreditTransferCase(api.reader, await callerOf(approverB), requestId);
      expect(second.allowedActions).toEqual(['decide']);
      const done = await decide(approverB, requestId, {
        decision: 'approve',
        reasonCode: 'equivalent_qualification',
      });
      expect(done.view.request.status).toBe('approved');
      expect(done.view.request.decisions.map((d) => [d.outcome, d.decidedBy])).toEqual([
        ['first_approval', approverA.personId],
        ['approved', approverB.personId],
      ]);
      // The result is the check's finding, kept beside the foreign credential.
      const view = await readTenantEligibility(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        app.id,
      );
      expect(
        view.checks
          .filter((check) => check.checkCode === 'academic_entry')
          .map((check) => [check.finding, check.recordedBy]),
      ).toEqual([
        ['foreign_credential', counsellorA.personId],
        ['met', approverB.personId],
      ]);
      const decided = await evaluate(app.id);
      expect(decided.eligibility.decisions.map((d) => [d.outcome, d.reasonCode])).toEqual([
        ['eligible', 'all_checks_met'],
      ]);
      // Off the queue once decided; the decision can never be taken again.
      const queue = await listCreditTransferQueue(api.reader, await callerOf(approverA), {
        limit: 100,
      });
      expect(queue.items.map((item) => item.requestId)).not.toContain(requestId);
    });

    it('records not equivalent as not_met: nobody overwrites it and only the HQ exception route remains', async () => {
      const { app, requestId } = await foreign('not-equivalent');
      const refused = await decide(approverA, requestId, {
        decision: 'refuse',
        reasonCode: 'not_equivalent',
      });
      expect(refused.view.request.status).toBe('refused');
      // Either approver refuses alone; nothing follows a refusal.
      expect(
        await problemOf(
          decide(approverB, requestId, {
            decision: 'approve',
            reasonCode: 'equivalent_qualification',
          }),
        ),
      ).toEqual({ status: 409, code: 'admissions.credit_transfer_decided' });
      // The counsellor cannot replace the approvers' outcome, nor route it again.
      expect(
        await problemOf(
          finding(app.id, { checkCode: 'academic_entry', finding: 'met', method: 'post' }),
        ),
      ).toEqual({ status: 409, code: 'admissions.equivalence_settled' });
      expect(
        await problemOf(
          finding(app.id, {
            checkCode: 'academic_entry',
            finding: 'foreign_credential',
            method: 'post',
          }),
        ),
      ).toEqual({ status: 409, code: 'admissions.equivalence_settled' });
      const decided = await evaluate(app.id);
      expect(decided.eligibility.decisions.map((d) => [d.outcome, d.reasonCode])).toEqual([
        ['not_eligible', 'checks_not_met'],
      ]);
      const body = { reasonCode: 'alternative_evidence' as const };
      const requested = await requestEligibilityException(
        api.writer,
        {
          caller: await callerOf(counsellorA),
          tenantId: franchiseA,
          idempotency: idem(REQUEST, body),
        },
        app.id,
        body,
      );
      expect(requested.eligibility.outcome).toBe('exception_requested');
    });

    it('keeps blocking when a finding was written outside a person session (fail closed)', async () => {
      const app = await submitted('unrouted');
      await finding(app.id, { checkCode: 'english_level', finding: 'met', method: 'post' });
      await asTableOwner(['admissions.eligibility_checks'], (client) =>
        client.query(
          `INSERT INTO admissions.eligibility_checks (application_id, rule_version_id, check_code,
             finding, method, recorded_by, recorded_for_tenant_id)
           VALUES ($1, $2, 'academic_entry', 'foreign_credential', 'post', $3, $4)`,
          [app.id, RULE_IN_FORCE, counsellorA.personId, franchiseA],
        ),
      );
      const list = await listTenantCreditTransfers(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        app.id,
      );
      expect(list.items).toEqual([]);
      expect(await problemOf(evaluate(app.id))).toEqual({
        status: 409,
        code: 'admissions.equivalence_required',
      });
    });
  });

  describe('transfer credit (HEF-02)', () => {
    it('appears only after authorized approval by two different approvers, through an approved mapping', async () => {
      const app = await submitted('transfer');
      const request = await transfer(app, { sourceCourseTitle: 'Example Study Skills' });
      expect(request).toMatchObject({
        kind: 'transfer_credit',
        status: 'submitted',
        target: { courseVersionId: EX101, code: 'EX101', creditsX100: 750, creditType: 'ects' },
        sourceCourseCode: 'FC-101',
        sourceCreditsX100: 300,
        sourceCreditType: 'us_semester_hour',
      });
      const readApproved = () =>
        withTransactionContext(api.reader, staffContext(counsellorA.personId, [franchiseA]), (tx) =>
          readApprovedTransferCredits(tx, app.id),
        );
      expect(await readApproved()).toEqual([]);
      // Only the approved mapping in force fits: never the ended or the retired row.
      const view = await readCreditTransferCase(api.reader, await callerOf(approverA), request.id);
      expect(view.matchingMappings.map((mapping) => mapping.id)).toEqual([MAPPING_IN_FORCE]);
      expect(view.matchingMappings[0]).toMatchObject({
        sourceCreditType: 'us_semester_hour',
        frameworkVersionNo: 1,
        minSourceCreditsX100: 300,
      });
      await decide(approverA, request.id, {
        decision: 'approve',
        reasonCode: 'mapping_applies',
        mappingId: MAPPING_IN_FORCE,
      });
      expect(await readApproved()).toEqual([]);
      const done = await decide(approverB, request.id, {
        decision: 'approve',
        reasonCode: 'mapping_applies',
        mappingId: MAPPING_IN_FORCE,
      });
      expect(done.view.request.decisions.at(-1)).toMatchObject({
        outcome: 'approved',
        mappingId: MAPPING_IN_FORCE,
        awardedCreditsX100: 750,
        awardedCreditType: 'ects',
      });
      expect(await readApproved()).toEqual([
        expect.objectContaining({
          requestId: request.id,
          kind: 'transfer_credit',
          targetCourseVersionId: EX101,
          creditsX100: 750,
          creditType: 'ects',
          approvedBy: approverB.personId,
        }),
      ]);
      // Audited on the HQ stream.
      const audit = await sealer.writerPool.query(
        `SELECT action FROM audit.events WHERE tenant_id = $1 AND target_id = $2
           ORDER BY occurred_at`,
        [HQ_TENANT_ID, request.id],
      );
      expect(audit.rows.map((row) => row.action)).toEqual([
        'admissions.credit_transfer.first_approval_given',
        'admissions.credit_transfer.approved',
      ]);
    });

    it('applies no mapping between frameworks without an approved row in force', async () => {
      const app = await submitted('no-mapping');
      const request = await transfer(app);
      // Between US semester hours and ECTS only a mapping applies.
      expect(
        await problemOf(
          decide(approverA, request.id, { decision: 'approve', reasonCode: 'assessed_equivalent' }),
        ),
      ).toEqual({ status: 422, code: 'admissions.equivalence_mapping_required' });
      // An ended mapping, or one for another course, does not fit.
      for (const mappingId of [MAPPING_ENDED, MAPPING_RETIRED]) {
        expect(
          await problemOf(
            decide(approverA, request.id, {
              decision: 'approve',
              reasonCode: 'mapping_applies',
              mappingId,
            }),
          ),
        ).toEqual({ status: 422, code: 'admissions.equivalence_mapping_invalid' });
      }
      // A retired mapping never fits its own course either.
      const retired = await transfer(app, {
        targetCourseVersionId: EX102,
        sourceCourseCode: 'FC-102',
      });
      const view = await readCreditTransferCase(api.reader, await callerOf(approverA), retired.id);
      expect(view.matchingMappings).toEqual([]);
      expect(
        await problemOf(
          decide(approverA, retired.id, {
            decision: 'approve',
            reasonCode: 'mapping_applies',
            mappingId: MAPPING_RETIRED,
          }),
        ),
      ).toEqual({ status: 422, code: 'admissions.equivalence_mapping_invalid' });
      // Too few source credits: the mapping does not fit.
      const other = await submitted('few-credits');
      const few = await transfer(other, { sourceCreditsX100: 200 });
      expect(
        (await readCreditTransferCase(api.reader, await callerOf(approverA), few.id))
          .matchingMappings,
      ).toEqual([]);
      // Nothing was decided.
      const list = await listTenantCreditTransfers(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        app.id,
      );
      expect(list.items.flatMap((item) => item.decisions)).toEqual([]);
    });

    it('lets the approvers assess a transfer within one framework, and recognise prior learning', async () => {
      const app = await submitted('same-framework');
      const ects = await transfer(app, {
        sourceCourseCode: 'XC-200',
        sourceCreditsX100: 750,
        sourceCreditType: 'ects',
      });
      await decide(approverA, ects.id, { decision: 'approve', reasonCode: 'assessed_equivalent' });
      const done = await decide(approverB, ects.id, {
        decision: 'approve',
        reasonCode: 'assessed_equivalent',
      });
      expect(done.view.request.status).toBe('approved');
      // An assessment never awards more credit than the applicant earned.
      const short = await transfer(app, {
        targetCourseVersionId: EX102,
        sourceCourseCode: 'XC-100',
        sourceCreditsX100: 100,
        sourceCreditType: 'ects',
      });
      expect(
        await problemOf(
          decide(approverA, short.id, { decision: 'approve', reasonCode: 'assessed_equivalent' }),
        ),
      ).toEqual({ status: 422, code: 'admissions.equivalence_credits_short' });
      await decide(approverA, short.id, { decision: 'refuse', reasonCode: 'level_not_comparable' });
      const prior = await ask(counsellorA, franchiseA, app.id, {
        kind: 'prior_learning',
        targetCourseVersionId: EX102,
        sourceInstitution: 'Example Employer',
        method: 'post',
      });
      const priorId = prior.list.items.at(-1)!.id;
      // A prior-learning approval meets the course's outcomes, nothing else.
      expect(
        await problemOf(
          decide(approverA, priorId, { decision: 'approve', reasonCode: 'assessed_equivalent' }),
        ),
      ).toEqual({ status: 422, code: 'admissions.equivalence_reason_invalid' });
      await decide(approverA, priorId, {
        decision: 'approve',
        reasonCode: 'learning_outcomes_met',
      });
      const recognised = await decide(approverB, priorId, {
        decision: 'approve',
        reasonCode: 'learning_outcomes_met',
      });
      expect(recognised.view.request.decisions.at(-1)).toMatchObject({
        outcome: 'approved',
        awardedCreditsX100: 750,
        awardedCreditType: 'ects',
      });
    });

    it('spends one source course’s credits once and keeps its credits consistent', async () => {
      const app = await submitted('credits-once');
      // 7.50 ECTS of one source course cover one 7.50 ECTS course, not two.
      const first = await transfer(app, {
        sourceCourseCode: 'XC-300',
        sourceCreditsX100: 750,
        sourceCreditType: 'ects',
      });
      // The same course stated with other credits is refused.
      expect(
        await problemOf(
          transfer(app, {
            targetCourseVersionId: EX102,
            sourceCourseCode: 'xc 300',
            sourceCreditsX100: 1500,
            sourceCreditType: 'ects',
          }),
        ),
      ).toEqual({ status: 422, code: 'admissions.credit_transfer_source_inconsistent' });
      // Another spelling of the same course is the same course.
      const second = await transfer(app, {
        targetCourseVersionId: EX102,
        sourceInstitution: 'example FOREIGN college',
        sourceCourseCode: 'XC.300',
        sourceCreditsX100: 750,
        sourceCreditType: 'ects',
      });
      await decide(approverA, first.id, { decision: 'approve', reasonCode: 'assessed_equivalent' });
      const view = await readCreditTransferCase(api.reader, await callerOf(approverB), second.id);
      expect(view.siblingRequests).toEqual([
        {
          requestId: first.id,
          targetCourseVersionId: EX101,
          status: 'first_approval',
          mappingId: null,
          sourceInstitution: 'Example Foreign College',
          sourceCourseCode: 'XC-300',
          sourceCreditsX100: 750,
          sourceCreditType: 'ects',
          sameSourceCourse: true,
        },
      ]);
      // An invisible character never makes a second spelling: the table refuses it.
      const other = await submitted('invisible-spelling');
      await expect(
        transfer(other, {
          sourceInstitution: 'Example\u200bForeign College',
          sourceCourseCode: 'XC-300',
          sourceCreditsX100: 750,
          sourceCreditType: 'ects',
        }),
      ).rejects.toMatchObject({
        // Both the shape and the canonical check refuse it; either answers.
        cause: {
          constraint: expect.stringMatching(
            /^credit_transfer_requests_institution_(?:shape|canonical)$/,
          ),
        },
      });
      // Even a first approval holds the credits.
      expect(
        await problemOf(
          decide(approverB, second.id, { decision: 'approve', reasonCode: 'assessed_equivalent' }),
        ),
      ).toEqual({ status: 409, code: 'admissions.equivalence_credits_exhausted' });
      // A refusal frees them.
      await decide(approverB, first.id, { decision: 'refuse', reasonCode: 'level_not_comparable' });
      const freed = await decide(approverB, second.id, {
        decision: 'approve',
        reasonCode: 'assessed_equivalent',
      });
      expect(freed.view.request.status).toBe('first_approval');
    });

    it('refuses a duplicate live request, a course outside the program and an identity document', async () => {
      const app = await submitted('request-rules');
      await transfer(app);
      expect(await problemOf(transfer(app))).toEqual({
        status: 409,
        code: 'admissions.credit_transfer_duplicate',
      });
      expect(await problemOf(transfer(app, { targetCourseVersionId: randomUUID() }))).toEqual({
        status: 422,
        code: 'admissions.credit_transfer_course_invalid',
      });
      expect(
        await problemOf(
          transfer(app, { targetCourseVersionId: EX102, documentId: app.identityDocumentId }),
        ),
      ).toEqual({ status: 422, code: 'admissions.credit_transfer_document_invalid' });
      expect(
        await problemOf(
          transfer(app, { targetCourseVersionId: EX102, sourceCreditType: 'ext:unknown' }),
        ),
      ).toEqual({ status: 422, code: 'admissions.credit_transfer_invalid' });
    });

    it('answers a replayed request from its key without a second row', async () => {
      const app = await submitted('replay');
      const body: CreateCreditTransferRequest = {
        kind: 'prior_learning',
        targetCourseVersionId: EX101,
        sourceInstitution: 'Example Employer',
        sourceCourseCode: null,
        sourceCourseTitle: null,
        sourceCreditsX100: null,
        sourceCreditType: null,
        method: 'video_call',
        documentId: null,
      };
      const key = idem(CREATE, body);
      const first = await ask(counsellorA, franchiseA, app.id, body, key);
      const again = await ask(counsellorA, franchiseA, app.id, body, key);
      expect(again.outcome.replayed).toBe(true);
      expect(again.list.items.map((item) => item.id)).toEqual(
        first.list.items.map((item) => item.id),
      );
    });
  });

  describe('one spelling per source course (push review of PR #109)', () => {
    it('keys a no-break space and a decomposed accent as the same course, and stores neither', async () => {
      const keys = await withTransactionContext(
        api.reader,
        staffContext(counsellorA.personId, [franchiseA]),
        (tx) =>
          tx.execute<{ nbsp: boolean; nfd: boolean }>(
            sql`SELECT admissions.source_course_key(${'\u00a0Example Foreign College'}, 'XC-300')
                         = admissions.source_course_key('Example Foreign College', 'XC-300') AS nbsp,
                       admissions.source_course_key(${'Example Cafe\u0301 College'}, 'XC-300')
                         = admissions.source_course_key(${'Example Caf\u00e9 College'}, 'XC-300') AS nfd`,
          ),
      );
      expect(keys.rows[0]).toEqual({ nbsp: true, nfd: true });
      const app = await submitted('canonical-spelling');
      for (const sourceInstitution of [
        '\u00a0Example Foreign College',
        'Example Cafe\u0301 College',
        'Example\u2003Foreign College',
        'Example Foreign Colle\u034fge',
        'Example Foreign College\ufe0f',
      ]) {
        await expect(
          transfer(app, {
            sourceInstitution,
            sourceCourseCode: 'XC-300',
            sourceCreditsX100: 750,
            sourceCreditType: 'ects',
          }),
        ).rejects.toMatchObject({
          cause: { constraint: 'credit_transfer_requests_institution_canonical' },
        });
      }
      // The canonical NFC spelling is taken.
      const taken = await transfer(app, {
        sourceInstitution: 'Example Caf\u00e9 College',
        sourceCourseCode: 'XC-300',
        sourceCreditsX100: 750,
        sourceCreditType: 'ects',
      });
      expect(taken.sourceInstitution).toBe('Example Caf\u00e9 College');
    });
  });

  describe('the exception stays independent (CMS-ADM-03, Decisions 50)', () => {
    it('refuses an exception decision by anyone who took part in the application’s equivalence', async () => {
      const { app, requestId } = await foreign('exception-independence');
      // One HQ person who is also an admissions officer refuses the credential.
      await decide(dualRole, requestId, { decision: 'refuse', reasonCode: 'not_equivalent' });
      await evaluate(app.id);
      const request = { reasonCode: 'alternative_evidence' as const };
      await requestEligibilityException(
        api.writer,
        {
          caller: await callerOf(counsellorA),
          tenantId: franchiseA,
          idempotency: idem(REQUEST, request),
        },
        app.id,
        request,
      );
      const exceptionDecision = (
        who: FakePerson,
        body:
          | { decision: 'approve'; reasonCode: 'alternative_evidence' }
          | { decision: 'refuse'; reasonCode: 'insufficient_evidence' },
      ) =>
        callerOf(who).then((caller) =>
          decideEligibilityException(
            api.writer,
            { caller, idempotency: idem(EXCEPTION_DECIDE, body) },
            app.id,
            body,
          ),
        );
      for (const body of [
        { decision: 'approve' as const, reasonCode: 'alternative_evidence' as const },
        { decision: 'refuse' as const, reasonCode: 'insufficient_evidence' as const },
      ]) {
        expect(await problemOf(exceptionDecision(dualRole, body))).toEqual({
          status: 403,
          code: 'admissions.exception_independence_required',
        });
      }
      // An officer with no part takes the first approval.
      const first = await exceptionDecision(officer, {
        decision: 'approve',
        reasonCode: 'alternative_evidence',
      });
      expect(first.eligibility.outcome).toBe('exception_first_approval');
      // Nor may they complete it.
      expect(
        await problemOf(
          exceptionDecision(dualRole, { decision: 'approve', reasonCode: 'alternative_evidence' }),
        ),
      ).toEqual({ status: 403, code: 'admissions.exception_independence_required' });
    });

    it('counts a part in any credit-transfer request of the application, and keeps the other order too', async () => {
      const { app, requestId } = await foreign('exception-any-request');
      await decide(approverA, requestId, { decision: 'refuse', reasonCode: 'not_equivalent' });
      await evaluate(app.id);
      const request = { reasonCode: 'alternative_evidence' as const };
      await requestEligibilityException(
        api.writer,
        {
          caller: await callerOf(counsellorA),
          tenantId: franchiseA,
          idempotency: idem(REQUEST, request),
        },
        app.id,
        request,
      );
      const approve = { decision: 'approve' as const, reasonCode: 'alternative_evidence' as const };
      // The other order: an exception approver never decides the equivalence.
      await decideEligibilityException(
        api.writer,
        { caller: await callerOf(dualRole), idempotency: idem(EXCEPTION_DECIDE, approve) },
        app.id,
        approve,
      );
      const transferRequest = await transfer(app);
      expect(
        await problemOf(
          decide(dualRole, transferRequest.id, {
            decision: 'approve',
            reasonCode: 'mapping_applies',
            mappingId: MAPPING_IN_FORCE,
          }),
        ),
      ).toEqual({ status: 403, code: 'admissions.exception_independence_required' });
      // A decider of an unrelated transfer-credit request never completes the exception.
      await decide(dualRoleB, transferRequest.id, {
        decision: 'approve',
        reasonCode: 'mapping_applies',
        mappingId: MAPPING_IN_FORCE,
      });
      expect(
        await problemOf(
          decideEligibilityException(
            api.writer,
            { caller: await callerOf(dualRoleB), idempotency: idem(EXCEPTION_DECIDE, approve) },
            app.id,
            approve,
          ),
        ),
      ).toEqual({ status: 403, code: 'admissions.exception_independence_required' });
    });
  });

  describe('who decides (HEF-02, AGENTS.md section 4)', () => {
    it('never lets a franchise role, an admissions officer or the requester decide', async () => {
      const app = await submitted('who-decides');
      const request = await transfer(app);
      const refuse = { decision: 'refuse', reasonCode: 'insufficient_evidence' } as const;
      // The counsellor has no HQ scope: not found.
      expect(await problemOf(decide(counsellorA, request.id, refuse))).toMatchObject({
        status: 404,
      });
      // An HQ admissions officer lacks the equivalence code: the database refuses.
      expect(await problemOf(decide(officer, request.id, refuse))).toEqual({
        status: 403,
        code: 'admissions.permission_denied',
      });
      // Past the route, the database refuses a caller without the code even
      // with HQ in the transaction's scope.
      await expect(
        withTransactionContext(
          api.writer,
          staffContext(counsellorA.personId, [HQ_TENANT_ID]),
          (tx) =>
            tx.execute(
              sql`SELECT admissions.decide_credit_transfer(${request.id}::uuid, false,
                     'insufficient_evidence', NULL)`,
            ),
        ),
      ).rejects.toThrow();
      const list = await listTenantCreditTransfers(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        app.id,
      );
      expect(list.items[0]!.decisions).toEqual([]);
    });

    it('keeps another franchise out (404) and the history append-only', async () => {
      const app = await submitted('walls');
      const request = await transfer(app);
      expect(
        await problemOf(
          listTenantCreditTransfers(api.reader, await callerOf(counsellorB), franchiseB, app.id),
        ),
      ).toMatchObject({ status: 404 });
      expect(
        await problemOf(
          ask(counsellorB, franchiseB, app.id, { kind: 'prior_learning', method: 'post' }),
        ),
      ).toMatchObject({ status: 404 });
      const rows = await withTransactionContext(
        api.reader,
        staffContext(counsellorB.personId, [franchiseB]),
        (tx) =>
          tx.execute<{ one: number }>(
            sql`SELECT 1 AS one FROM admissions.credit_transfer_requests
                 WHERE id = ${request.id}::uuid`,
          ),
      );
      expect(rows.rows).toEqual([]);
      await decide(approverA, request.id, { decision: 'refuse', reasonCode: 'not_equivalent' });
      await expect(
        asTableOwner(['admissions.credit_transfer_decisions'], (client) =>
          client.query(
            `UPDATE admissions.credit_transfer_decisions SET reason_code = 'insufficient_evidence'
              WHERE request_id = $1`,
            [request.id],
          ),
        ),
      ).rejects.toThrow();
      await expect(
        asTableOwner(['admissions.credit_transfer_requests'], (client) =>
          client.query(`DELETE FROM admissions.credit_transfer_requests WHERE id = $1`, [
            request.id,
          ]),
        ),
      ).rejects.toThrow();
    });
  });

  describe('the HQ reads (tenant walls)', () => {
    it('answers 404 to a franchise caller for the queue and one request', async () => {
      const app = await submitted('hq-reads');
      const request = await transfer(app);
      expect(
        await problemOf(
          listCreditTransferQueue(api.reader, await callerOf(counsellorA), { limit: 10 }),
        ),
      ).toMatchObject({ status: 404 });
      expect(
        await problemOf(
          readCreditTransferCase(api.reader, await callerOf(counsellorA), request.id),
        ),
      ).toMatchObject({ status: 404 });
      // The applicant's own request never reaches them as a case.
      expect(
        await problemOf(
          readCreditTransferCase(api.reader, await callerOf(app.applicant), request.id),
        ),
      ).toMatchObject({ status: 404 });
    });
  });

  describe('the appeal stays independent (Decisions 50)', () => {
    it('refuses an appeal decision by anyone who took part in the application’s equivalence', async () => {
      const app = await submitted('appeal-independence');
      const request = await transfer(app);
      // One HQ person may hold both roles; their approval is a part in the record.
      await decide(dualRole, request.id, {
        decision: 'approve',
        reasonCode: 'mapping_applies',
        mappingId: MAPPING_IN_FORCE,
      });
      const reject = { toStatus: 'rejected' as const, reasonCode: 'cohort_full' as const };
      await decideApplication(
        api.writer,
        {
          caller: await callerOf(counsellorA),
          tenantId: franchiseA,
          idempotency: idem(DECIDE_APP, reject),
        },
        app.id,
        reject,
      );
      const grounds = { groundsCode: 'new_evidence' as const };
      const filed = await fileAppeal(
        api.writer,
        { caller: { personId: app.applicant.personId }, idempotency: idem(APPEAL, grounds) },
        app.id,
        grounds.groundsCode,
      );
      const appealId = filed.view.appeals[0]!.id;
      const dismiss = { decision: 'dismiss' as const, reasonCode: 'decision_stands' as const };
      expect(
        await problemOf(
          decideAppeal(
            api.writer,
            { caller: await callerOf(dualRole), idempotency: idem(DECIDE_APPEAL, dismiss) },
            appealId,
            dismiss,
          ),
        ),
      ).toEqual({ status: 403, code: 'admissions.appeal_independence_required' });
      // An officer with no part decides it.
      const dismissed = await decideAppeal(
        api.writer,
        { caller: await callerOf(officer), idempotency: idem(DECIDE_APPEAL, dismiss) },
        appealId,
        dismiss,
      );
      expect(dismissed.view.appeals[0]).toMatchObject({ status: 'dismissed' });
    });
  });

  describe('the evidence download (CMS-ADM-02, Decisions 51)', () => {
    it('serves the approver the undecided request’s evidence, audited, and nothing after the decision', async () => {
      const app = await submitted('evidence');
      const request = await transfer(app);
      const storage = fakeStorage();
      const link = await issueCreditTransferDocumentDownload(api.writer, storage, {
        caller: await callerOf(approverA),
        requestId: request.id,
        route: DOWNLOAD,
        enabled: true,
      });
      expect(link.url).toContain('example-version');
      const audit = await sealer.writerPool.query(
        `SELECT reason_code, category FROM audit.events WHERE tenant_id = $1 AND target_id = $2
            AND action = 'admissions.credit_transfer_document.download_issued'`,
        [HQ_TENANT_ID, request.id],
      );
      expect(audit.rows).toEqual([{ reason_code: 'academic_evidence', category: 'data_access' }]);
      // Never to a franchise caller or an HQ role without the code.
      for (const who of [counsellorA, officer]) {
        expect(
          await problemOf(
            issueCreditTransferDocumentDownload(api.writer, storage, {
              caller: await callerOf(who),
              requestId: request.id,
              route: DOWNLOAD,
              enabled: true,
            }),
          ),
        ).toMatchObject({ status: 404 });
      }
      await decide(approverA, request.id, { decision: 'refuse', reasonCode: 'not_equivalent' });
      expect(
        await problemOf(
          issueCreditTransferDocumentDownload(api.writer, storage, {
            caller: await callerOf(approverB),
            requestId: request.id,
            route: DOWNLOAD,
            enabled: true,
          }),
        ),
      ).toMatchObject({ status: 404 });
    });

    it('serves nothing once the application is closed (the request can no longer be decided)', async () => {
      const app = await submitted('evidence-closed');
      const request = await transfer(app);
      const reject = { toStatus: 'rejected' as const, reasonCode: 'cohort_full' as const };
      await decideApplication(
        api.writer,
        {
          caller: await callerOf(counsellorA),
          tenantId: franchiseA,
          idempotency: idem(DECIDE_APP, reject),
        },
        app.id,
        reject,
      );
      expect(
        await problemOf(
          issueCreditTransferDocumentDownload(api.writer, fakeStorage(), {
            caller: await callerOf(approverA),
            requestId: request.id,
            route: DOWNLOAD,
            enabled: true,
          }),
        ),
      ).toMatchObject({ status: 404 });
    });
  });

  describe('a rule version approved later (domain review of task 56)', () => {
    /** Brings a newer approved rule with the same checks into force. */
    async function newerRule(versionNo: number, effectiveFrom: string): Promise<string> {
      const id = randomUUID();
      const sync = await connect('app_refdata_sync', DB);
      try {
        await sync.query(
          `INSERT INTO curriculum.eligibility_rule_versions (id, program_version_id, version_no,
             status, effective_from, checks, approved_by, approval_ref)
           VALUES ($1, $2, $3, 'approved', $4, $5::jsonb, 'test_fixture', 'fixture')`,
          [
            id,
            PROGRAM_VERSION,
            versionNo,
            effectiveFrom,
            JSON.stringify([
              { code: 'academic_entry', kind: 'academic', evidence: 'transcript' },
              { code: 'english_level', kind: 'language', evidence: 'english_test' },
            ]),
          ],
        );
      } finally {
        await sync.end();
      }
      return id;
    }

    // The last tests of the file: every later application would use the newer rules.
    it('counts the result under the rule in force, and lets it be carried, never changed, into a newer one', async () => {
      const { app, requestId } = await foreign('newer-rule');
      // A rule approved between the finding and the decision.
      const before = await newerRule(3, '2021-01-01');
      await decide(approverA, requestId, {
        decision: 'approve',
        reasonCode: 'equivalent_qualification',
      });
      await decide(approverB, requestId, {
        decision: 'approve',
        reasonCode: 'equivalent_qualification',
      });
      const academicMet = async () =>
        (
          await readTenantEligibility(api.reader, await callerOf(counsellorA), franchiseA, app.id)
        ).checks
          .filter((check) => check.checkCode === 'academic_entry' && check.finding === 'met')
          .map((check) => check.ruleVersionId);
      expect(await academicMet()).toEqual([before]);
      // A rule approved after the decision: the counsellor may only repeat the result.
      const after = await newerRule(4, '2022-01-01');
      expect(
        await problemOf(
          finding(app.id, { checkCode: 'academic_entry', finding: 'not_met', method: 'post' }),
        ),
      ).toEqual({ status: 409, code: 'admissions.equivalence_settled' });
      await finding(app.id, { checkCode: 'academic_entry', finding: 'met', method: 'post' });
      expect(await academicMet()).toEqual([before, after]);
      await finding(app.id, { checkCode: 'english_level', finding: 'met', method: 'post' });
      const decided = await evaluate(app.id);
      expect(decided.eligibility.decisions.map((d) => [d.outcome, d.ruleVersionId])).toEqual([
        ['eligible', after],
      ]);
    });

    it('keeps a refused foreign credential blocking when a newer rule drops its check (fail closed)', async () => {
      const { app, requestId } = await foreign('refused-renamed');
      await decide(approverA, requestId, { decision: 'refuse', reasonCode: 'not_equivalent' });
      // The not_met result is what the rule in force evaluates.
      expect(
        await problemOf(
          finding(app.id, { checkCode: 'academic_entry', finding: 'met', method: 'post' }),
        ),
      ).toEqual({ status: 409, code: 'admissions.equivalence_settled' });
      // A newer rule renames the refused check: the refusal must not vanish.
      const sync = await connect('app_refdata_sync', DB);
      try {
        await sync.query(
          `INSERT INTO curriculum.eligibility_rule_versions (id, program_version_id, version_no,
             status, effective_from, checks, approved_by, approval_ref)
           VALUES ($1, $2, 5, 'approved', '2023-01-01', $3::jsonb, 'test_fixture', 'fixture')`,
          [
            randomUUID(),
            PROGRAM_VERSION,
            JSON.stringify([
              { code: 'academic_entry_renamed', kind: 'academic', evidence: 'transcript' },
              { code: 'english_level', kind: 'language', evidence: 'english_test' },
            ]),
          ],
        );
      } finally {
        await sync.end();
      }
      expect(
        await problemOf(
          finding(app.id, { checkCode: 'academic_entry_renamed', finding: 'met', method: 'post' }),
        ),
      ).toEqual({ status: 409, code: 'admissions.foreign_credential_recorded' });
      // The renamed check can never get a finding, so the rule cannot decide.
      expect(await problemOf(evaluate(app.id))).toEqual({
        status: 409,
        code: 'admissions.eligibility_checks_missing',
      });
      const view = await readTenantEligibility(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        app.id,
      );
      expect(view.decisions).toEqual([]);
    });
  });
});
