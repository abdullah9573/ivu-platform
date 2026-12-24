import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  loadCallerAccess,
  withTransactionContext,
  type DatabaseClients,
  type IdempotencyRequest,
} from './platform/index.js';
import { startFloci, type StartedFloci } from './platform/aws/testing/floci-container.js';
import { FIXTURE_PROGRAM_VERSION } from './platform/db/testing/catalog-fixtures.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  failureOf,
  fakeEmail,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  type FakePerson,
  type SeededOperator,
} from './platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from './platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from './platform/db/roles.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
import {
  FileVerificationJob,
  LocalFakeMalwareScanner,
  S3ObjectStorage,
  readFileRecord,
} from './modules/files/index.js';
import {
  LetterVerificationLimiter,
  approveLetter,
  createCalendar,
  createIntake,
  createSession,
  issueOwnLetterDownload,
  listLetterQueue,
  listOwnLetters,
  readRegistrarLetter,
  rejectLetter,
  requestLetter,
  revokeLetter,
  verifyLetter,
  type LetterCaller,
} from './modules/sis/index.js';

// Enrolment letters against the real database and the local S3 emulator
// (Milestone 1 task 58 "Done when": a letter is issued only after approval
// and matches the record; each issue has an audit event; a student cannot
// approve their own; the verification route answers valid, revoked and
// unknown without other personal data and refuses floods; SRS CMS-SIS-06,
// CMS-AWARD-03). The student record rows are written as the table owner
// (the enrollment path has its own suite, task 28); everything else goes
// through the application functions the routes call, and the generated
// letter through the worker's real file checks. Persons, numbers and the
// awarding body text are fake. scratch_enrolment_letters is used only by
// this file.

const DB = 'scratch_enrolment_letters';
/** A user-assigned country of this file only, with its own authorization. */
const COUNTRY = 'XQ';
const AWARDING_BODY = 'Example Awarding Body (Fixture) Ltd - Faculty of Examples';

const SIGNOFF_ROLES = [
  'academic_board',
  'registrar',
  'legal_counsel',
  'security_officer',
  'franchise_director',
];

function signoffs(): string {
  return JSON.stringify(
    SIGNOFF_ROLES.map((role, index) => ({
      role,
      signatory: `fixture_signatory_${'abcde'[index]}`,
      signed_on: '2026-12-20',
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
      return { status: error.getStatus(), code: typeof body === 'object' ? body.code : body };
    }
    throw error;
  }
  throw new Error('expected the call to fail');
}

const REQUEST = 'POST /v1/students/me/enrolment-letters';
const APPROVE = 'POST /v1/enrolment-letters/:letterId/approve';

describe('enrolment letters (M1-58, CMS-SIS-06, CMS-AWARD-03)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let sealer: DatabaseClients;
  let floci: StartedFloci;
  let storage: S3ObjectStorage;
  let verification: FileVerificationJob;
  let seeded: SeededOperator;
  let franchise: string;
  let intakeId: string;
  let authorizationId: string;
  let registrar: FakePerson;
  let otherRegistrar: FakePerson;
  let counter = 0;

  async function member(tenantId: string, roleCode: string, label: string): Promise<FakePerson> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(label));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now() - interval '1 day')`,
        [tenantId, membershipId, person.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId,
      membershipId,
      roleCode,
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    return person;
  }

  async function callerOf(person: FakePerson): Promise<LetterCaller> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return { personId: person.personId, tenantIds: access.tenantIds };
  }

  async function asTableOwner(
    tables: readonly string[],
    work: (client: pg.Client) => Promise<unknown>,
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

  /** Makes `person` a student of the franchise with one active enrollment; returns its id. */
  async function enrol(person: FakePerson): Promise<string> {
    counter += 1;
    const enrollmentId = randomUUID();
    await asTableOwner(
      ['sis.students', 'sis.student_tenant_links', 'sis.program_enrollments'],
      async (client) => {
        await client.query(
          `INSERT INTO sis.students (student_id, student_number) VALUES ($1, $2)
           ON CONFLICT DO NOTHING`,
          [person.personId, `S${String(700_000_000 + counter)}`],
        );
        await client.query(
          `INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason,
             source_type, source_id)
           VALUES ($1, $2, now() - interval '1 day', 'delivering', 'program_enrollment', $3)
           ON CONFLICT DO NOTHING`,
          [person.personId, franchise, enrollmentId],
        );
        await client.query(
          `INSERT INTO sis.program_enrollments (id, student_id, program_version_id, intake_id,
             enrolled_via_tenant_id, application_id, program_authorization_id, started_on)
           VALUES ($1, $2, $3, $4, $5, $6, $7, '2099-09-01')`,
          [
            enrollmentId,
            person.personId,
            FIXTURE_PROGRAM_VERSION,
            intakeId,
            franchise,
            randomUUID(),
            authorizationId,
          ],
        );
      },
    );
    // The student's person link, as the enrollment path writes it (task 28).
    await withTransactionContext(
      worker.writer,
      { tenantIds: [franchise], personId: null, scopeAll: false },
      (tx) => tx.execute(sql`SELECT core.link_student(${person.personId}::uuid)`),
    );
    return enrollmentId;
  }

  function ask(student: FakePerson, programEnrollmentId: string, key?: IdempotencyRequest) {
    const body = { programEnrollmentId, purpose: 'visa' as const };
    return requestLetter(
      api.writer,
      { caller: { personId: student.personId }, idempotency: key ?? idem(REQUEST, body) },
      body,
    );
  }

  async function approve(
    by: FakePerson,
    letterId: string,
    rowVersion = 1,
    key: IdempotencyRequest = idem(APPROVE, { rowVersion }),
  ) {
    return approveLetter(
      api.writer,
      { keyStore, writer: storage },
      { caller: await callerOf(by), idempotency: key },
      letterId,
      rowVersion,
    );
  }

  /** The generated file of a letter, as the table owner sees it. */
  async function letterFile(
    letterId: string,
  ): Promise<{ id: string; key: string; status: string }> {
    // FORCE binds the owner too: unforced inside a transaction that is
    // rolled back, so nothing changes.
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE sis.enrolment_letters NO FORCE ROW LEVEL SECURITY');
      await client.query('ALTER TABLE core.files NO FORCE ROW LEVEL SECURITY');
      const result = await client.query<{ id: string; key: string; status: string }>(
        `SELECT f.id::text, f.s3_key AS key, f.status FROM sis.enrolment_letters l
           JOIN core.files f ON f.tenant_id = $2 AND f.id = l.file_id WHERE l.id = $1`,
        [letterId, HQ_TENANT_ID],
      );
      return result.rows[0]!;
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  }

  /** Runs the worker's checks on a generated file, as the worker would. */
  async function verifyFile(fileId: string): Promise<void> {
    const handler = verification.handler();
    const row = await withTransactionContext(
      worker.writer,
      { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
      (tx) => handler.load(tx, fileId),
    );
    if (row === null) throw new Error('file not visible to the worker');
    await handler.afterCommit!(row, {
      tenantId: HQ_TENANT_ID,
      sourceId: fileId,
      correlationId: randomUUID(),
    });
  }

  /** The text of the stored letter (the PDF strings are plain text). */
  async function letterText(key: string): Promise<string> {
    const head = await storage.head(key);
    const chunks: Uint8Array[] = [];
    for await (const chunk of storage.read(key, head!.versionId!)) chunks.push(chunk);
    return Buffer.concat(chunks).toString('latin1');
  }

  async function auditCount(action: string, targetId: string): Promise<number> {
    // The sealer reads every event (the table owner is bound by FORCE RLS).
    const { rows } = await sealer.writerPool.query(
      `SELECT 1 FROM audit.events WHERE tenant_id = $1 AND action = $2 AND target_id = $3`,
      [HQ_TENANT_ID, action, targetId],
    );
    return rows.length;
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    floci = await startFloci();
    storage = new S3ObjectStorage({
      bucket: floci.bucket,
      region: floci.region,
      endpoint: floci.endpoint,
    });
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    verification = new FileVerificationJob({
      db: worker.writer,
      storage,
      scanner: new LocalFakeMalwareScanner({ nodeEnv: 'test', storage }),
    });
    seeded = await seedOperator(DB, api, keyStore);
    franchise = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise L');
    registrar = await member(HQ_TENANT_ID, 'registrar', 'registrar');
    otherRegistrar = await member(HQ_TENANT_ID, 'registrar', 'other-registrar');

    authorizationId = randomUUID();
    const sync = await connect('app_refdata_sync', DB);
    try {
      await sync.query('BEGIN');
      await sync.query(
        `INSERT INTO ref.countries (code, name, default_currency, default_timezone)
         VALUES ($1, 'Example Country XQ', 'XTS', 'UTC') ON CONFLICT DO NOTHING`,
        [COUNTRY],
      );
      await sync.query(
        `INSERT INTO compliance.program_authorizations (id, program_version_id, country_code,
           delivery_mode, awarding_body, qualification_level, recognition_notes, valid_from,
           approved_by, approval_ref, signoffs)
         VALUES ($1, $2, $3, 'online', $4, 'ce', 'Example note that no letter prints',
                 '2020-01-01T00:00:00Z', 'test_fixture', 'fixture', $5::jsonb)`,
        [authorizationId, FIXTURE_PROGRAM_VERSION, COUNTRY, AWARDING_BODY, signoffs()],
      );
      await sync.query('COMMIT');
    } catch (error) {
      await sync.query('ROLLBACK');
      throw error;
    } finally {
      await sync.end();
    }

    const structureCaller = { personId: randomUUID(), tenantIds: [HQ_TENANT_ID] };
    const structure = () => ({ caller: structureCaller, idempotency: idem('POST /v1/test') });
    const calendar = await createCalendar(api.writer, structure(), {
      code: `CAL-${randomUUID().slice(0, 8).toUpperCase()}`,
      name: 'Example calendar',
    });
    const session = await createSession(api.writer, structure(), calendar.value.id, {
      sessionType: 'term',
      code: 'T2099L',
      name: 'Example term 2099',
      startsOn: '2099-09-01',
      endsOn: '2099-12-31',
      timezone: 'UTC',
    });
    intakeId = (
      await createIntake(api.writer, structure(), {
        programVersionId: FIXTURE_PROGRAM_VERSION,
        sessionId: session.value.id,
        applicationDeadline: '2099-08-01T00:00:00Z',
      })
    ).value.id;
  }, 240_000);

  afterAll(async () => {
    await Promise.all([api?.close(), worker?.close(), sealer?.close()]);
    await floci?.container.stop();
  });

  it('issues a letter only after a registrar approves it, matching the record, audited', async () => {
    const student = await registerFakePerson(api, keyStore, fakeEmail('student'));
    const enrollmentId = await enrol(student);

    // The request, retried with the same key and asked again with another.
    const key = idem(REQUEST, { programEnrollmentId: enrollmentId, purpose: 'visa' });
    const asked = await ask(student, enrollmentId, key);
    expect(asked.outcome.result.statusCode).toBe(201);
    expect(asked.body).toMatchObject({ status: 'requested', downloadable: false });
    const letterId = asked.body.id;
    expect((await ask(student, enrollmentId, key)).outcome.replayed).toBe(true);
    const again = await ask(student, enrollmentId);
    expect(again.outcome.result.statusCode).toBe(200);
    expect(again.body.id).toBe(letterId);
    expect(await auditCount('sis.letter.requested', letterId)).toBe(1);

    // Nothing to download before approval; another person's enrollment is unknown.
    expect(
      await problemOf(
        issueOwnLetterDownload(api.writer, storage, {
          personId: student.personId,
          letterId,
          route: 'GET /test',
        }),
      ),
    ).toMatchObject({ status: 404 });
    const stranger = await registerFakePerson(api, keyStore, fakeEmail('stranger'));
    await enrol(stranger);
    expect(await problemOf(ask(stranger, enrollmentId))).toMatchObject({ status: 404 });

    // The registrar's queue and view: the facts the record holds today,
    // the awarding body word for word.
    const queue = await listLetterQueue(api.reader, await callerOf(registrar), {
      status: 'requested',
      limit: 50,
    });
    expect(queue.items.map((item) => item.id)).toContain(letterId);
    const view = await readRegistrarLetter(
      api.writer,
      keyStore,
      await callerOf(registrar),
      letterId,
      'GET /v1/enrolment-letters/:letterId',
    );
    expect(view).toMatchObject({
      status: 'requested',
      studentName: 'Alex Example',
      facts: {
        awardingBody: AWARDING_BODY,
        qualificationLevel: 'ce',
        deliveryMode: 'online',
        startedOn: '2099-09-01',
      },
    });

    // Approval generates, stores and issues the letter, once.
    const approveKey = idem(APPROVE, { rowVersion: 1 });
    const issued = await approve(registrar, letterId, 1, approveKey);
    expect(issued.body).toMatchObject({
      status: 'issued',
      decidedBy: registrar.personId,
      facts: { ...view.facts, awardingBody: AWARDING_BODY },
    });
    expect(await auditCount('sis.letter.issued', letterId)).toBe(1);
    const replay = await approve(registrar, letterId, 1, approveKey);
    expect(replay.outcome.replayed).toBe(true);
    expect(await problemOf(approve(registrar, letterId, 2))).toMatchObject({
      status: 409,
      code: 'sis.letter_not_requested',
    });
    expect(await auditCount('sis.letter.issued', letterId)).toBe(1);

    // The file is served only once the worker's checks made it available.
    const file = await letterFile(letterId);
    expect(file.status).toBe('uploaded');
    expect(issued.body.fileState).toBe('checking');
    expect((await listOwnLetters(api.reader, student.personId)).items).toContainEqual(
      expect.objectContaining({ id: letterId, fileState: 'checking', downloadable: false }),
    );
    expect(
      await problemOf(
        issueOwnLetterDownload(api.writer, storage, {
          personId: student.personId,
          letterId,
          route: 'GET /test',
        }),
      ),
    ).toMatchObject({ status: 409, code: 'sis.letter_file_not_ready' });
    await verifyFile(file.id);
    expect((await letterFile(letterId)).status).toBe('available');
    const link = await issueOwnLetterDownload(api.writer, storage, {
      personId: student.personId,
      letterId,
      route: 'GET /v1/students/me/enrolment-letters/:letterId/download',
    });
    expect(link.url).toContain(file.key);
    expect(await auditCount('sis.letter.download_issued', letterId)).toBe(1);
    expect((await listOwnLetters(api.reader, student.personId)).items).toContainEqual(
      expect.objectContaining({
        id: letterId,
        status: 'issued',
        downloadable: true,
        fileState: 'available',
      }),
    );
    // The approving registrar, the file's server-side uploader, cannot read
    // it through the generic file routes.
    const registrarAccess = await loadCallerAccess(api.writer, registrar.personId);
    expect(
      await problemOf(
        readFileRecord(
          api.reader,
          {
            personId: registrar.personId,
            tenantIds: registrarAccess.tenantIds,
            grants: registrarAccess.grants,
          },
          HQ_TENANT_ID,
          file.id,
        ),
      ),
    ).toMatchObject({ status: 404 });
    // Only the student downloads it.
    expect(
      await problemOf(
        issueOwnLetterDownload(api.writer, storage, {
          personId: stranger.personId,
          letterId,
          route: 'GET /test',
        }),
      ),
    ).toMatchObject({ status: 404 });

    // The letter states the facts and the reference, and no accreditation.
    const text = await letterText(file.key);
    expect(text).toContain(`(Awarding body: ${AWARDING_BODY.replace(/[()]/g, '\\$&')}) Tj`);
    expect(text).toContain('(Alex Example) Tj');
    expect(text).not.toContain('Example note that no letter prints');
    const reference = /Verification reference: (IVU-[0-9A-Z-]+)\)/.exec(text)![1]!;

    // The public check: valid, then revoked; unknown for anything else.
    const limiter = new LetterVerificationLimiter();
    expect(await verifyLetter(api.reader, limiter, reference)).toEqual({ status: 'valid' });
    expect(
      await verifyLetter(api.reader, limiter, reference.toLowerCase().replaceAll('-', ' ')),
    ).toEqual({ status: 'valid' });
    expect(await verifyLetter(api.reader, limiter, 'IVU-00000-00000-00000-00000-00000-0')).toEqual({
      status: 'unknown',
    });
    expect(await verifyLetter(api.reader, limiter, 'IVU-not-a-reference')).toEqual({
      status: 'unknown',
    });
    const revoked = await revokeLetter(
      api.writer,
      { caller: await callerOf(otherRegistrar), idempotency: idem('POST /revoke') },
      letterId,
      { rowVersion: 2, reason: 'issued_in_error' },
    );
    expect(revoked.body).toMatchObject({ status: 'revoked', revokeReason: 'issued_in_error' });
    expect(await auditCount('sis.letter.revoked', letterId)).toBe(1);
    expect(await verifyLetter(api.reader, limiter, reference)).toEqual({ status: 'revoked' });
    expect(
      await problemOf(
        issueOwnLetterDownload(api.writer, storage, {
          personId: student.personId,
          letterId,
          route: 'GET /test',
        }),
      ),
    ).toMatchObject({ status: 404 });
  });

  it('refuses floods of the public check', async () => {
    // A fixed clock, so no minute boundary falls between the checks.
    const limiter = new LetterVerificationLimiter({
      perProcessMinute: 2,
      now: () => new Date('2099-01-01T00:00:10Z'),
    });
    const check = () => verifyLetter(api.reader, limiter, 'IVU-00000-00000-00000-00000-00000-0');
    await check();
    await check();
    expect(await problemOf(check())).toMatchObject({ status: 429, code: 'rate_limited' });
  });

  it('never lets a registrar decide about their own letter, nor a student approve', async () => {
    // A registrar who is also a student asks for a letter.
    const enrollmentId = await enrol(registrar);
    const asked = await ask(registrar, enrollmentId);
    expect(await problemOf(approve(registrar, asked.body.id))).toEqual({
      status: 403,
      code: 'sis.letter_own',
    });
    expect(
      await problemOf(
        rejectLetter(
          api.writer,
          { caller: await callerOf(registrar), idempotency: idem('POST /reject') },
          asked.body.id,
          { rowVersion: 1, reason: 'other' },
        ),
      ),
    ).toEqual({ status: 403, code: 'sis.letter_own' });
    // A student without the registrar role cannot approve anything.
    const student = await registerFakePerson(api, keyStore, fakeEmail('plain-student'));
    expect(await problemOf(approve(student, asked.body.id))).toMatchObject({ status: 404 });
    // Another registrar rejects it, with a reason and an audit event.
    const rejected = await rejectLetter(
      api.writer,
      { caller: await callerOf(otherRegistrar), idempotency: idem('POST /reject') },
      asked.body.id,
      { rowVersion: 1, reason: 'duplicate_request' },
    );
    expect(rejected.body).toMatchObject({ status: 'rejected', rejectReason: 'duplicate_request' });
    expect(await auditCount('sis.letter.rejected', asked.body.id)).toBe(1);
  });

  it('refuses to issue a letter once the record no longer supports it', async () => {
    const student = await registerFakePerson(api, keyStore, fakeEmail('withdrawn'));
    const enrollmentId = await enrol(student);
    const asked = await ask(student, enrollmentId);
    await asTableOwner(['sis.program_enrollments'], (client) =>
      client.query(
        `UPDATE sis.program_enrollments SET status = 'withdrawn', row_version = row_version + 1
          WHERE id = $1`,
        [enrollmentId],
      ),
    );
    expect(await problemOf(approve(registrar, asked.body.id))).toEqual({
      status: 409,
      code: 'sis.letter_enrollment_inactive',
    });
    // No new letter for an enrollment that is not active.
    expect(await problemOf(ask(student, enrollmentId))).toMatchObject({ status: 404 });
  });

  it('refuses franchise staff and HQ staff without the code (TEN-01)', async () => {
    const student = await registerFakePerson(api, keyStore, fakeEmail('walls'));
    const asked = await ask(student, await enrol(student));
    const letterId = asked.body.id;
    const counsellor = await member(franchise, 'counsellor', 'franchise-counsellor');
    const officer = await member(HQ_TENANT_ID, 'admissions_officer', 'hq-officer');
    // A break-glass registrar cannot exist: the database refuses break-glass
    // on an inheriting HQ role (core.break_glass_too_wide); the letter check
    // also excludes break-glass (core.holds_standard_permission()).
    const reads = async (person: FakePerson) => {
      const caller = await callerOf(person);
      return [
        await problemOf(listLetterQueue(api.reader, caller, { status: 'requested', limit: 10 })),
        await problemOf(readRegistrarLetter(api.writer, keyStore, caller, letterId, 'GET /test')),
        await problemOf(approve(person, letterId)),
        await problemOf(
          rejectLetter(api.writer, { caller, idempotency: idem('POST /reject') }, letterId, {
            rowVersion: 1,
            reason: 'other',
          }),
        ),
      ];
    };
    // The franchise's own staff: HQ is not in their scope, so nothing exists.
    for (const answer of await reads(counsellor)) expect(answer).toMatchObject({ status: 404 });
    // HQ staff without the code: the database refuses
    // (core.caller_may_approve_letters()).
    for (const answer of await reads(officer)) {
      expect(answer).toEqual({ status: 403, code: 'sis.permission_denied' });
    }
    expect(await auditCount('sis.letter.read', letterId)).toBe(0);
    expect(await auditCount('sis.letter.issued', letterId)).toBe(0);
  });

  it('keeps the letters behind the definers: no login role reads or writes the table', async () => {
    const failure = await failureOf(
      withTransactionContext(
        api.writer,
        { tenantIds: [HQ_TENANT_ID], personId: registrar.personId, scopeAll: false },
        (tx) => tx.execute(sql`SELECT count(*) FROM sis.enrolment_letters`),
      ),
    );
    expect(failure.code).toBe('42501');
  });
});
