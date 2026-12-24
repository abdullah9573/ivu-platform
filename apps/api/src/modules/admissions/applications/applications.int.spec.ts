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
  selfContext,
  staffContext,
  type FakePerson,
  type SeededOperator,
} from '../../../platform/db/testing/identity-fixtures.js';
import { lifecycleReadyFor } from '../../../platform/db/testing/onboarding-fixtures.js';
import { connect, createTestClients } from '../../../platform/db/testing/test-database.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import {
  approveRequestErasure,
  confirmErasureTask,
  createSelfRequest,
  placeLegalHold,
  planRequestErasure,
  readPrivacyRequest,
  releaseLegalHold,
  requestLegalHoldRelease,
  resumeErasure,
  verifyIdentity,
} from '../../privacy/index.js';
import { createIntake, createCalendar, createSession } from '../../sis/index.js';
import { transitionRule } from '../../tenancy/index.js';
import {
  acceptPrivacyNotice,
  attachDocument,
  createApplication,
  createLead,
  completeLinkRelease,
  decideDuplicatePerson,
  listDuplicatePersons,
  readDuplicatePerson,
  readLead,
  listTenantApplications,
  readOwnApplication,
  readPrivacyNotice,
  requestLinkRelease,
  withdrawLinkRelease,
  readTenantApplication,
  reassignApplication,
  flagOpenDuplicatePersons,
  reconcileApplicantLinks,
  unindexWithdrawnApplicants,
  shredReleasedConvertedLeads,
  saveDraft,
  stepLead,
  submitApplication,
  withdrawApplication,
  withdrawLeadConsent,
  type ApplicantWrite,
  type DuplicatePersonAction,
} from '../index.js';

// Applications and documents against the migrated database (Milestone 1
// task 24 "Done when"; CMS-ADM-02, OPS-01, OPS-02, REG-01; migrations
// 20261223130000 to 20261223130400): an incomplete application is refused
// at submit with its missing fields and a complete one is accepted; another
// applicant's application answers 404; a reference number alone reads
// nothing; an identity document sent as `admissions.evidence` is refused;
// the handling tenant comes from the catalog entry; the person link, the
// lead conversion, HQ's reassignment and the database walls.
//
// Countries are ISO user-assigned codes (XP, XQ), every person, signatory
// and value fake. The intake closes in 2099, so no answer depends on the
// date the tests run; the clock of the age rule is injected.

const DB = 'scratch_applications';
const PROGRAM_VERSION = '019b2a01-0000-7000-8000-000000000412';
const AWARDING_BODY = 'Imperial Virtual University';
/** The fixture notice for application processing (refdata/fixtures/privacy.json). */
const APPLICANT_NOTICE = '019b2a03-0000-7000-8000-000000000302';
/** The fixture notice for contacting leads. */
const LEAD_NOTICE = '019b2a03-0000-7000-8000-000000000202';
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
/** The injected clock: a day in 2026. */
const NOW = () => new Date('2026-12-23T12:00:00Z');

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

/** Runs `work` as the owner of a table, past its guards (FORCE lifted for this transaction). */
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
    for (const table of tables) await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

async function problemOf(call: Promise<unknown>): Promise<{
  status: number;
  code: unknown;
  errors: unknown;
}> {
  try {
    await call;
  } catch (error) {
    if (error instanceof HttpException) {
      const body = error.getResponse() as { code?: unknown; errors?: unknown };
      return { status: error.getStatus(), code: body.code, errors: body.errors };
    }
    throw error;
  }
  throw new Error('expected the call to fail');
}

const COMPLETE: FormAnswers = {
  countryOfResidence: 'XP',
  birthDate: '2000-05-20',
  highestQualification: 'Example secondary diploma',
  alternativeVerification: null,
};

describe('applications and documents (M1-24, CMS-ADM-02)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let sealer: DatabaseClients;
  let worker: DatabaseClients;
  let seeded: SeededOperator;
  let privacyOfficer: FakePerson;
  let privacyOfficerB: FakePerson;
  let franchiseQ: string;
  let franchiseC: string;
  let counsellorC: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
  let officer: FakePerson;
  let franchiseA: string;
  let franchiseB: string;
  let counsellorA: FakePerson;
  let counsellorB: FakePerson;
  let intakeId: string;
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

  async function asSelf(person: FakePerson, query: SQL): Promise<Record<string, unknown>[]> {
    const result = await withTransactionContext(api.writer, selfContext(person.personId), (tx) =>
      tx.execute<Record<string, unknown>>(query),
    );
    return result.rows;
  }

  /** An active franchise in `country`, allowed by the gate for the fixture program. */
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
      // Two franchises recruit in the same country (a reassignment target).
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

  /** The market of each test franchise (its entry's country). */
  const marketOf = (tenantId: string) => (tenantId === franchiseQ ? 'XQ' : 'XP');

  /** One live entry per tenant, intake and market: each franchise's is made once. */
  const entries = new Map<string, Promise<string>>();
  function publishedEntry(tenantId: string): Promise<string> {
    let entry = entries.get(tenantId);
    if (entry === undefined) {
      entry = newPublishedEntry(tenantId, marketOf(tenantId));
      entries.set(tenantId, entry);
    }
    return entry;
  }

  /** A catalog entry published now for the tenant, written as its owner with the real intake. */
  async function newPublishedEntry(tenantId: string, country = 'XP'): Promise<string> {
    const id = randomUUID();
    await asTableOwner(['admissions.catalog_entries'], (client) =>
      client.query(
        `INSERT INTO admissions.catalog_entries (tenant_id, id, program_version_id, intake_id,
           country_code, delivery_mode, published_from, status, program_authorization_id,
           created_by, published_by, published_at)
         VALUES ($1, $2, $3, $4, $5, 'online', '2020-01-01T00:00:00Z', 'published', $6, $7, $7,
                 now())`,
        [tenantId, id, PROGRAM_VERSION, intakeId, country, randomUUID(), randomUUID()],
      ),
    );
    return id;
  }

  /** An upload of the applicant's own, already checked by the worker (written as core's owner). */
  async function checkedFile(
    person: FakePerson,
    purpose: 'admissions.evidence' | 'admissions.identity_document',
    status: 'available' | 'uploaded' = 'available',
  ): Promise<string> {
    const id = randomUUID();
    await asTableOwner(['core.files'], async (client) => {
      // The status steps of task 6, as the worker takes them.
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

  async function draftFor(person: FakePerson, entryId: string) {
    const body = { catalogEntryId: entryId };
    return createApplication(
      api.writer,
      keyStore,
      write(person, 'POST /v1/me/applications', body),
      body,
      NOW,
    );
  }

  /** A draft with every piece the submission needs. */
  async function completeDraft(person: FakePerson, entryId: string, answers = COMPLETE) {
    const created = await draftFor(person, entryId);
    const id = created.application.id;
    const saved = await saveDraft(
      api.writer,
      keyStore,
      write(person, 'PATCH /v1/me/applications/{applicationId}'),
      id,
      { formAnswers: answers, rowVersion: created.application.rowVersion },
      NOW,
    );
    const accepted = await acceptPrivacyNotice(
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
    return { id, rowVersion: accepted.application.rowVersion };
  }

  function submit(person: FakePerson, id: string) {
    return submitApplication(
      api.writer,
      keyStore,
      write(person, 'POST /v1/me/applications/{applicationId}/submit'),
      id,
      NOW,
    );
  }

  /** Whether a person has an identity HMAC (read as the table owner, task 25). */
  async function identityOf(personId: string): Promise<{ indexed: boolean; status: string }> {
    return asTableOwner(['core.persons'], async (client) => {
      const { rows } = await client.query<{ indexed: boolean; status: string }>(
        `SELECT identity_hmac IS NOT NULL AND pg_catalog.length(identity_hmac) = 32
                  AND identity_hmac_key_version >= 1 AS indexed, status
           FROM core.persons WHERE id = $1`,
        [personId],
      );
      return rows[0]!;
    });
  }

  beforeAll(async () => {
    api = createTestClients('app_api', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    worker = createTestClients('app_worker', DB);
    seeded = await seedOperator(DB, api, keyStore);
    privacyOfficer = await hqHolder('privacy_officer');
    privacyOfficerB = await hqHolder('privacy_officer');
    directorB = await hqHolder('franchise_director');
    directorC = await hqHolder('franchise_director');
    officer = await hqHolder('admissions_officer');

    const sync = await connect('app_refdata_sync', DB);
    try {
      await sync.query('BEGIN');
      for (const code of ['XP', 'XQ']) {
        await sync.query(
          `INSERT INTO ref.countries (code, name, default_currency, default_timezone)
           VALUES ($1, $2, 'XTS', 'UTC') ON CONFLICT DO NOTHING`,
          [code, `Example Country ${code}`],
        );
        await sync.query(
          `INSERT INTO compliance.country_policies (id, country_code, version_no, launch_status,
             residency_rule, effective_from, approved_by, approval_ref, legal_review, signoffs)
           VALUES ($1, $2, 1, 'approved', 'none', '2020-01-01', 'test_fixture', 'fixture',
                   $3::jsonb, $4::jsonb)`,
          [randomUUID(), code, review(), signoffs()],
        );
        const authorization = randomUUID();
        await sync.query(
          `INSERT INTO compliance.program_authorizations (id, program_version_id, country_code,
             delivery_mode, awarding_body, qualification_level, recognition_notes, valid_from,
             approved_by, approval_ref, signoffs)
           VALUES ($1, $2, $3, 'online', $4, 'ce', 'Example note', '2020-01-01T00:00:00Z',
                   'test_fixture', 'fixture', $5::jsonb)`,
          [authorization, PROGRAM_VERSION, code, AWARDING_BODY, signoffs()],
        );
        await sync.query(
          `INSERT INTO compliance.program_authorization_locations
             (program_authorization_id, location_type, location_ref) VALUES ($1, 'online', '*')`,
          [authorization],
        );
      }
      await sync.query('COMMIT');
    } catch (error) {
      await sync.query('ROLLBACK');
      throw error;
    } finally {
      await sync.end();
    }

    franchiseA = await newFranchise('XP');
    franchiseB = await newFranchise('XP');
    franchiseQ = await newFranchise('XQ');
    franchiseC = await newFranchise('XP');
    counsellorA = await counsellor(franchiseA, 'counsellor-a');
    counsellorB = await counsellor(franchiseB, 'counsellor-b');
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
  }, 240_000);

  afterAll(async () => {
    await Promise.all([api?.close(), sealer?.close(), worker?.close()]);
  });

  describe('drafts', () => {
    it('starts a draft from a published entry, with the intake and program of the entry', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('draft'));
      const entry = await publishedEntry(franchiseA);
      const created = await draftFor(applicant, entry);
      expect(created.application).toMatchObject({
        status: 'draft',
        applicationNumber: null,
        catalogEntryId: entry,
        intakeId,
        programVersionId: PROGRAM_VERSION,
        formAnswers: null,
        allowedActions: ['edit', 'accept_privacy_notice', 'withdraw'],
      });
      expect(created.application.history.map((event) => event.status)).toEqual(['draft']);
      // The handling franchise sees no draft (data minimisation).
      expect(
        await listTenantApplications(api.reader, await callerOf(counsellorA), franchiseA, {
          limit: 100,
        }),
      ).toEqual([]);
    });

    it('refuses an entry that is not published (no draft is kept)', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('unpublished'));
      const problem = await problemOf(draftFor(applicant, randomUUID()));
      expect(problem).toMatchObject({ status: 422, code: 'admissions.catalog_entry_not_open' });
    });

    it('keeps the answers encrypted under the person key and refuses an old row version', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('answers'));
      const created = await draftFor(applicant, await publishedEntry(franchiseA));
      const saved = await saveDraft(
        api.writer,
        keyStore,
        write(applicant, 'PATCH /v1/me/applications/{applicationId}'),
        created.application.id,
        { formAnswers: COMPLETE, rowVersion: created.application.rowVersion },
        NOW,
      );
      expect(saved.application.formAnswers).toEqual(COMPLETE);
      const rows = await asSelf(
        applicant,
        sql`SELECT encode(substr(a.form_answers_enc, 1, 4), 'hex') AS head
              FROM admissions.applications a WHERE a.id = ${created.application.id}::uuid`,
      );
      expect(rows[0]!.head).toBe('49564501');
      const stale = await problemOf(
        saveDraft(
          api.writer,
          keyStore,
          write(applicant, 'PATCH /v1/me/applications/{applicationId}'),
          created.application.id,
          { formAnswers: COMPLETE, rowVersion: created.application.rowVersion },
          NOW,
        ),
      );
      expect(stale).toMatchObject({ status: 409, code: 'admissions.version_conflict' });
    });

    it('answers 404 for another applicant’s application, and a number alone reads nothing', async () => {
      const owner = await registerFakePerson(api, keyStore, fakeEmail('owner'));
      const other = await registerFakePerson(api, keyStore, fakeEmail('other'));
      const draft = await completeDraft(owner, await publishedEntry(franchiseA));
      const submitted = await submit(owner, draft.id);
      const number = submitted.application.applicationNumber;
      expect(number).toMatch(/^A[0-9]{4}-[0-9]{7}$/);
      expect(
        await problemOf(
          readOwnApplication(api.reader, keyStore, { personId: other.personId }, draft.id),
        ),
      ).toMatchObject({ status: 404 });
      expect(
        await problemOf(
          withdrawApplication(
            api.writer,
            keyStore,
            write(other, 'POST /v1/me/applications/{applicationId}/withdraw'),
            draft.id,
          ),
        ),
      ).toMatchObject({ status: 404 });
      // The reference alone: the other person's scope finds no row by it.
      expect(
        await asSelf(
          other,
          sql`SELECT a.id FROM admissions.applications a WHERE a.application_number = ${number}`,
        ),
      ).toEqual([]);
    });
  });

  describe('submission (CMS-ADM-02)', () => {
    it('refuses an incomplete draft and names every missing piece', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('incomplete'));
      const created = await draftFor(applicant, await publishedEntry(franchiseA));
      const problem = await problemOf(submit(applicant, created.application.id));
      expect(problem).toEqual({
        status: 422,
        code: 'admissions.application_incomplete',
        errors: [
          { path: 'formAnswers.countryOfResidence', code: 'missing' },
          { path: 'formAnswers.birthDate', code: 'missing' },
          { path: 'formAnswers.highestQualification', code: 'missing' },
          { path: 'privacyNotice', code: 'missing' },
          { path: 'documents.transcript', code: 'missing' },
        ],
      });
      const after = await readOwnApplication(
        api.reader,
        keyStore,
        { personId: applicant.personId },
        created.application.id,
      );
      expect(after.status).toBe('draft');
    });

    it('accepts a complete draft: handling tenant from the entry, number, timeline, person link', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('complete'));
      const entry = await publishedEntry(franchiseA);
      const draft = await completeDraft(applicant, entry);
      const submitted = await submit(applicant, draft.id);
      expect(submitted.application).toMatchObject({
        status: 'submitted',
        allowedActions: ['withdraw'],
      });
      expect(submitted.application.history.map((event) => event.status)).toEqual([
        'draft',
        'submitted',
      ]);
      // The handling franchise reads it, with the answers; another does not.
      const staffView = await readTenantApplication(
        api.writer,
        keyStore,
        await callerOf(counsellorA),
        franchiseA,
        draft.id,
      );
      expect(staffView).toMatchObject({
        handlingTenantId: franchiseA,
        personId: applicant.personId,
        formAnswers: COMPLETE,
      });
      expect(
        await problemOf(
          readTenantApplication(
            api.writer,
            keyStore,
            await callerOf(counsellorB),
            franchiseB,
            draft.id,
          ),
        ),
      ).toMatchObject({ status: 404 });
      expect(
        await as(
          counsellorB,
          sql`SELECT a.id FROM admissions.applications a WHERE a.id = ${draft.id}::uuid`,
        ),
      ).toEqual([]);
      // The applicant link lets the handling franchise read the person's record.
      expect(
        await as(
          counsellorA,
          sql`SELECT p.person_id FROM core.person_pii p WHERE p.person_id = ${applicant.personId}::uuid`,
        ),
      ).toHaveLength(1);
      expect(
        await as(
          counsellorB,
          sql`SELECT p.person_id FROM core.person_pii p WHERE p.person_id = ${applicant.personId}::uuid`,
        ),
      ).toEqual([]);
      // The staff read of the answers is audited on the tenant's stream (SEC-07).
      const audit = await sealer.writerPool.query<{ action: string }>(
        `SELECT action FROM audit.events
          WHERE tenant_id = $1 AND target_id = $2 AND action = 'admissions.application.read'`,
        [franchiseA, draft.id],
      );
      expect(audit.rows.length).toBeGreaterThan(0);
      // Withdrawing ends the franchise's access to the person.
      await withdrawApplication(
        api.writer,
        keyStore,
        write(applicant, 'POST /v1/me/applications/{applicationId}/withdraw'),
        draft.id,
      );
      expect(
        await as(
          counsellorA,
          sql`SELECT p.person_id FROM core.person_pii p WHERE p.person_id = ${applicant.personId}::uuid`,
        ),
      ).toEqual([]);
    });

    it('refuses an applicant under 18 with a clear code (Q-18)', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('minor'));
      const draft = await completeDraft(applicant, await publishedEntry(franchiseA), {
        ...COMPLETE,
        birthDate: '2009-01-01',
      });
      expect(await problemOf(submit(applicant, draft.id))).toMatchObject({
        status: 422,
        code: 'admissions.applicant_under_18',
      });
    });

    it('refuses a country of residence outside the entry’s market (REG-01)', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('abroad'));
      const draft = await completeDraft(applicant, await publishedEntry(franchiseA), {
        ...COMPLETE,
        countryOfResidence: 'XQ',
      });
      expect(await problemOf(submit(applicant, draft.id))).toMatchObject({
        status: 422,
        code: 'admissions.residence_outside_market',
      });
    });

    it('refuses a submission whose answers changed after its checks (no unchecked answers slip through)', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('race-answers'));
      const draft = await completeDraft(applicant, await publishedEntry(franchiseA));
      const problem = await problemOf(
        submitApplication(
          api.writer,
          keyStore,
          write(applicant, 'POST /v1/me/applications/{applicationId}/submit'),
          draft.id,
          NOW,
          {
            // A parallel save of an under-18 birth date lands between the
            // checks and the locked submission.
            afterChecks: async () => {
              await saveDraft(
                api.writer,
                keyStore,
                write(applicant, 'PATCH /v1/me/applications/{applicationId}'),
                draft.id,
                {
                  formAnswers: { ...COMPLETE, birthDate: '2012-01-01' },
                  rowVersion: draft.rowVersion,
                },
                NOW,
              );
            },
          },
        ),
      );
      expect(problem).toMatchObject({ status: 409, code: 'admissions.version_conflict' });
      const after = await readOwnApplication(
        api.reader,
        keyStore,
        { personId: applicant.personId },
        draft.id,
      );
      expect(after.status).toBe('draft');
    });

    it('refuses a submission whose documents changed after its checks', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('race-documents'));
      const draft = await completeDraft(applicant, await publishedEntry(franchiseA));
      const problem = await problemOf(
        submitApplication(
          api.writer,
          keyStore,
          write(applicant, 'POST /v1/me/applications/{applicationId}/submit'),
          draft.id,
          NOW,
          {
            afterChecks: async () => {
              await attachDocument(
                api.writer,
                keyStore,
                write(applicant, 'POST /v1/me/applications/{applicationId}/documents'),
                draft.id,
                {
                  kind: 'other',
                  fileId: await checkedFile(applicant, 'admissions.evidence', 'uploaded'),
                },
              );
            },
          },
        ),
      );
      expect(problem).toMatchObject({ status: 409, code: 'admissions.documents_changed' });
    });

    it('waits for every attached file to pass its checks', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('unchecked'));
      const draft = await completeDraft(applicant, await publishedEntry(franchiseA));
      await attachDocument(
        api.writer,
        keyStore,
        write(applicant, 'POST /v1/me/applications/{applicationId}/documents'),
        draft.id,
        { kind: 'other', fileId: await checkedFile(applicant, 'admissions.evidence', 'uploaded') },
      );
      expect(await problemOf(submit(applicant, draft.id))).toMatchObject({
        status: 409,
        code: 'admissions.documents_not_checked',
      });
    });

    it('converts the person’s contacted lead in the handling franchise (OPS-02)', async () => {
      const email = fakeEmail('lead-to-applicant');
      const applicant = await registerFakePerson(api, keyStore, email);
      const entry = await publishedEntry(franchiseA);
      const leadBody = {
        givenName: 'Example',
        familyName: 'Lead',
        email,
        catalogEntryId: entry,
        campaignSource: 'spring_fair_2027',
        consent: { noticeVersionId: LEAD_NOTICE, method: 'paper' as const },
      };
      const lead = await createLead(api.writer, keyStore, {
        caller: await callerOf(counsellorA),
        tenantId: franchiseA,
        idempotency: idem('POST /v1/tenants/{tenantId}/leads', leadBody),
        body: leadBody,
      });
      // The franchise contacted the person (first-contact evidence).
      await stepLead(api.writer, keyStore, () => undefined, {
        caller: await callerOf(counsellorA),
        tenantId: franchiseA,
        leadId: lead.lead.id,
        step: 'contacted',
        contact: {
          method: 'phone',
          contactedAt: new Date(new Date(lead.lead.createdAt).getTime() + 1).toISOString(),
        },
        idempotency: idem('POST /v1/tenants/{tenantId}/leads/{leadId}/contacted'),
      });
      const draft = await completeDraft(applicant, entry);
      await submit(applicant, draft.id);
      const view = await readTenantApplication(
        api.writer,
        keyStore,
        await callerOf(counsellorA),
        franchiseA,
        draft.id,
      );
      expect(view.leadId).toBe(lead.lead.id);
      const rows = await as(
        counsellorA,
        sql`SELECT l.status, l.converted_application_id::text AS app FROM admissions.leads l
             WHERE l.tenant_id = ${franchiseA}::uuid AND l.id = ${lead.lead.id}::uuid`,
      );
      expect(rows[0]).toEqual({ status: 'converted', app: draft.id });

      // The person withdraws their consent: the converted lead keeps its
      // status and loses its blind indexes, so no duplicate check matches it
      // again (task 46 follow-up).
      await withdrawLeadConsent(api.writer, keyStore, {
        caller: await callerOf(counsellorA),
        tenantId: franchiseA,
        leadId: lead.lead.id,
        idempotency: idem('POST /v1/tenants/{tenantId}/leads/{leadId}/consent-withdrawal'),
        body: { method: 'paper' },
      });
      const shredded = await as(
        counsellorA,
        sql`SELECT l.status, l.email_hmac IS NULL AS cleared, l.pii_shredded_at IS NOT NULL AS shredded
              FROM admissions.leads l
             WHERE l.tenant_id = ${franchiseA}::uuid AND l.id = ${lead.lead.id}::uuid`,
      );
      expect(shredded[0]).toEqual({ status: 'converted', cleared: true, shredded: true });
    });
  });

  describe('documents (Decisions 51)', () => {
    it('refuses an identity document sent as admissions.evidence, and takes it under its own purpose', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('identity'));
      const created = await draftFor(applicant, await publishedEntry(franchiseA));
      const asEvidence = await checkedFile(applicant, 'admissions.evidence');
      expect(
        await problemOf(
          attachDocument(
            api.writer,
            keyStore,
            write(applicant, 'POST /v1/me/applications/{applicationId}/documents'),
            created.application.id,
            { kind: 'id', fileId: asEvidence },
          ),
        ),
      ).toMatchObject({ status: 422, code: 'admissions.document_purpose_invalid' });
      // The database refuses it too, whatever the caller.
      const failure = await failureOf(
        asSelf(
          applicant,
          sql`INSERT INTO admissions.application_documents (application_id, kind, file_id, file_purpose)
              VALUES (${created.application.id}::uuid, 'id', ${asEvidence}::uuid, 'admissions.evidence')`,
        ),
      );
      expect(failure.code).toBe('23514');
      const attached = await attachDocument(
        api.writer,
        keyStore,
        write(applicant, 'POST /v1/me/applications/{applicationId}/documents'),
        created.application.id,
        { kind: 'id', fileId: await checkedFile(applicant, 'admissions.identity_document') },
      );
      expect(attached.application.documents.map((document) => document.kind)).toEqual(['id']);
    });

    it('refuses another person’s upload', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('docs-own'));
      const stranger = await registerFakePerson(api, keyStore, fakeEmail('docs-stranger'));
      const created = await draftFor(applicant, await publishedEntry(franchiseA));
      expect(
        await problemOf(
          attachDocument(
            api.writer,
            keyStore,
            write(applicant, 'POST /v1/me/applications/{applicationId}/documents'),
            created.application.id,
            { kind: 'transcript', fileId: await checkedFile(stranger, 'admissions.evidence') },
          ),
        ),
      ).toMatchObject({ status: 422, code: 'admissions.document_file_invalid' });
    });
  });

  describe('privacy notice', () => {
    it('serves the notice in effect and refuses one that does not cover applications', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('notice'));
      const created = await draftFor(applicant, await publishedEntry(franchiseA));
      const notice = await readPrivacyNotice(
        api.reader,
        { personId: applicant.personId },
        created.application.id,
      );
      expect(notice.noticeVersionId).toBe(APPLICANT_NOTICE);
      expect(
        await problemOf(
          acceptPrivacyNotice(
            api.writer,
            keyStore,
            write(applicant, 'POST /v1/me/applications/{applicationId}/privacy-notice'),
            created.application.id,
            { noticeVersionId: LEAD_NOTICE, rowVersion: created.application.rowVersion },
          ),
        ),
      ).toMatchObject({ status: 422, code: 'admissions.notice_not_valid' });
    });
  });

  describe('privacy notice currency (commit security review)', () => {
    it('accepts only the current notice of the market and asks again when a newer one takes effect', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('notice-current'));
      const entry = await publishedEntry(franchiseQ);
      const answers = { ...COMPLETE, countryOfResidence: 'XQ' };
      const draft = await completeDraft(applicant, entry, answers);
      // A country version for XQ takes effect: it is now the current one.
      const noticeId = randomUUID();
      const versionId = randomUUID();
      const sync = await connect('app_refdata_sync', DB);
      try {
        await sync.query('BEGIN');
        await sync.query(`INSERT INTO privacy.notices (id, code, title) VALUES ($1, $2, $3)`, [
          noticeId,
          `applicant_xq_${randomUUID().slice(0, 8)}`,
          'Example XQ notice (placeholder, not legal text)',
        ]);
        await sync.query(
          `INSERT INTO privacy.notice_versions (id, notice_id, version_no, locale, country_code,
             file_id, effective_from, status)
           VALUES ($1, $2, 1, 'en', 'XQ', $3, '2026-12-02', 'published')`,
          [versionId, noticeId, randomUUID()],
        );
        await sync.query(
          `INSERT INTO privacy.notice_version_purposes (notice_version_id, purpose_code)
           VALUES ($1, 'application_processing')`,
          [versionId],
        );
        await sync.query('COMMIT');
      } catch (error) {
        await sync.query('ROLLBACK');
        throw error;
      } finally {
        await sync.end();
      }
      // The accepted all-country version is outdated: the submission asks again.
      expect(await problemOf(submit(applicant, draft.id))).toMatchObject({
        status: 422,
        code: 'admissions.notice_not_valid',
        errors: [{ path: 'privacyNotice', code: 'outdated' }],
      });
      const notice = await readPrivacyNotice(
        api.reader,
        { personId: applicant.personId },
        draft.id,
      );
      expect(notice.noticeVersionId).toBe(versionId);
      // An XP applicant still gets the all-country version; nobody accepts
      // another market's version or an old one.
      const other = await registerFakePerson(api, keyStore, fakeEmail('notice-other-market'));
      const otherDraft = await draftFor(other, await publishedEntry(franchiseA));
      expect(
        await problemOf(
          acceptPrivacyNotice(
            api.writer,
            keyStore,
            write(other, 'POST /v1/me/applications/{applicationId}/privacy-notice'),
            otherDraft.application.id,
            { noticeVersionId: versionId, rowVersion: otherDraft.application.rowVersion },
          ),
        ),
      ).toMatchObject({ status: 422, code: 'admissions.notice_not_valid' });
      const current = await readOwnApplication(
        api.reader,
        keyStore,
        { personId: applicant.personId },
        draft.id,
      );
      expect(
        await problemOf(
          acceptPrivacyNotice(
            api.writer,
            keyStore,
            write(applicant, 'POST /v1/me/applications/{applicationId}/privacy-notice'),
            draft.id,
            { noticeVersionId: APPLICANT_NOTICE, rowVersion: current.rowVersion },
          ),
        ),
      ).toMatchObject({ status: 422 });
      await acceptPrivacyNotice(
        api.writer,
        keyStore,
        write(applicant, 'POST /v1/me/applications/{applicationId}/privacy-notice'),
        draft.id,
        { noticeVersionId: versionId, rowVersion: current.rowVersion },
      );
      expect((await submit(applicant, draft.id)).application.status).toBe('submitted');
    });
  });

  describe('legal holds and converted leads (commit security review)', () => {
    it('defers the shred while the person is held and completes it after the release (SEC-08)', async () => {
      const email = fakeEmail('held-lead');
      const applicant = await registerFakePerson(api, keyStore, email);
      const entry = await publishedEntry(franchiseA);
      const leadBody = {
        givenName: 'Example',
        familyName: 'Held',
        email,
        phone: '+10000000077',
        catalogEntryId: entry,
        campaignSource: 'spring_fair_2027',
        consent: { noticeVersionId: LEAD_NOTICE, method: 'paper' as const },
      };
      const lead = await createLead(api.writer, keyStore, {
        caller: await callerOf(counsellorA),
        tenantId: franchiseA,
        idempotency: idem('POST /v1/tenants/{tenantId}/leads', leadBody),
        body: leadBody,
      });
      await stepLead(api.writer, keyStore, () => undefined, {
        caller: await callerOf(counsellorA),
        tenantId: franchiseA,
        leadId: lead.lead.id,
        step: 'contacted',
        contact: {
          method: 'phone',
          contactedAt: new Date(new Date(lead.lead.createdAt).getTime() + 1).toISOString(),
        },
        idempotency: idem('POST /v1/tenants/{tenantId}/leads/{leadId}/contacted'),
      });
      const draft = await completeDraft(applicant, entry);
      await submit(applicant, draft.id);

      const holdBody = {
        scopeType: 'person' as const,
        scopeId: applicant.personId,
        reasonCode: 'litigation',
        caseReference: 'EX-2027/024',
      };
      const placed = await placeLegalHold(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds', holdBody),
        body: holdBody,
      });

      await withdrawLeadConsent(api.writer, keyStore, {
        caller: await callerOf(counsellorA),
        tenantId: franchiseA,
        leadId: lead.lead.id,
        idempotency: idem('POST /v1/tenants/{tenantId}/leads/{leadId}/consent-withdrawal'),
        body: { method: 'paper' },
      });
      const state = async () =>
        (
          await as(
            counsellorA,
            sql`SELECT l.email_hmac IS NULL AS cleared, l.pii_shredded_at IS NOT NULL AS shredded,
                       l.matching_disabled_at IS NOT NULL AS unmatched,
                       l.dek_destroyed_at IS NOT NULL AS destroyed
                  FROM admissions.leads l
                 WHERE l.tenant_id = ${franchiseA}::uuid AND l.id = ${lead.lead.id}::uuid`,
          )
        )[0];
      // Recorded and out of matching, nothing destroyed; the consent is withdrawn.
      expect(await state()).toEqual({
        cleared: false,
        shredded: false,
        unmatched: true,
        destroyed: false,
      });
      // The franchise cannot tell: the lead reads as a shredded one, and
      // the deferral is on the HQ stream only.
      const seen = await readLead(
        api.reader,
        keyStore,
        await callerOf(counsellorA),
        franchiseA,
        lead.lead.id,
      );
      expect(seen.displayName).toBe('');
      expect(seen.phoneMasked).toBeNull();
      // Its last change is the withdrawal, during the hold and after the
      // deferred shred alike (no timing tells the hold).
      const withdrawnAt = (
        await as(
          counsellorA,
          sql`SELECT c.occurred_at FROM privacy.current_consents c
               WHERE c.tenant_id = ${franchiseA}::uuid AND c.subject_id = ${lead.lead.id}::uuid`,
        )
      )[0]!.occurred_at as Date;
      expect(seen.updatedAt).toBe(new Date(withdrawnAt).toISOString());
      const franchiseEvents = await sealer.writerPool.query(
        `SELECT 1 FROM audit.events WHERE tenant_id = $1 AND target_id = $2
            AND action = 'admissions.lead.shred_deferred'`,
        [franchiseA, lead.lead.id],
      );
      expect(franchiseEvents.rows).toEqual([]);
      const hqEvents = await sealer.writerPool.query(
        `SELECT 1 FROM audit.events WHERE tenant_id = $1 AND target_id = $2
            AND action = 'admissions.lead.shred_deferred'`,
        [HQ_TENANT_ID, lead.lead.id],
      );
      expect(hqEvents.rows).toHaveLength(1);
      const consent = await as(
        counsellorA,
        sql`SELECT c.action FROM privacy.current_consents c
             WHERE c.tenant_id = ${franchiseA}::uuid AND c.subject_id = ${lead.lead.id}::uuid`,
      );
      expect(consent).toEqual([{ action: 'withdrawn' }]);
      // Staff cannot force it either: the guard refuses while the hold stands.
      const forced = await failureOf(
        as(
          counsellorA,
          sql`UPDATE admissions.leads SET email_hmac = NULL, phone_hmac = NULL, pii_shredded_at = now()
               WHERE tenant_id = ${franchiseA}::uuid AND id = ${lead.lead.id}::uuid`,
        ),
      );
      expect(forced.message).toContain('admissions.lead_shred_held');
      // The worker leaves it while held.
      await shredReleasedConvertedLeads(worker.writerPool, keyStore);
      expect(await state()).toEqual({
        cleared: false,
        shredded: false,
        unmatched: true,
        destroyed: false,
      });

      await requestLegalHoldRelease(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds/:holdId/release-request', {
          reasonCode: 'matter_closed',
        }),
        holdId: placed.hold.id,
        body: { reasonCode: 'matter_closed' },
      });
      await releaseLegalHold(api.writer, {
        caller: await callerOf(privacyOfficerB),
        idempotency: idem('POST /v1/legal-holds/:holdId/release'),
        holdId: placed.hold.id,
      });
      expect((await shredReleasedConvertedLeads(worker.writerPool, keyStore)).shredded).toBe(1);
      expect(await state()).toEqual({
        cleared: true,
        shredded: true,
        unmatched: true,
        destroyed: true,
      });
      const after = await readLead(
        api.reader,
        keyStore,
        await callerOf(counsellorA),
        franchiseA,
        lead.lead.id,
      );
      expect(after).toEqual(seen);
    });
  });

  describe('legal holds of a tenant, key destruction and matching (commit security review)', () => {
    /** A contacted lead of `tenantId` converted by its person's submission; returns both. */
    async function convertedLead(counsellorOf: FakePerson, tenantId: string, label: string) {
      const email = fakeEmail(label);
      const applicant = await registerFakePerson(api, keyStore, email);
      const entry = await publishedEntry(tenantId);
      const body = {
        givenName: 'Example',
        familyName: 'Converted',
        email,
        phone: '+10000000088',
        catalogEntryId: entry,
        campaignSource: 'spring_fair_2027',
        consent: { noticeVersionId: LEAD_NOTICE, method: 'paper' as const },
      };
      const lead = await createLead(api.writer, keyStore, {
        caller: await callerOf(counsellorOf),
        tenantId,
        idempotency: idem('POST /v1/tenants/{tenantId}/leads', body),
        body,
      });
      await stepLead(api.writer, keyStore, () => undefined, {
        caller: await callerOf(counsellorOf),
        tenantId,
        leadId: lead.lead.id,
        step: 'contacted',
        contact: {
          method: 'phone',
          contactedAt: new Date(new Date(lead.lead.createdAt).getTime() + 1).toISOString(),
        },
        idempotency: idem('POST /v1/tenants/{tenantId}/leads/{leadId}/contacted'),
      });
      const draft = await completeDraft(applicant, entry);
      await submit(applicant, draft.id);
      return { applicant, email, leadId: lead.lead.id };
    }

    function withdraw(counsellorOf: FakePerson, tenantId: string, leadId: string) {
      return callerOf(counsellorOf).then((caller) =>
        withdrawLeadConsent(api.writer, keyStore, {
          caller,
          tenantId,
          leadId,
          idempotency: idem('POST /v1/tenants/{tenantId}/leads/{leadId}/consent-withdrawal'),
          body: { method: 'paper' },
        }),
      );
    }

    async function leadState(counsellorOf: FakePerson, tenantId: string, leadId: string) {
      return (
        await as(
          counsellorOf,
          sql`SELECT l.pii_shredded_at IS NOT NULL AS shredded,
                     l.matching_disabled_at IS NOT NULL AS unmatched,
                     l.dek_destroyed_at IS NOT NULL AS destroyed
                FROM admissions.leads l
               WHERE l.tenant_id = ${tenantId}::uuid AND l.id = ${leadId}::uuid`,
        )
      )[0];
    }

    async function placeHold(scopeType: 'person' | 'tenant', scopeId: string) {
      const body = { scopeType, scopeId, reasonCode: 'litigation', caseReference: 'EX-2027/025' };
      return placeLegalHold(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds', body),
        body,
      });
    }

    async function releaseHold(holdId: string) {
      await requestLegalHoldRelease(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds/:holdId/release-request', {
          reasonCode: 'matter_closed',
        }),
        holdId,
        body: { reasonCode: 'matter_closed' },
      });
      await releaseLegalHold(api.writer, {
        caller: await callerOf(privacyOfficerB),
        idempotency: idem('POST /v1/legal-holds/:holdId/release'),
        holdId,
      });
    }

    it('honours a hold of the lead’s tenant on the withdrawal path and in the worker', async () => {
      const { leadId } = await convertedLead(counsellorC, franchiseC, 'tenant-hold');
      const placed = await placeHold('tenant', franchiseC);
      await withdraw(counsellorC, franchiseC, leadId);
      expect(await leadState(counsellorC, franchiseC, leadId)).toEqual({
        shredded: false,
        unmatched: true,
        destroyed: false,
      });
      await shredReleasedConvertedLeads(worker.writerPool, keyStore);
      expect(await leadState(counsellorC, franchiseC, leadId)).toEqual({
        shredded: false,
        unmatched: true,
        destroyed: false,
      });
      await releaseHold(placed.hold.id);
      await shredReleasedConvertedLeads(worker.writerPool, keyStore);
      expect(await leadState(counsellorC, franchiseC, leadId)).toEqual({
        shredded: true,
        unmatched: true,
        destroyed: true,
      });
    });

    it('keeps a shredded lead’s key while a hold placed after the shred stands, and retries a failed destruction', async () => {
      const { applicant, leadId } = await convertedLead(counsellorC, franchiseC, 'late-hold');
      await withdraw(counsellorC, franchiseC, leadId);
      // Shredded at once (no hold), the key pending.
      expect(await leadState(counsellorC, franchiseC, leadId)).toEqual({
        shredded: true,
        unmatched: true,
        destroyed: false,
      });
      const placed = await placeHold('person', applicant.personId);
      await shredReleasedConvertedLeads(worker.writerPool, keyStore);
      expect((await leadState(counsellorC, franchiseC, leadId))?.destroyed).toBe(false);
      await releaseHold(placed.hold.id);
      // A key store failure leaves the key pending and is alerted.
      const alerts: string[] = [];
      const failing = {
        destroyDataKey: () => Promise.reject(new Error('example key store outage')),
      };
      const failed = await shredReleasedConvertedLeads(worker.writerPool, failing, (alert) =>
        alerts.push(alert.code),
      );
      expect(failed.keysFailed).toBeGreaterThan(0);
      expect(alerts).toEqual(['lead-key-destruction-failed']);
      expect((await leadState(counsellorC, franchiseC, leadId))?.destroyed).toBe(false);
      await shredReleasedConvertedLeads(worker.writerPool, keyStore);
      expect((await leadState(counsellorC, franchiseC, leadId))?.destroyed).toBe(true);
    });

    it('destroys an unheld key in one run even behind more held keys than a page holds', async () => {
      // First everything already pending is destroyed, so the order is known.
      await shredReleasedConvertedLeads(worker.writerPool, keyStore);
      const held = await convertedLead(counsellorC, franchiseC, 'page-held');
      await withdraw(counsellorC, franchiseC, held.leadId);
      const placed = await placeHold('person', held.applicant.personId);
      const free = await convertedLead(counsellorC, franchiseC, 'page-free');
      await withdraw(counsellorC, franchiseC, free.leadId);
      // A page of one: the held key comes first and is skipped.
      await shredReleasedConvertedLeads(worker.writerPool, keyStore, undefined, 1);
      expect((await leadState(counsellorC, franchiseC, held.leadId))?.destroyed).toBe(false);
      expect((await leadState(counsellorC, franchiseC, free.leadId))?.destroyed).toBe(true);
      await releaseHold(placed.hold.id);
    });

    it('keeps an erasure open until the converted lead’s key is destroyed (D14)', async () => {
      const { applicant, leadId } = await convertedLead(counsellorC, franchiseC, 'erased-lead');
      const officerA = await callerOf(privacyOfficer);
      const officerB = await callerOf(privacyOfficerB);
      const body = { kind: 'erase' as const };
      const created = await createSelfRequest(api.writer, {
        caller: { personId: applicant.personId, tenantIds: [] },
        idempotency: idem('POST /v1/me/privacy-requests', body),
        body,
      });
      const requestId = created.request.id;
      // Task 25: the submission gave the applicant an identity HMAC.
      expect((await identityOf(applicant.personId)).indexed).toBe(true);
      const method = { method: 'signed_in_account' as const };
      await verifyIdentity(api.writer, {
        caller: officerA,
        idempotency: idem('POST /v1/privacy-requests/:requestId/verify-identity', method),
        requestId,
        body: method,
      });
      await planRequestErasure(api.writer, {
        caller: officerA,
        idempotency: idem('POST /v1/privacy-requests/:requestId/erasure-plan'),
        requestId,
      });
      await approveRequestErasure(api.writer, keyStore, {
        caller: officerB,
        idempotency: idem('POST /v1/privacy-requests/:requestId/approve-erasure'),
        requestId,
      });
      // Erasure cleared the identity HMAC (task 25, D14), so the person
      // never matches as a duplicate again.
      expect(await identityOf(applicant.personId)).toEqual({ indexed: false, status: 'erased' });
      // The identity step shredded the converted lead; its key is pending.
      expect(await leadState(counsellorC, franchiseC, leadId)).toEqual({
        shredded: true,
        unmatched: true,
        destroyed: false,
      });
      let last;
      for (const target of ['keycloak', 'franchise_application', 'files'] as const) {
        last = await confirmErasureTask(api.writer, {
          caller: officerA,
          idempotency: idem('POST /v1/privacy-requests/:requestId/tasks/:target/confirm'),
          requestId,
          target,
        });
      }
      // Every task is done, yet the request stays open and says why.
      expect(last!.request.status).toBe('approved');
      expect(last!.request.completionBlockers).toEqual(['lead_key_destruction_pending']);
      // The worker destroys the key; the next resume completes the erasure.
      await shredReleasedConvertedLeads(worker.writerPool, keyStore);
      expect((await leadState(counsellorC, franchiseC, leadId))?.destroyed).toBe(true);
      await resumeErasure(api.writer, keyStore, {
        caller: officerA,
        idempotency: idem('POST /v1/privacy-requests/:requestId/erasure/resume'),
        requestId,
      });
      const done = await readPrivacyRequest(api.reader, officerA, requestId);
      expect(done.status).toBe('completed');
    });

    it('never matches a held, withdrawn converted lead in another franchise’s duplicate check', async () => {
      const { applicant, email, leadId } = await convertedLead(
        counsellorC,
        franchiseC,
        'held-match',
      );
      const placed = await placeHold('person', applicant.personId);
      await withdraw(counsellorC, franchiseC, leadId);
      expect((await leadState(counsellorC, franchiseC, leadId))?.unmatched).toBe(true);
      // Franchise B adds the same person; its first contact runs the check.
      const body = {
        givenName: 'Example',
        familyName: 'Other',
        email,
        catalogEntryId: await publishedEntry(franchiseB),
        campaignSource: 'spring_fair_2027',
        consent: { noticeVersionId: LEAD_NOTICE, method: 'paper' as const },
      };
      const other = await createLead(api.writer, keyStore, {
        caller: await callerOf(counsellorB),
        tenantId: franchiseB,
        idempotency: idem('POST /v1/tenants/{tenantId}/leads', body),
        body,
      });
      const contacted = await stepLead(api.writer, keyStore, () => undefined, {
        caller: await callerOf(counsellorB),
        tenantId: franchiseB,
        leadId: other.lead.id,
        step: 'contacted',
        contact: {
          method: 'phone',
          contactedAt: new Date(new Date(other.lead.createdAt).getTime() + 1).toISOString(),
        },
        idempotency: idem('POST /v1/tenants/{tenantId}/leads/{leadId}/contacted'),
      });
      expect(contacted.lead.duplicateCheck).toBe('none');
      await releaseHold(placed.hold.id);
    });
  });

  describe('database walls', () => {
    it('lets the applicant change only the draft answers, the notice and a withdrawal', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('walls'));
      const created = await draftFor(applicant, await publishedEntry(franchiseA));
      const id = created.application.id;
      // Submitting directly, or naming a handling tenant, is refused.
      expect(
        (
          await failureOf(
            asSelf(
              applicant,
              sql`UPDATE admissions.applications SET status = 'submitted' WHERE id = ${id}::uuid`,
            ),
          )
        ).code,
      ).toBe('23514');
      expect(
        (
          await failureOf(
            asSelf(
              applicant,
              sql`UPDATE admissions.applications SET handling_tenant_id = ${franchiseA}::uuid
                   WHERE id = ${id}::uuid`,
            ),
          )
        ).code,
      ).toBe('42501');
      // A bare insert naming a tenant or a number is refused.
      expect(
        (
          await failureOf(
            asSelf(
              applicant,
              sql`INSERT INTO admissions.applications (person_id, catalog_entry_id, handling_tenant_id)
                  VALUES (${applicant.personId}::uuid, ${randomUUID()}::uuid, ${franchiseA}::uuid)`,
            ),
          )
        ).code,
      ).toBe('42501');
      // Nobody inserts a draft for someone else.
      const other = await registerFakePerson(api, keyStore, fakeEmail('walls-other'));
      expect(
        (
          await failureOf(
            asSelf(
              other,
              sql`INSERT INTO admissions.applications (person_id, catalog_entry_id)
                  VALUES (${applicant.personId}::uuid, ${randomUUID()}::uuid)`,
            ),
          )
        ).code,
      ).toBe('42501');
    });

    it('shows an identity document to its uploader only, never to HQ staff (D15)', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('identity-wall'));
      const fileId = await checkedFile(applicant, 'admissions.identity_document');
      expect(
        await asSelf(applicant, sql`SELECT f.id FROM core.files f WHERE f.id = ${fileId}::uuid`),
      ).toHaveLength(1);
      // The privacy officer's scope holds HQ, where the file lives.
      expect(
        await as(privacyOfficer, sql`SELECT f.id FROM core.files f WHERE f.id = ${fileId}::uuid`),
      ).toEqual([]);
    });

    it('keeps one live application per person and intake', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('one-live'));
      const entry = await publishedEntry(franchiseA);
      await draftFor(applicant, entry);
      expect(await problemOf(draftFor(applicant, entry))).toMatchObject({
        status: 409,
        code: 'admissions.application_exists',
      });
    });

    it('refuses the converted-lead erasure step without an approved erasure (D14)', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('no-erasure'));
      const failure = await failureOf(
        as(
          privacyOfficer,
          sql`SELECT * FROM admissions.shred_converted_leads(${applicant.personId}::uuid,
                                                             ${randomUUID()}::uuid)`,
        ),
      );
      expect(failure.code).toBe('42501');
    });
  });

  describe('person links and withdrawal (commit security review)', () => {
    async function personVisibleTo(staff: FakePerson, personId: string): Promise<boolean> {
      const rows = await as(
        staff,
        sql`SELECT p.person_id FROM core.person_pii p WHERE p.person_id = ${personId}::uuid`,
      );
      return rows.length === 1;
    }

    it('hides a withdrawn application from the handling franchise, answers included', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('withdrawn-hidden'));
      const draft = await completeDraft(applicant, await publishedEntry(franchiseA));
      await submit(applicant, draft.id);
      await withdrawApplication(
        api.writer,
        keyStore,
        write(applicant, 'POST /v1/me/applications/{applicationId}/withdraw'),
        draft.id,
      );
      expect(
        await problemOf(
          readTenantApplication(
            api.writer,
            keyStore,
            await callerOf(counsellorA),
            franchiseA,
            draft.id,
          ),
        ),
      ).toMatchObject({ status: 404 });
      const listed = await listTenantApplications(
        api.reader,
        await callerOf(counsellorA),
        franchiseA,
        {
          limit: 100,
        },
      );
      expect(listed.map((row) => row.id)).not.toContain(draft.id);
      // The database hides it too, whatever the query.
      expect(
        await as(
          counsellorA,
          sql`SELECT a.id FROM admissions.applications a WHERE a.id = ${draft.id}::uuid`,
        ),
      ).toEqual([]);
      expect(await personVisibleTo(counsellorA, applicant.personId)).toBe(false);
    });

    it('leaves exactly one open link when link calls run at the same time', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('concurrent-links'));
      const draft = await completeDraft(applicant, await publishedEntry(franchiseA));
      await submit(applicant, draft.id);
      await Promise.all(
        Array.from({ length: 6 }, () =>
          withTransactionContext(api.writer, selfContext(applicant.personId), (tx) =>
            tx.execute(sql`SELECT core.link_applicant(${draft.id}::uuid)`),
          ),
        ),
      );
      const open = await asSelf(
        applicant,
        sql`SELECT l.tenant_id::text FROM core.person_tenant_links l
             WHERE l.person_id = ${applicant.personId}::uuid AND l.reason = 'applicant'
               AND l.source_ref_id = ${draft.id}::uuid AND l.valid_to IS NULL`,
      );
      expect(open).toEqual([{ tenant_id: franchiseA }]);
    });

    it('closes a link the withdrawal left open in the periodic repair', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('stale-link'));
      const draft = await completeDraft(applicant, await publishedEntry(franchiseA));
      await submit(applicant, draft.id);
      expect(await personVisibleTo(counsellorA, applicant.personId)).toBe(true);
      // A withdrawal whose link step never ran (a failure after the commit).
      await asSelf(
        applicant,
        sql`UPDATE admissions.applications SET status = 'withdrawn' WHERE id = ${draft.id}::uuid`,
      );
      expect(await personVisibleTo(counsellorA, applicant.personId)).toBe(true);
      expect(await reconcileApplicantLinks(worker.writerPool)).toBeGreaterThan(0);
      expect(await personVisibleTo(counsellorA, applicant.personId)).toBe(false);
      // Nothing left to repair for it.
      const again = await asSelf(
        applicant,
        sql`SELECT count(*)::int AS open FROM core.person_tenant_links l
             WHERE l.person_id = ${applicant.personId}::uuid AND l.reason = 'applicant'
               AND l.valid_to IS NULL`,
      );
      expect(again).toEqual([{ open: 0 }]);
    });
  });

  describe('HQ reassignment', () => {
    it('refuses a reassignment while a legal hold covers the handling tenant, and allows it after the release', async () => {
      // A franchise of its own, so its hold freezes no other test's data.
      const heldTenant = await newFranchise('XP');
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('reassign-held'));
      const draft = await completeDraft(applicant, await publishedEntry(heldTenant));
      await submit(applicant, draft.id);
      const hold = {
        scopeType: 'tenant' as const,
        scopeId: heldTenant,
        reasonCode: 'litigation',
        caseReference: 'EX-2027/525',
      };
      const placed = await placeLegalHold(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds', hold),
        body: hold,
      });
      const body = { toTenantId: franchiseB, reasonCode: 'capacity' as const };
      const reassign = async () =>
        reassignApplication(
          api.writer,
          {
            caller: await callerOf(officer),
            idempotency: idem('POST /v1/applications/{applicationId}/reassign', body),
          },
          draft.id,
          body,
        );
      expect(await problemOf(reassign())).toMatchObject({
        status: 409,
        code: 'admissions.reassignment_blocked',
      });
      await requestLegalHoldRelease(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds/:holdId/release-request', {
          reasonCode: 'matter_closed',
        }),
        holdId: placed.hold.id,
        body: { reasonCode: 'matter_closed' },
      });
      await releaseLegalHold(api.writer, {
        caller: await callerOf(privacyOfficerB),
        idempotency: idem('POST /v1/legal-holds/:holdId/release'),
        holdId: placed.hold.id,
      });
      expect((await reassign()).application.handlingTenantId).toBe(franchiseB);
    });

    it('moves an open application, records it in the timeline and moves the person link', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('reassign'));
      const draft = await completeDraft(applicant, await publishedEntry(franchiseA));
      await submit(applicant, draft.id);
      const body = { toTenantId: franchiseB, reasonCode: 'capacity' as const };
      const moved = await reassignApplication(
        api.writer,
        {
          caller: await callerOf(officer),
          idempotency: idem('POST /v1/applications/{applicationId}/reassign', body),
        },
        draft.id,
        body,
      );
      expect(moved.application.handlingTenantId).toBe(franchiseB);
      // Both handlers are on record (history that matters), IDs only.
      const events = await sealer.writerPool.query<{ action: string; target_tenant_id: string }>(
        `SELECT action, target_tenant_id::text FROM audit.events
          WHERE tenant_id = $1 AND target_id = $2 AND action LIKE 'admissions.application.reassigned%'
          ORDER BY action`,
        [HQ_TENANT_ID, draft.id],
      );
      expect(events.rows).toEqual([
        { action: 'admissions.application.reassigned', target_tenant_id: franchiseB },
        { action: 'admissions.application.reassigned_from', target_tenant_id: franchiseA },
      ]);
      const view = await readOwnApplication(
        api.reader,
        keyStore,
        { personId: applicant.personId },
        draft.id,
      );
      expect(view.history.map((event) => event.kind)).toEqual(['status', 'status', 'reassigned']);
      expect(
        await as(
          counsellorB,
          sql`SELECT p.person_id FROM core.person_pii p WHERE p.person_id = ${applicant.personId}::uuid`,
        ),
      ).toHaveLength(1);
      expect(
        await as(
          counsellorA,
          sql`SELECT p.person_id FROM core.person_pii p WHERE p.person_id = ${applicant.personId}::uuid`,
        ),
      ).toEqual([]);
      expect(
        await problemOf(
          readTenantApplication(
            api.writer,
            keyStore,
            await callerOf(counsellorA),
            franchiseA,
            draft.id,
          ),
        ),
      ).toMatchObject({ status: 404 });
    });

    it('refuses a reassignment by anyone without the HQ permission, in the database too', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('reassign-denied'));
      const draft = await completeDraft(applicant, await publishedEntry(franchiseA));
      await submit(applicant, draft.id);
      const failure = await failureOf(
        as(
          counsellorA,
          sql`SELECT admissions.reassign_application(${draft.id}::uuid, ${franchiseB}::uuid,
                                                     'capacity', NULL)`,
        ),
      );
      expect(failure.code).toBe('42501');
    });
  });
  describe('duplicate persons (M1-25)', () => {
    let officerB: FakePerson;
    let dayCounter = 0;

    beforeAll(async () => {
      officerB = await hqHolder('admissions_officer');
    }, 60_000);

    /**
     * One full pass of the worker sweep from wherever its saved cursor is:
     * the first run ends at the end of the open applications, the second
     * starts over and covers them all. Returns the flags raised.
     */
    async function sweepAll(): Promise<number> {
      const first = await flagOpenDuplicatePersons(worker.writerPool);
      const second = await flagOpenDuplicatePersons(worker.writerPool);
      return first.raised + second.raised;
    }

    /** The stored identity HMAC of a person, read as the table owner. */
    async function hmacOf(personId: string): Promise<string | null> {
      return asTableOwner(['core.persons'], async (client) => {
        const { rows } = await client.query<{ hmac: string | null }>(
          `SELECT encode(identity_hmac, 'hex') AS hmac FROM core.persons WHERE id = $1`,
          [personId],
        );
        return rows[0]!.hmac;
      });
    }

    /** A birth date no other test uses, so each test controls its own matches. */
    function uniqueBirthDate(): string {
      dayCounter += 1;
      return new Date(Date.UTC(1950, 0, 1) + dayCounter * 86_400_000).toISOString().slice(0, 10);
    }

    /** A fake applicant ("Alex Example") who submitted to `tenantId` with `birthDate`. */
    async function submitted(tenantId: string, label: string, birthDate: string) {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail(label));
      const draft = await completeDraft(applicant, await publishedEntry(tenantId), {
        ...COMPLETE,
        birthDate,
      });
      const outcome = await submit(applicant, draft.id);
      return { applicant, applicationId: draft.id, outcome };
    }

    /** The flags naming a person, as the HQ admissions officer reads them. */
    async function flagsOf(personId: string) {
      return as(
        officer,
        sql`SELECT f.id::text AS id, f.person_id::text AS person_id,
                   f.other_person_id::text AS other_person_id, f.status, f.row_version
              FROM admissions.duplicate_person_flags f
             WHERE f.person_id = ${personId}::uuid OR f.other_person_id = ${personId}::uuid`,
      );
    }

    function step(
      person: FakePerson,
      flagId: string,
      action: DuplicatePersonAction,
      rowVersion: number,
    ) {
      return callerOf(person).then((caller) =>
        decideDuplicatePerson(api.writer, {
          caller,
          idempotency: idem(`POST /v1/duplicate-persons/{flagId}/${action}`, { rowVersion }),
          flagId,
          action,
          rowVersion,
        }),
      );
    }

    async function release(
      person: FakePerson,
      flagId: string,
      step: 'request' | 'complete' | 'withdraw',
      arg: number | string,
    ) {
      const caller = await callerOf(person);
      const idempotency = idem(`POST /v1/duplicate-persons/{flagId}/link-releases/${step}`, {
        arg,
      });
      if (step === 'request') {
        return requestLinkRelease(api.writer, {
          caller,
          idempotency,
          flagId,
          rowVersion: Number(arg),
        });
      }
      const releaseId = String(arg);
      return step === 'complete'
        ? completeLinkRelease(api.writer, { caller, idempotency, flagId, releaseId })
        : withdrawLinkRelease(api.writer, { caller, idempotency, flagId, releaseId });
    }

    async function duplicatePair(label: string) {
      const birthDate = uniqueBirthDate();
      const first = await submitted(franchiseA, `${label}-first`, birthDate);
      const second = await submitted(franchiseB, `${label}-second`, birthDate);
      const flags = await flagsOf(second.applicant.personId);
      expect(flags).toHaveLength(1);
      return { first, second, flagId: String(flags[0]!.id) };
    }

    it('flags a duplicate applicant to HQ and never shows it to the franchise or the applicant', async () => {
      const birthDate = uniqueBirthDate();
      const first = await submitted(franchiseA, 'dup-first', birthDate);
      expect(await flagsOf(first.applicant.personId)).toEqual([]);
      const second = await submitted(franchiseB, 'dup-second', birthDate);

      // Flagged, never refused: the submission answers as without a match.
      expect(second.outcome.application.status).toBe('submitted');
      expect((await identityOf(second.applicant.personId)).indexed).toBe(true);
      const flags = await flagsOf(second.applicant.personId);
      expect(flags).toEqual([
        {
          id: expect.any(String),
          person_id: second.applicant.personId,
          other_person_id: first.applicant.personId,
          status: 'open',
          row_version: 1,
        },
      ]);
      const flagId = String(flags[0]!.id);
      const detail = await readDuplicatePerson(api.reader, await callerOf(officer), flagId);
      expect(detail.applicationId).toBe(second.applicationId);
      expect(detail.events).toEqual([
        {
          fromStatus: null,
          toStatus: 'open',
          actorType: 'system',
          actorId: null,
          createdAt: expect.any(String),
        },
      ]);
      // IDs only: no name, birth date or HMAC in the answer.
      expect(Object.keys(detail).sort()).toEqual(
        [
          'applicationId',
          'createdAt',
          'decidedAt',
          'decidedBy',
          'events',
          'id',
          'linkRelease',
          'otherPersonId',
          'personId',
          'proposedAt',
          'proposedBy',
          'rowVersion',
          'status',
          'updatedAt',
        ].sort(),
      );
      const page = await listDuplicatePersons(api.reader, await callerOf(officer), {
        limit: 100,
        status: 'open',
      });
      expect(page.items.map((item) => item.id)).toContain(flagId);

      // Neither franchise nor either applicant reads the queue or its timeline.
      for (const reader of [counsellorA, counsellorB]) {
        expect(await as(reader, sql`SELECT id FROM admissions.duplicate_person_flags`)).toEqual([]);
        expect(await as(reader, sql`SELECT id FROM admissions.duplicate_person_events`)).toEqual(
          [],
        );
      }
      for (const applicant of [first.applicant, second.applicant]) {
        expect(
          await asSelf(applicant, sql`SELECT id FROM admissions.duplicate_person_flags`),
        ).toEqual([]);
      }
      // The franchise route answers 404 outside HQ.
      expect(
        await problemOf(readDuplicatePerson(api.reader, await callerOf(counsellorB), flagId)),
      ).toMatchObject({ status: 404 });
    });

    it('does not match another birth date, and a replayed submission raises no second flag', async () => {
      const birthDate = uniqueBirthDate();
      const first = await submitted(franchiseA, 'nomatch-first', birthDate);
      const other = await submitted(franchiseB, 'nomatch-other', uniqueBirthDate());
      expect(await flagsOf(other.applicant.personId)).toEqual([]);

      const applicant = await registerFakePerson(api, keyStore, fakeEmail('replay'));
      const draft = await completeDraft(applicant, await publishedEntry(franchiseB), {
        ...COMPLETE,
        birthDate,
      });
      const once = write(applicant, 'POST /v1/me/applications/{applicationId}/submit');
      await submitApplication(api.writer, keyStore, once, draft.id, NOW);
      await submitApplication(api.writer, keyStore, once, draft.id, NOW);
      const flags = await flagsOf(applicant.personId);
      expect(flags).toHaveLength(1);
      expect(flags[0]!.other_person_id).toBe(first.applicant.personId);
    });

    it('links two persons only with a second officer, and reverses a decision by a new record', async () => {
      const { flagId } = await duplicatePair('link');

      const proposed = await step(officer, flagId, 'propose_link', 1);
      expect(proposed.flag).toMatchObject({
        status: 'link_proposed',
        proposedBy: officer.personId,
        rowVersion: 2,
      });
      // The proposer never approves their own link.
      expect(await problemOf(step(officer, flagId, 'approve_link', 2))).toMatchObject({
        status: 403,
        code: 'admissions.duplicate_person_self_approval',
      });
      // A step on an older version is refused.
      expect(await problemOf(step(officerB, flagId, 'approve_link', 1))).toMatchObject({
        status: 409,
        code: 'admissions.version_conflict',
      });
      const linked = await step(officerB, flagId, 'approve_link', 2);
      expect(linked.flag).toMatchObject({
        status: 'linked',
        proposedBy: officer.personId,
        decidedBy: officerB.personId,
        rowVersion: 3,
      });
      // A decided flag takes only a reopen.
      expect(await problemOf(step(officer, flagId, 'keep_separate', 3))).toMatchObject({
        status: 409,
        code: 'admissions.duplicate_person_transition_invalid',
      });
      // One officer can no longer undo a two-officer link (task 28c).
      expect(await problemOf(step(officer, flagId, 'reopen', 3))).toMatchObject({
        status: 409,
        code: 'admissions.link_release_required',
      });
      const requested = await release(officer, flagId, 'request', 3);
      const releaseId = requested.flag.linkRelease!.id;
      expect(requested.flag).toMatchObject({
        status: 'linked',
        linkRelease: { requestedBy: officer.personId },
      });
      // The requester never completes their own release.
      expect(await problemOf(release(officer, flagId, 'complete', releaseId))).toMatchObject({
        status: 403,
        code: 'admissions.duplicate_person_self_approval',
      });
      const reopened = await release(officerB, flagId, 'complete', releaseId);
      expect(reopened.flag).toMatchObject({
        status: 'open',
        proposedBy: null,
        decidedBy: null,
        rowVersion: 4,
        linkRelease: null,
      });
      // Keeping a released link apart takes two officers too (task 28c
      // default pending the owner): one officer alone is refused.
      expect(await problemOf(step(officerB, flagId, 'keep_separate', 4))).toMatchObject({
        status: 409,
        code: 'admissions.link_release_required',
      });
      const separation = await release(officer, flagId, 'request', 4);
      expect(separation.flag.linkRelease).toMatchObject({ action: 'keep_separate' });
      const kept = await release(officerB, flagId, 'complete', separation.flag.linkRelease!.id);
      expect(kept.flag).toMatchObject({ status: 'kept_separate', decidedBy: officerB.personId });
      // Every step stays in the append-only timeline, with who took it.
      expect(kept.flag.events.map((event) => [event.toStatus, event.actorId])).toEqual([
        ['open', null],
        ['link_proposed', officer.personId],
        ['linked', officerB.personId],
        ['open', officerB.personId],
        ['kept_separate', officerB.personId],
      ]);
      // Each flag and each step is audited on the HQ stream, IDs and codes only.
      const audit = await asTableOwner(['audit.events'], async (client) => {
        const { rows } = await client.query<Record<string, unknown>>(
          `SELECT tenant_id::text AS tenant_id, action, reason_code, actor_type,
                  actor_id::text AS actor_id, subject_person_id, details
             FROM audit.events WHERE target_id = $1 ORDER BY occurred_at, id`,
          [flagId],
        );
        return rows;
      });
      expect(audit.map((row) => [row.action, row.reason_code, row.actor_id])).toEqual([
        ['admissions.duplicate_person.flagged', 'identity_match', null],
        ['admissions.duplicate_person.decided', 'propose_link', officer.personId],
        ['admissions.duplicate_person.decided', 'approve_link', officerB.personId],
        ['admissions.duplicate_person.decided', 'reopen', officerB.personId],
        ['admissions.duplicate_person.decided', 'keep_separate', officerB.personId],
      ]);
      for (const row of audit) {
        expect(row).toMatchObject({
          tenant_id: HQ_TENANT_ID,
          subject_person_id: null,
          details: null,
        });
      }
      const failure = await failureOf(
        asTableOwner(['admissions.duplicate_person_events'], (client) =>
          client.query(`DELETE FROM admissions.duplicate_person_events WHERE flag_id = $1`, [
            flagId,
          ]),
        ),
      );
      expect(failure.code).toBe('42501');
    });

    it('keeps one open release per link, withdrawn only by its requester (M1-28c)', async () => {
      const { flagId } = await duplicatePair('release');
      await step(officer, flagId, 'propose_link', 1);
      await step(officerB, flagId, 'approve_link', 2);
      // Only a link is released, and only at the version read.
      expect(await problemOf(release(officer, flagId, 'request', 2))).toMatchObject({
        status: 409,
        code: 'admissions.version_conflict',
      });
      const first = await release(officer, flagId, 'request', 3);
      const releaseId = first.flag.linkRelease!.id;
      expect(await problemOf(release(officerB, flagId, 'request', 3))).toMatchObject({
        status: 409,
        code: 'admissions.link_release_exists',
      });
      expect(await problemOf(release(officerB, flagId, 'withdraw', releaseId))).toMatchObject({
        status: 409,
        code: 'admissions.link_release_not_open',
      });
      const withdrawn = await release(officer, flagId, 'withdraw', releaseId);
      expect(withdrawn.flag).toMatchObject({ status: 'linked', linkRelease: null });
      expect(await problemOf(release(officerB, flagId, 'complete', releaseId))).toMatchObject({
        status: 409,
        code: 'admissions.link_release_not_open',
      });
      // The release rows are append-only history: never deleted.
      const failure = await failureOf(
        asTableOwner(['admissions.duplicate_link_releases'], (client) =>
          client.query(`DELETE FROM admissions.duplicate_link_releases WHERE flag_id = $1`, [
            flagId,
          ]),
        ),
      );
      expect(failure.code).toBe('23001');
      // Every step is audited on the HQ stream, IDs and codes only.
      const audit = await asTableOwner(['audit.events'], async (client) => {
        const { rows } = await client.query<{ action: string }>(
          `SELECT action FROM audit.events WHERE target_id = $1 ORDER BY occurred_at, id`,
          [releaseId],
        );
        return rows;
      });
      expect(audit.map((row) => row.action)).toEqual([
        'admissions.duplicate_person.release_requested',
        'admissions.duplicate_person.release_withdrawn',
      ]);
    });

    it('closes a release request made at an older version, so it never blocks the flag (M1-28c)', async () => {
      const { flagId } = await duplicatePair('stale');
      await step(officer, flagId, 'propose_link', 1);
      await step(officerB, flagId, 'approve_link', 2);
      const reopen = await release(officer, flagId, 'request', 3);
      await release(officerB, flagId, 'complete', reopen.flag.linkRelease!.id);
      // A keep-separate request at version 4, then the persons are linked again.
      const stale = await release(officer, flagId, 'request', 4);
      await step(officerB, flagId, 'propose_link', 4);
      await step(officer, flagId, 'approve_link', 5);
      const fresh = await release(officerB, flagId, 'request', 6);
      expect(fresh.flag.linkRelease).toMatchObject({
        action: 'reopen',
        requestedBy: officerB.personId,
      });
      const statuses = await asTableOwner(
        ['admissions.duplicate_link_releases'],
        async (client) => {
          const { rows } = await client.query<{ id: string; status: string }>(
            `SELECT id::text, status FROM admissions.duplicate_link_releases WHERE id = $1`,
            [stale.flag.linkRelease!.id],
          );
          return rows;
        },
      );
      expect(statuses).toEqual([{ id: stale.flag.linkRelease!.id, status: 'withdrawn' }]);
      // A first approval holds for 7 days, then the next request replaces it.
      await asTableOwner(['admissions.duplicate_link_releases'], async (client) => {
        await client.query('ALTER TABLE admissions.duplicate_link_releases DISABLE TRIGGER USER');
        await client.query(
          `UPDATE admissions.duplicate_link_releases
              SET requested_at = now() - interval '8 days' WHERE id = $1`,
          [fresh.flag.linkRelease!.id],
        );
        await client.query('ALTER TABLE admissions.duplicate_link_releases ENABLE TRIGGER USER');
      });
      expect(
        await problemOf(release(officer, flagId, 'complete', fresh.flag.linkRelease!.id)),
      ).toMatchObject({ status: 409, code: 'admissions.link_release_not_open' });
      const renewed = await release(officer, flagId, 'request', 6);
      expect(renewed.flag.linkRelease).toMatchObject({ requestedBy: officer.personId });
      // The path names the flag: a release of another flag is not found.
      const other = await duplicatePair('stale-other');
      expect(
        await problemOf(release(officerB, other.flagId, 'complete', renewed.flag.linkRelease!.id)),
      ).toMatchObject({ status: 404 });
    });

    it('lets a proposer withdraw a proposal, and refuses anyone without the review permission', async () => {
      const { flagId } = await duplicatePair('perm');
      await step(officer, flagId, 'propose_link', 1);
      expect((await step(officer, flagId, 'reject_link', 2)).flag.status).toBe('open');

      // An HQ privacy officer holds no review permission: refused by the
      // database even when the route is bypassed.
      const direct = await failureOf(
        as(
          privacyOfficer,
          sql`SELECT admissions.decide_duplicate_person(${flagId}::uuid, 'keep_separate', 3, NULL)`,
        ),
      );
      expect(direct.code).toBe('42501');
      expect(await problemOf(step(privacyOfficer, flagId, 'keep_separate', 3))).toMatchObject({
        status: 403,
        code: 'admissions.permission_denied',
      });
      // A franchise counsellor has no HQ scope at all.
      expect(
        (
          await failureOf(
            as(
              counsellorA,
              sql`SELECT admissions.decide_duplicate_person(${flagId}::uuid, 'keep_separate', 3, NULL)`,
            ),
          )
        ).code,
      ).toBe('42501');
      // The release routes (task 28c): a franchise caller is not found, a
      // non-reviewer is refused, also by the database, and no franchise
      // reads a release.
      expect(await problemOf(release(counsellorA, flagId, 'request', 3))).toMatchObject({
        status: 404,
      });
      expect(await problemOf(release(privacyOfficer, flagId, 'request', 3))).toMatchObject({
        status: 403,
        code: 'admissions.permission_denied',
      });
      for (const call of [
        sql`SELECT admissions.request_link_release(${flagId}::uuid, 3, NULL)`,
        sql`SELECT * FROM admissions.complete_link_release(${randomUUID()}::uuid, NULL)`,
        sql`SELECT admissions.withdraw_link_release(${randomUUID()}::uuid, NULL)`,
      ]) {
        expect((await failureOf(as(privacyOfficer, call))).code).toBe('42501');
      }
      expect(await as(counsellorA, sql`SELECT id FROM admissions.duplicate_link_releases`)).toEqual(
        [],
      );
      expect(
        (
          await failureOf(
            as(
              officer,
              sql`INSERT INTO admissions.duplicate_link_releases
                    (tenant_id, flag_id, flag_row_version, action, requested_by)
                  VALUES (${HQ_TENANT_ID}::uuid, ${flagId}::uuid, 3, 'reopen',
                          ${officer.personId}::uuid)`,
            ),
          )
        ).code,
      ).toBe('42501');
      // No app role writes a flag or sets an identity HMAC directly.
      expect(
        (
          await failureOf(
            as(
              officer,
              sql`UPDATE admissions.duplicate_person_flags SET status = 'linked'
                   WHERE id = ${flagId}::uuid`,
            ),
          )
        ).code,
      ).toBe('42501');
    });

    it('never lets an applicant set an identity HMAC on another person’s application', async () => {
      const { applicationId } = await submitted(franchiseA, 'hmac-owner', uniqueBirthDate());
      const intruder = await registerFakePerson(api, keyStore, fakeEmail('hmac-intruder'));
      const failure = await failureOf(
        asSelf(
          intruder,
          sql`SELECT core.index_applicant_identity(${applicationId}::uuid,
                                                   ${Buffer.alloc(32, 1)}::bytea, 1)`,
        ),
      );
      expect(failure.code).toBe('42501');
      expect((await identityOf(intruder.personId)).indexed).toBe(false);
    });

    it('never matches a person under a legal hold, nor links one', async () => {
      const birthDate = uniqueBirthDate();
      const held = await submitted(franchiseA, 'held-first', birthDate);
      const body = {
        scopeType: 'person' as const,
        scopeId: held.applicant.personId,
        reasonCode: 'litigation',
        caseReference: 'EX-2027/125',
      };
      const placed = await placeLegalHold(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds', body),
        body,
      });
      const later = await submitted(franchiseB, 'held-second', birthDate);
      expect(await flagsOf(later.applicant.personId)).toEqual([]);

      // A flag raised before a hold cannot be linked while it lasts.
      const { first, flagId } = await duplicatePair('held-link');
      const body2 = { ...body, scopeId: first.applicant.personId };
      const placed2 = await placeLegalHold(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds', body2),
        body: body2,
      });
      expect(await problemOf(step(officer, flagId, 'propose_link', 1))).toMatchObject({
        status: 409,
        code: 'admissions.duplicate_person_unavailable',
      });
      for (const hold of [placed, placed2]) {
        await requestLegalHoldRelease(api.writer, {
          caller: await callerOf(privacyOfficer),
          idempotency: idem('POST /v1/legal-holds/:holdId/release-request', {
            reasonCode: 'matter_closed',
          }),
          holdId: hold.hold.id,
          body: { reasonCode: 'matter_closed' },
        });
        await releaseLegalHold(api.writer, {
          caller: await callerOf(privacyOfficerB),
          idempotency: idem('POST /v1/legal-holds/:holdId/release'),
          holdId: hold.hold.id,
        });
      }
      expect((await step(officer, flagId, 'propose_link', 1)).flag.status).toBe('link_proposed');
    });

    it('keeps the HQ queue and its timeline behind the tenant wall for every login role', async () => {
      // HQ rows exist (the pair below); a franchise scope never reaches them.
      await duplicatePair('wall');
      for (const [table, updateColumn] of [
        ['admissions.duplicate_person_flags', 'status'],
        ['admissions.duplicate_person_events', 'to_status'],
      ] as const) {
        const violations = await checkCrossTenantIsolation({
          database: DB,
          table,
          tenantColumn: 'tenant_id',
          own: franchiseA,
          other: HQ_TENANT_ID,
          updateColumn,
          readers: [],
        });
        expect({ table, violations }).toEqual({ table, violations: [] });
      }
    });

    it('refuses a link once one of the two persons is erased', async () => {
      const { first, flagId } = await duplicatePair('erased-link');
      await asTableOwner(['core.persons'], (client) =>
        client.query(
          `UPDATE core.persons SET status = 'erased', erased_at = now(), identity_hmac = NULL,
                  identity_hmac_key_version = NULL WHERE id = $1`,
          [first.applicant.personId],
        ),
      );
      expect(await problemOf(step(officer, flagId, 'propose_link', 1))).toMatchObject({
        status: 409,
        code: 'admissions.duplicate_person_unavailable',
      });
      // Keeping them separate changes no record and stays open to HQ.
      expect((await step(officer, flagId, 'keep_separate', 1)).flag.status).toBe('kept_separate');
      // An erased person is never restored, by any writer.
      const failure = await failureOf(
        asTableOwner(['core.persons'], (client) =>
          client.query(
            `UPDATE core.persons SET status = 'active', erased_at = NULL WHERE id = $1`,
            [first.applicant.personId],
          ),
        ),
      );
      expect(failure.code).toBe('23514');
    });

    it('raises a flag the submission missed in the worker sweep', async () => {
      const first = await submitted(franchiseA, 'sweep-first', uniqueBirthDate());
      const second = await submitted(franchiseB, 'sweep-second', uniqueBirthDate());
      expect(await flagsOf(second.applicant.personId)).toEqual([]);
      // As if the second submission's flag step had failed after its HMAC
      // matched the first person's.
      await asTableOwner(['core.persons'], (client) =>
        client.query(
          `UPDATE core.persons SET identity_hmac = (SELECT identity_hmac FROM core.persons WHERE id = $1),
                  identity_hmac_key_version = 1 WHERE id = $2`,
          [first.applicant.personId, second.applicant.personId],
        ),
      );
      expect(await sweepAll()).toBeGreaterThanOrEqual(1);
      const flags = await flagsOf(second.applicant.personId);
      expect(flags).toHaveLength(1);
      // Matching again raises nothing new for the pair.
      await sweepAll();
      expect(await flagsOf(second.applicant.personId)).toHaveLength(1);
    });

    it('never matches a person whose live application is handled by a tenant under a legal hold', async () => {
      // A franchise of its own, so its hold freezes no other test's data.
      const heldTenant = await newFranchise('XP');
      const birthDate = uniqueBirthDate();
      await submitted(heldTenant, 'tenant-held-first', birthDate);
      const body = {
        scopeType: 'tenant' as const,
        scopeId: heldTenant,
        reasonCode: 'litigation',
        caseReference: 'EX-2027/225',
      };
      const placed = await placeLegalHold(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds', body),
        body,
      });
      const later = await submitted(franchiseB, 'tenant-held-second', birthDate);
      expect(await flagsOf(later.applicant.personId)).toEqual([]);
      await requestLegalHoldRelease(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds/:holdId/release-request', {
          reasonCode: 'matter_closed',
        }),
        holdId: placed.hold.id,
        body: { reasonCode: 'matter_closed' },
      });
      await releaseLegalHold(api.writer, {
        caller: await callerOf(privacyOfficerB),
        idempotency: idem('POST /v1/legal-holds/:holdId/release'),
        holdId: placed.hold.id,
      });
      // Once released, the worker sweep raises the flag.
      await sweepAll();
      expect(await flagsOf(later.applicant.personId)).toHaveLength(1);
    });

    it('never lets an officer see or decide a flag about themself', async () => {
      const birthDate = uniqueBirthDate();
      // An admissions officer who also applied (fake person, "Alex Example").
      const officerApplicant = await hqHolder('admissions_officer');
      const draft = await completeDraft(officerApplicant, await publishedEntry(franchiseA), {
        ...COMPLETE,
        birthDate,
      });
      await submit(officerApplicant, draft.id);
      const other = await submitted(franchiseB, 'self-flag-other', birthDate);
      const flags = await flagsOf(other.applicant.personId);
      expect(flags).toHaveLength(1);
      const flagId = String(flags[0]!.id);

      expect(await problemOf(step(officerApplicant, flagId, 'keep_separate', 1))).toMatchObject({
        status: 403,
        code: 'admissions.permission_denied',
      });
      expect(
        await problemOf(readDuplicatePerson(api.reader, await callerOf(officerApplicant), flagId)),
      ).toMatchObject({ status: 404 });
      const page = await listDuplicatePersons(api.reader, await callerOf(officerApplicant), {
        limit: 100,
      });
      expect(page.items.map((item) => item.id)).not.toContain(flagId);
      // Two others link it; the officer it is about takes no release step.
      await step(officer, flagId, 'propose_link', 1);
      await step(officerB, flagId, 'approve_link', 2);
      expect(await problemOf(release(officerApplicant, flagId, 'request', 3))).toMatchObject({
        status: 403,
        code: 'admissions.permission_denied',
      });
      const requested = await release(officer, flagId, 'request', 3);
      expect(
        await problemOf(
          release(officerApplicant, flagId, 'complete', requested.flag.linkRelease!.id),
        ),
      ).toMatchObject({ status: 403, code: 'admissions.permission_denied' });
    });

    it('keeps a held applicant’s fingerprint on withdrawal and clears it after the release', async () => {
      const held = await submitted(franchiseA, 'hold-unindex', uniqueBirthDate());
      const body = {
        scopeType: 'person' as const,
        scopeId: held.applicant.personId,
        reasonCode: 'litigation',
        caseReference: 'EX-2027/325',
      };
      const placed = await placeLegalHold(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds', body),
        body,
      });
      await withdrawApplication(
        api.writer,
        keyStore,
        write(held.applicant, 'POST /v1/me/applications/{applicationId}/withdraw'),
        held.applicationId,
      );
      expect((await identityOf(held.applicant.personId)).indexed).toBe(true);
      await unindexWithdrawnApplicants(worker.writerPool);
      expect((await identityOf(held.applicant.personId)).indexed).toBe(true);
      await requestLegalHoldRelease(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds/:holdId/release-request', {
          reasonCode: 'matter_closed',
        }),
        holdId: placed.hold.id,
        body: { reasonCode: 'matter_closed' },
      });
      await releaseLegalHold(api.writer, {
        caller: await callerOf(privacyOfficerB),
        idempotency: idem('POST /v1/legal-holds/:holdId/release'),
        holdId: placed.hold.id,
      });
      expect(await unindexWithdrawnApplicants(worker.writerPool)).toBeGreaterThanOrEqual(1);
      expect((await identityOf(held.applicant.personId)).indexed).toBe(false);
    });

    it('stores a held applicant’s fingerprint and matches it only after the release', async () => {
      const birthDate = uniqueBirthDate();
      const first = await submitted(franchiseA, 'held-submit-first', birthDate);
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('held-submit'));
      const body = {
        scopeType: 'person' as const,
        scopeId: applicant.personId,
        reasonCode: 'litigation',
        caseReference: 'EX-2027/425',
      };
      const placed = await placeLegalHold(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds', body),
        body,
      });
      const draft = await completeDraft(applicant, await publishedEntry(franchiseB), {
        ...COMPLETE,
        birthDate,
      });
      await submit(applicant, draft.id);
      // A hold stops destruction, not creation: the fingerprint is stored,
      // but no flag is raised while the hold lasts, not even by the sweep.
      expect((await identityOf(applicant.personId)).indexed).toBe(true);
      await sweepAll();
      expect(await flagsOf(applicant.personId)).toEqual([]);
      await requestLegalHoldRelease(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds/:holdId/release-request', {
          reasonCode: 'matter_closed',
        }),
        holdId: placed.hold.id,
        body: { reasonCode: 'matter_closed' },
      });
      await releaseLegalHold(api.writer, {
        caller: await callerOf(privacyOfficerB),
        idempotency: idem('POST /v1/legal-holds/:holdId/release'),
        holdId: placed.hold.id,
      });
      await sweepAll();
      const flags = await flagsOf(applicant.personId);
      expect(flags).toHaveLength(1);
      // The sweep may reach either person's application first.
      expect([flags[0]!.person_id, flags[0]!.other_person_id].sort()).toEqual(
        [applicant.personId, first.applicant.personId].sort(),
      );
    });

    it('continues the sweep from its saved cursor and alerts when a run stops at the page cap', async () => {
      const birthDate = uniqueBirthDate();
      await submitted(franchiseA, 'cursor-first', birthDate);
      await submitted(franchiseB, 'cursor-second', birthDate);
      const alerts: string[] = [];
      const capped = await flagOpenDuplicatePersons(
        worker.writerPool,
        (alert) => alerts.push(alert.code),
        1,
        1,
      );
      expect(capped.capped).toBe(true);
      expect(alerts).toEqual(['duplicate-person-sweep-capped']);
      // The next run continues after the saved cursor instead of starting over.
      const cursor = async () =>
        asTableOwner([], async (client) => {
          const { rows } = await client.query<{ last: string | null }>(
            `SELECT last_application_id::text AS last FROM admissions.duplicate_person_sweep`,
          );
          return rows[0]!.last;
        });
      const before = await cursor();
      expect(before).not.toBeNull();
      await flagOpenDuplicatePersons(worker.writerPool, undefined, 1, 1);
      expect((await cursor())! > before!).toBe(true);
      // A full run ends on an empty page and starts over next time.
      const full = await flagOpenDuplicatePersons(worker.writerPool);
      expect(full.capped).toBe(false);
      expect(await cursor()).toBeNull();
    });

    it('keeps a held applicant’s existing fingerprint when they submit again with another birth date', async () => {
      const held = await submitted(franchiseA, 'held-resubmit', uniqueBirthDate());
      const original = await hmacOf(held.applicant.personId);
      expect(original).not.toBeNull();
      const body = {
        scopeType: 'person' as const,
        scopeId: held.applicant.personId,
        reasonCode: 'litigation',
        caseReference: 'EX-2027/625',
      };
      const placed = await placeLegalHold(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds', body),
        body,
      });
      await withdrawApplication(
        api.writer,
        keyStore,
        write(held.applicant, 'POST /v1/me/applications/{applicationId}/withdraw'),
        held.applicationId,
      );
      const again = await completeDraft(held.applicant, await publishedEntry(franchiseA), {
        ...COMPLETE,
        birthDate: uniqueBirthDate(),
      });
      await submit(held.applicant, again.id);
      // Under a hold an existing fingerprint is never replaced.
      expect(await hmacOf(held.applicant.personId)).toBe(original);
      await requestLegalHoldRelease(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds/:holdId/release-request', {
          reasonCode: 'matter_closed',
        }),
        holdId: placed.hold.id,
        body: { reasonCode: 'matter_closed' },
      });
      await releaseLegalHold(api.writer, {
        caller: await callerOf(privacyOfficerB),
        idempotency: idem('POST /v1/legal-holds/:holdId/release'),
        holdId: placed.hold.id,
      });
    });

    it('never matches an applicant whose applications are all withdrawn', async () => {
      const birthDate = uniqueBirthDate();
      const gone = await submitted(franchiseA, 'gone-first', birthDate);
      await withdrawApplication(
        api.writer,
        keyStore,
        write(gone.applicant, 'POST /v1/me/applications/{applicationId}/withdraw'),
        gone.applicationId,
      );
      expect((await identityOf(gone.applicant.personId)).indexed).toBe(false);
      const later = await submitted(franchiseB, 'gone-second', birthDate);
      expect(await flagsOf(later.applicant.personId)).toEqual([]);
      // Even with its HMAC back (a missed clean-up), a withdrawn applicant
      // never matches: the match checks for a live application itself.
      await asTableOwner(['core.persons'], (client) =>
        client.query(
          `UPDATE core.persons SET identity_hmac = (SELECT identity_hmac FROM core.persons WHERE id = $1),
                  identity_hmac_key_version = 1 WHERE id = $2`,
          [later.applicant.personId, gone.applicant.personId],
        ),
      );
      await sweepAll();
      expect(await flagsOf(later.applicant.personId)).toEqual([]);
    });
  });
});
