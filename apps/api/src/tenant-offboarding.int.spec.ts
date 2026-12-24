import { randomBytes, randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  KeyStoreError,
  idempotencyRequestHash,
  loadCallerAccess,
  personKeyId,
  storedCiphertext,
  withTransactionContext,
  type DatabaseClients,
  type IdempotencyRequest,
  type TransactionContext,
} from './platform/index.js';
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
import { lifecycleReadyFor } from './platform/db/testing/onboarding-fixtures.js';
import { connect, createTestClients } from './platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from './platform/db/roles.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
import { moveExitStudents, openExitCase, removeExitAccess } from './modules/franchise/index.js';
import { createCalendar, createIntake, createSession } from './modules/sis/index.js';
import {
  deleteOffboardedLeadsAfterHold,
  deleteOffboardingLead,
  offboardingExportAdmissions,
} from './modules/admissions/index.js';
import {
  checkOffboardingIdentities,
  createOffboardingExportLink,
  deleteOffboardingLocalCopies,
  disableOffboardingIntegrations,
  downloadOffboardingExport,
  openOffboarding,
  readOffboarding,
  readOffboardingExportDetails,
  releaseOffboardingExport,
  requestOffboardingExport,
  reviewOffboarding,
  revokeOffboardingDomains,
  submitOffboarding,
  type OffboardingCaller,
} from './modules/tenancy/index.js';

// The offboarding of an exited franchise against the real database
// (Milestone 1 task 52 "Done when": the checklist cannot close without the
// independent review; an export without the second approval, or with
// student personal data and no recorded lawful basis, is refused; the
// recipient's access ends with the export; held or authoritative records
// survive; deleted local copies are unreadable; the tenant's domains and
// integrations stop working; SRS TEN-09). The franchise exits through the
// task 51 functions; fixture rows the paths under test do not write are
// written as the table owner. Persons and tenants are fake.
// scratch_tenant_offboarding is used only by this file.

const DB = 'scratch_tenant_offboarding';

function idem(route = 'POST /test', body: unknown = {}): IdempotencyRequest {
  return {
    key: `test-${randomUUID()}`,
    route,
    requestHash: idempotencyRequestHash({ method: 'POST', route, body }),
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

describe('tenant offboarding (M1-52, TEN-09)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const READER = { kind: 'service', id: randomUUID() } as const;
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let seeded: SeededOperator;
  let intakeId: string;
  let directorA: FakePerson;
  let directorB: FakePerson;
  let offboarder: FakePerson;
  let reviewer: FakePerson;
  let approver: FakePerson;
  let counter = 0;

  async function membership(tenantId: string, person: FakePerson): Promise<string> {
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', async (client) => {
      await client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'new_person', now() - interval '1 day')`,
        [tenantId, membershipId, person.personId],
      );
      await client.query(`SELECT core.apply_person_link($1, $2, 'staff', $3, NULL, NULL, NULL)`, [
        tenantId,
        person.personId,
        membershipId,
      ]);
    });
    return membershipId;
  }

  async function member(
    tenantId: string,
    roleCode: string,
    label: string,
    secondApprovedBy?: string,
  ): Promise<FakePerson> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(label));
    await bootstrapGrant(DB, {
      tenantId,
      membershipId: await membership(tenantId, person),
      roleCode,
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
      ...(secondApprovedBy === undefined ? {} : { secondApprovedBy }),
    });
    return person;
  }

  async function callerOf(person: FakePerson): Promise<OffboardingCaller> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return { personId: person.personId, tenantIds: access.tenantIds };
  }

  async function writeOf(person: FakePerson, tenantId: string) {
    return { caller: await callerOf(person), tenantId, idempotency: idem() };
  }

  async function asPerson<T>(
    person: FakePerson,
    work: (tx: Parameters<Parameters<typeof withTransactionContext>[2]>[0]) => Promise<T>,
  ): Promise<T> {
    const caller = await callerOf(person);
    const context: TransactionContext = {
      tenantIds: caller.tenantIds,
      personId: person.personId,
      scopeAll: false,
    };
    return withTransactionContext(api.writer, context, work);
  }

  /**
   * Works as the table owner past RLS, in one transaction; fixture writes
   * also pass the guard triggers (`withoutTriggers`).
   */
  async function asTableOwner(
    tables: readonly string[],
    work: (client: pg.Client) => Promise<unknown>,
    withoutTriggers = false,
  ): Promise<void> {
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      for (const table of tables) {
        await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
        if (withoutTriggers) await client.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      }
      await work(client);
      for (const table of tables) {
        if (withoutTriggers) await client.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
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

  /** Rows read as the table owner (RLS off for the listed tables). */
  async function ownerRows<R>(
    tables: readonly string[],
    text: string,
    params: unknown[],
  ): Promise<R[]> {
    let rows: R[] = [];
    await asTableOwner(tables, async (client) => {
      rows = (await client.query(text, params)).rows as R[];
    });
    return rows;
  }

  /** A student with one enrollment through `tenantId`. */
  async function enrol(person: FakePerson, tenantId: string): Promise<string> {
    counter += 1;
    const enrollmentId = randomUUID();
    const studentNumber = `S${String(700_000_000 + counter)}`;
    await asTableOwner(
      ['sis.students', 'sis.student_tenant_links', 'sis.program_enrollments'],
      async (client) => {
        await client.query(
          `INSERT INTO sis.students (student_id, student_number) VALUES ($1, $2)`,
          [person.personId, studentNumber],
        );
        await client.query(
          `INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason,
             source_type, source_id)
           VALUES ($1, $2, now() - interval '1 day', 'delivering', 'program_enrollment', $3)`,
          [person.personId, tenantId, enrollmentId],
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
            tenantId,
            randomUUID(),
            randomUUID(),
          ],
        );
      },
    );
    await withTransactionContext(
      worker.writer,
      { tenantIds: [tenantId], personId: null, scopeAll: false },
      (tx) => tx.execute(sql`SELECT core.link_student(${person.personId}::uuid)`),
    );
    return studentNumber;
  }

  /** A lead of the tenant whose name is encrypted under its own data key. */
  async function lead(
    tenantId: string,
    converted = false,
  ): Promise<{ dekId: string; name: Buffer }> {
    const dekId = await keyStore.createDataKey();
    const sealed = await keyStore.encrypt(personKeyId(dekId), Buffer.from('Example Lead'));
    const name = Buffer.from(sealed.bytes);
    await asTableOwner(
      ['admissions.leads'],
      (client) =>
        client.query(
          `INSERT INTO admissions.leads (tenant_id, catalog_entry_id, campaign_source, status,
             dek_id, given_name_enc, family_name_enc, email_enc, email_hmac, hmac_key_version,
             created_by, first_contact_at, first_contact_method, first_contact_by,
             converted_application_id, converted_at)
           VALUES ($1, $2, 'example_fair', $7, $3, $4, $4, $4, $5, 1, $6,
                   CASE WHEN $8 THEN now() - interval '1 hour' END,
                   CASE WHEN $8 THEN 'email' END, CASE WHEN $8 THEN $6::uuid END,
                   CASE WHEN $8 THEN gen_random_uuid() END, CASE WHEN $8 THEN now() END)`,
          [
            tenantId,
            randomUUID(),
            dekId,
            name,
            randomBytes(32),
            randomUUID(),
            converted ? 'converted' : 'new',
            converted,
          ],
        ),
      true,
    );
    return { dekId, name };
  }

  async function domainAndAccount(tenantId: string): Promise<void> {
    await asTableOwner(
      ['franchise.tenant_domains', 'finance.provider_accounts'],
      async (c) => {
        await c.query(
          `INSERT INTO franchise.tenant_domains (tenant_id, domain, verification_token, status,
           added_by, verified_by, verified_at)
         VALUES ($1, $2, $3, 'verified', $4, $4, now())`,
          [
            tenantId,
            `franchise-${randomUUID().slice(0, 8)}.example`,
            randomBytes(32).toString('base64url'),
            randomUUID(),
          ],
        );
        await c.query(
          `INSERT INTO finance.provider_accounts (tenant_id, provider, account_ref, currency,
           time_zone, config_secret_ref, created_by)
         VALUES ($1, 'fake', $2, 'XTS', 'UTC', 'example/secret', $3)`,
          [tenantId, `acct_${randomUUID().slice(0, 8)}`, randomUUID()],
        );
      },
      true,
    );
  }

  /**
   * A student enrolled through `tenantId` whose program enrollment later
   * transferred to another franchise and completed there (task 30): the
   * export may say it moved away, never what happened after.
   */
  async function movedAway(tenantId: string): Promise<string> {
    counter += 1;
    const studentId = randomUUID();
    const enrollmentId = randomUUID();
    const studentNumber = `S${String(700_000_000 + counter)}`;
    await asTableOwner(
      ['sis.students', 'sis.program_enrollments', 'sis.transfers'],
      async (client) => {
        await client.query(
          `INSERT INTO sis.students (student_id, student_number) VALUES ($1, $2)`,
          [studentId, studentNumber],
        );
        await client.query(
          `INSERT INTO sis.program_enrollments (id, student_id, program_version_id, intake_id,
           enrolled_via_tenant_id, application_id, program_authorization_id, started_on, status,
           completed_on)
         VALUES ($1, $2, $3, $4, $5, $6, $7, '2099-09-01', 'completed', '2100-06-30')`,
          [
            enrollmentId,
            studentId,
            FIXTURE_PROGRAM_VERSION,
            intakeId,
            tenantId,
            randomUUID(),
            randomUUID(),
          ],
        );
        await client.query(
          `INSERT INTO sis.transfers (student_id, program_enrollment_id, from_tenant_id, to_tenant_id,
           status, requested_by, comment_deadline, accepted_by, accepted_at,
           receiving_authorization_id, approved_by, approved_at, effective_at, completed_at)
         VALUES ($1, $2, $3, $4, 'completed', $5, now(), $6, now(), $7, $8, now(), now(), now())`,
          [
            studentId,
            enrollmentId,
            tenantId,
            randomUUID(),
            randomUUID(),
            randomUUID(),
            randomUUID(),
            randomUUID(),
          ],
        );
      },
    );
    return studentNumber;
  }

  async function setStatus(by: FakePerson, tenantId: string, status: string): Promise<string> {
    const rows = await asPerson(by, (tx) =>
      tx.execute<{ id: string }>(
        sql`SELECT core.set_tenant_status(${tenantId}::uuid, ${status}, 'setup_step',
                                          'Example reason text')::text AS id`,
      ),
    );
    return rows.rows[0]!.id;
  }

  /**
   * A franchise with an admin, a student, a lead, a domain and a provider
   * account, taken through the task 51 exit to `exited`.
   */
  async function exitedFranchise(label: string) {
    const franchise = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, `Example ${label}`);
    await lifecycleReadyFor(DB, franchise);
    const admin = await member(franchise, 'franchise_admin', `${label}-admin`);
    const student = await registerFakePerson(api, keyStore, fakeEmail(`${label}-student`));
    const studentNumber = await enrol(student, franchise);
    const movedNumber = await movedAway(franchise);
    const theLead = await lead(franchise);
    const convertedLead = await lead(franchise, true);
    await domainAndAccount(franchise);
    // A centre of the franchise with its own lead and domain.
    const centre = await createNetworkTenant(DB, 'centre', franchise, `Example ${label} Centre`);
    const centreLead = await lead(centre);
    await domainAndAccount(centre);
    await setStatus(directorA, franchise, 'contracted');
    const termination = await setStatus(directorA, franchise, 'terminated');
    await asPerson(directorB, (tx) =>
      tx.execute(sql`SELECT core.approve_tenant_status_change(${termination}::uuid)`),
    );
    const write = async () => ({
      caller: await callerOf(directorA),
      tenantId: franchise,
      idempotency: idem(),
    });
    await openExitCase(api.writer, await write());
    await removeExitAccess(api.writer, await write());
    await moveExitStudents(api.writer, await write());
    const exit = await setStatus(directorA, franchise, 'exited');
    await asPerson(directorB, (tx) =>
      tx.execute(sql`SELECT core.approve_tenant_status_change(${exit}::uuid)`),
    );
    return {
      franchise,
      centre,
      admin,
      student,
      studentNumber,
      movedNumber,
      lead: theLead,
      convertedLead,
      centreLead,
    };
  }

  async function decideExport(by: FakePerson, exportId: string): Promise<void> {
    await asPerson(by, (tx) =>
      tx.execute(sql`SELECT core.decide_data_export(${exportId}::uuid, true)`),
    );
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    seeded = await seedOperator(DB, api, keyStore);
    approver = await member(HQ_TENANT_ID, 'privacy_officer', 'privacy-officer');
    directorA = await member(HQ_TENANT_ID, 'franchise_director', 'director-a', approver.personId);
    directorB = await member(HQ_TENANT_ID, 'franchise_director', 'director-b', approver.personId);
    offboarder = await member(HQ_TENANT_ID, 'hq_network_admin', 'network-admin');
    reviewer = await member(HQ_TENANT_ID, 'security_auditor', 'security-auditor');

    const structureCaller = { personId: randomUUID(), tenantIds: [HQ_TENANT_ID] };
    const structure = () => ({ caller: structureCaller, idempotency: idem('POST /v1/test') });
    const calendar = await createCalendar(api.writer, structure(), {
      code: `CAL-${randomUUID().slice(0, 8).toUpperCase()}`,
      name: 'Example calendar',
    });
    const session = await createSession(api.writer, structure(), calendar.value.id, {
      sessionType: 'term',
      code: 'T2099Y',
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
    await Promise.all([api?.close(), worker?.close()]);
  });

  it('refuses a franchise that has not exited, and anyone without the offboarding code', async () => {
    const running = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Running');
    expect(
      await problemOf(openOffboarding(api.writer, await writeOf(offboarder, running))),
    ).toMatchObject({ status: 403 });
  });

  it('offboards an exited franchise step by step; only an independent review closes it', async () => {
    const f = await exitedFranchise('alpha');
    const tenantId = f.franchise;

    // Only hq_network_admin opens it (the database refuses the reviewer).
    expect(
      await problemOf(openOffboarding(api.writer, await writeOf(reviewer, tenantId))),
    ).toMatchObject({ status: 403 });
    const opened = await openOffboarding(api.writer, await writeOf(offboarder, tenantId));
    expect(opened.body).toMatchObject({ status: 'open', openedBy: offboarder.personId });

    // Nothing new gets attached to the exited franchise: no domain, no
    // provider account (the database refuses even the table owner).
    const newDomain = await failureOf(
      asTableOwner(['franchise.tenant_domains'], (client) =>
        client.query(
          `INSERT INTO franchise.tenant_domains (tenant_id, domain, verification_token, added_by)
           VALUES ($1, 'late.example', $2, $3)`,
          [tenantId, randomBytes(32).toString('base64url'), randomUUID()],
        ),
      ),
    );
    expect(newDomain.message).toContain('core.tenant_ended');
    const newAccount = await failureOf(
      asTableOwner(['finance.provider_accounts'], (client) =>
        client.query(
          `INSERT INTO finance.provider_accounts (tenant_id, provider, account_ref, currency,
             time_zone, config_secret_ref, created_by)
           VALUES ($1, 'fake', 'acct_late', 'XTS', 'UTC', 'example/secret', $2)`,
          [tenantId, randomUUID()],
        ),
      ),
    );
    expect(newAccount.message).toContain('core.tenant_ended');

    // Submitting before the steps are done is refused.
    expect(
      await problemOf(submitOffboarding(api.writer, await writeOf(offboarder, tenantId))),
    ).toMatchObject({ status: 409, code: 'core.offboarding_incomplete' });

    // Someone without the franchise in scope (its former admin) gets 404.
    expect(
      await problemOf(readOffboarding(api.writer, await callerOf(f.admin), tenantId)),
    ).toMatchObject({ status: 404 });

    // Identities: the exit left nothing live. A retry with the same key
    // answers the stored result; a new key is refused once it is stamped.
    const identitiesWrite = await writeOf(offboarder, tenantId);
    await checkOffboardingIdentities(api.writer, identitiesWrite);
    const replay = await checkOffboardingIdentities(api.writer, identitiesWrite);
    expect(replay.outcome.replayed).toBe(true);
    expect(
      await problemOf(checkOffboardingIdentities(api.writer, await writeOf(offboarder, tenantId))),
    ).toMatchObject({ status: 409, code: 'core.offboarding_step_done' });
    // Domains stop working.
    const domains = await revokeOffboardingDomains(api.writer, await writeOf(offboarder, tenantId));
    expect(domains.body.changed).toBeGreaterThanOrEqual(1);
    // Integrations stop working: the account is disabled, so the webhook
    // lookup and the checkout no longer find it.
    const integrations = await disableOffboardingIntegrations(
      api.writer,
      await writeOf(offboarder, tenantId),
    );
    expect(integrations.body.changed).toBeGreaterThanOrEqual(1);
    const statuses = await ownerRows<{ domains: string[]; accounts: string[] }>(
      ['franchise.tenant_domains', 'finance.provider_accounts'],
      `SELECT (SELECT array_agg(d.status) FROM franchise.tenant_domains d
                  WHERE d.tenant_id = $1) AS domains,
                (SELECT array_agg(a.status) FROM finance.provider_accounts a
                  WHERE a.tenant_id = $1) AS accounts`,
      [tenantId],
    );
    expect(new Set(statuses[0]!.domains)).toEqual(new Set(['revoked']));
    expect(new Set(statuses[0]!.accounts)).toEqual(new Set(['disabled']));
    // A disabled account never changes again, and nothing else may change it.
    const owner = await failureOf(
      asTableOwner(['finance.provider_accounts'], (client) =>
        client.query(
          `UPDATE finance.provider_accounts SET status = 'active' WHERE tenant_id = $1`,
          [tenantId],
        ),
      ),
    );
    expect(owner.message).toContain('append-only');

    // Local copies: the lead's key is destroyed, so its name is unreadable;
    // the student record and its enrollment survive.
    const local = await deleteOffboardingLocalCopies(
      api.writer,
      keyStore,
      await writeOf(offboarder, tenantId),
    );
    expect(local.body.changed).toBe(2);
    await expect(
      keyStore.decrypt(READER, storedCiphertext(f.lead.dekId, f.lead.name)),
    ).rejects.toThrow(KeyStoreError);
    // The lead row records the shred and keeps no blind index (D14).
    const shred = await ownerRows<{ shredded: boolean; hmac: boolean }>(
      ['admissions.leads'],
      `SELECT l.pii_shredded_at IS NOT NULL AS shredded, l.email_hmac IS NOT NULL AS hmac
         FROM admissions.leads l WHERE l.tenant_id = $1`,
      [tenantId],
    );
    expect(shred).toEqual(
      expect.arrayContaining([
        { shredded: true, hmac: false },
        { shredded: false, hmac: true },
      ]),
    );
    // A converted lead is never claimed (the lead row is locked and checked).
    const convertedRow = await ownerRows<{ id: string }>(
      ['admissions.leads'],
      `SELECT l.id::text FROM admissions.leads l WHERE l.dek_id = $1`,
      [f.convertedLead.dekId],
    );
    const offboarderAccess = await callerOf(offboarder);
    expect(
      await deleteOffboardingLead(
        api.writer,
        {
          tenantIds: offboarderAccess.tenantIds,
          personId: offboarder.personId,
          scopeAll: false,
        },
        tenantId,
        convertedRow[0]!.id,
        (dek) => keyStore.destroyDataKey(dek),
      ),
    ).toBe(false);
    // The centre's lead is deleted too; the converted lead stays readable
    // with the applicant's admissions record.
    await expect(
      keyStore.decrypt(READER, storedCiphertext(f.centreLead.dekId, f.centreLead.name)),
    ).rejects.toThrow(KeyStoreError);
    expect(
      (
        await keyStore.decrypt(
          READER,
          storedCiphertext(f.convertedLead.dekId, f.convertedLead.name),
        )
      ).toString(),
    ).toBe('Example Lead');
    const kept = await ownerRows<{ n: number }>(
      ['sis.program_enrollments'],
      `SELECT count(*)::integer AS n FROM sis.program_enrollments e
          WHERE e.enrolled_via_tenant_id = $1`,
      [tenantId],
    );
    // Both enrollments made through it stay (one moved away, task 30).
    expect(kept[0]!.n).toBe(2);
    expect(local.body.offboarding.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: 'lead_personal_data',
          disposition: 'deleted',
          itemCount: 2,
        }),
        expect.objectContaining({
          category: 'student_academic_record',
          disposition: 'retained',
          basisCode: 'authoritative_record',
        }),
      ]),
    );

    // The export: student personal data without a lawful basis is refused.
    const exportBody = {
      purposeCode: 'franchise_exit_handover',
      recipientPersonId: f.admin.personId,
      includePersonalData: true,
    };
    expect(
      await problemOf(
        requestOffboardingExport(api.writer, await writeOf(offboarder, tenantId), exportBody),
      ),
    ).toMatchObject({ status: 422, code: 'core.export_lawful_basis_required' });
    // The recipient must be a person of the franchise.
    expect(
      await problemOf(
        requestOffboardingExport(api.writer, await writeOf(offboarder, tenantId), {
          ...exportBody,
          recipientPersonId: reviewer.personId,
          lawfulBasis: 'exit_agreement',
          lawfulBasisRef: 'EXIT-2027-001',
        }),
      ),
    ).toMatchObject({ status: 422, code: 'core.export_recipient_invalid' });
    const requested = await requestOffboardingExport(
      api.writer,
      await writeOf(offboarder, tenantId),
      { ...exportBody, lawfulBasis: 'exit_agreement', lawfulBasisRef: 'EXIT-2027-001' },
    );
    const exportId = requested.body.exportId!;
    expect(exportId).not.toBeNull();
    // The second approver sees who receives the data and under which basis.
    expect(
      await readOffboardingExportDetails(api.writer, await callerOf(approver), exportId),
    ).toMatchObject({
      recipientPersonId: f.admin.personId,
      containsPersonalData: true,
      lawfulBasis: 'exit_agreement',
      lawfulBasisRef: 'EXIT-2027-001',
      // Every person-linked record counts until the release (three leads
      // and two enrollments, one frozen after its transfer away, task 30),
      // so the caps and the bulk rule apply.
      subjectCount: 5,
    });
    expect(
      await problemOf(readOffboardingExportDetails(api.writer, await callerOf(f.admin), exportId)),
    ).toMatchObject({ status: 404 });

    // Without the second approval nothing is released, and the checklist
    // cannot be submitted while the export is open.
    expect(
      await problemOf(releaseOffboardingExport(api.writer, await writeOf(offboarder, tenantId))),
    ).toMatchObject({ status: 409, code: 'core.export_not_approved' });
    expect(
      await problemOf(submitOffboarding(api.writer, await writeOf(offboarder, tenantId))),
    ).toMatchObject({ status: 409, code: 'core.offboarding_export_open' });
    // The requester never approves their own export.
    expect((await failureOf(decideExport(offboarder, exportId))).code).toBe('42501');
    await decideExport(approver, exportId);
    const released = await releaseOffboardingExport(
      api.writer,
      await writeOf(offboarder, tenantId),
    );
    expect(released.body.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ step: 'export', disposition: 'exported' }),
      ]),
    );

    // Only the recipient gets a link; the download is single use.
    expect(
      await problemOf(
        createOffboardingExportLink(api.writer, { personId: reviewer.personId }, idem(), exportId),
      ),
    ).toMatchObject({ status: 404 });
    const link = await createOffboardingExportLink(
      api.writer,
      { personId: f.admin.personId },
      idem(),
      exportId,
    );
    const token = new URL(link.url, 'https://example.test').searchParams.get('token')!;
    const file = await downloadOffboardingExport(
      api.writer,
      { personId: f.admin.personId },
      exportId,
      token,
    );
    expect(file.csv).toContain('"program_enrollment"');
    expect(file.csv).toContain(f.studentNumber);
    // A student who transferred away (task 30): a row frozen at the
    // transfer, never the receiving franchise's status or dates.
    expect(file.csv).toContain(f.movedNumber);
    expect(file.csv).toContain('"transferred_out"');
    expect(file.csv).not.toContain('2100-06-30');
    expect(file.csv).not.toContain('Example Lead');
    expect(
      await problemOf(
        downloadOffboardingExport(api.writer, { personId: f.admin.personId }, exportId, token),
      ),
    ).toMatchObject({ status: 404 });

    // The recipient's access ends with the export (7 days after the release).
    await asOwnerRole(DB, 'fn_core_identity', (client) =>
      client.query(
        `UPDATE core.data_exports SET released_at = now() - interval '8 days' WHERE id = $1`,
        [exportId],
      ),
    );
    expect(
      await problemOf(
        createOffboardingExportLink(api.writer, { personId: f.admin.personId }, idem(), exportId),
      ),
    ).toMatchObject({ status: 404 });

    // Submit, then the review: the person who ran the steps, and the export's
    // approver, are refused; the independent reviewer closes it.
    await submitOffboarding(api.writer, await writeOf(offboarder, tenantId));
    expect(
      await problemOf(reviewOffboarding(api.writer, await writeOf(offboarder, tenantId))),
    ).toMatchObject({ status: 403 });
    expect(
      await problemOf(reviewOffboarding(api.writer, await writeOf(approver, tenantId))),
    ).toMatchObject({ status: 403 });
    const closed = await reviewOffboarding(api.writer, await writeOf(reviewer, tenantId));
    expect(closed.body).toMatchObject({ status: 'closed', reviewedBy: reviewer.personId });
    expect((await readOffboarding(api.writer, await callerOf(reviewer), tenantId)).status).toBe(
      'closed',
    );
  });

  it('deletes nothing of a franchise under a legal hold', async () => {
    const f = await exitedFranchise('beta');
    await asTableOwner(
      ['privacy.legal_holds'],
      (client) =>
        client.query(
          `INSERT INTO privacy.legal_holds (tenant_id, scope_type, scope_id, reason_code,
           case_reference, placed_by)
         VALUES ($1, 'tenant', $2, 'litigation', 'CASE-2027-01', $3)`,
          [HQ_TENANT_ID, f.franchise, randomUUID()],
        ),
      true,
    );
    await openOffboarding(api.writer, await writeOf(offboarder, f.franchise));
    const local = await deleteOffboardingLocalCopies(
      api.writer,
      keyStore,
      await writeOf(offboarder, f.franchise),
    );
    expect(local.body.changed).toBe(0);
    expect(
      (await keyStore.decrypt(READER, storedCiphertext(f.lead.dekId, f.lead.name))).toString(),
    ).toBe('Example Lead');
    expect(local.body.offboarding.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: 'lead_personal_data',
          disposition: 'retained',
          basisCode: 'legal_hold_deletion_pending',
        }),
      ]),
    );
    // The step is done while the hold is honoured; the deletion is pending.
    expect(local.body.offboarding.localCopiesDeletedAt).not.toBeNull();
    expect((await deleteOffboardedLeadsAfterHold(worker.writerPool, keyStore)).deleted).toBe(0);
    // Once the hold is released, the worker deletes the lead.
    await asTableOwner(
      ['privacy.legal_holds'],
      (client) =>
        client.query(
          `UPDATE privacy.legal_holds
              SET release_requested_by = $2, release_requested_at = now(),
                  release_reason_code = 'case_closed', released_by = $3, released_at = now()
            WHERE scope_id = $1`,
          [f.franchise, randomUUID(), randomUUID()],
        ),
      true,
    );
    expect((await deleteOffboardedLeadsAfterHold(worker.writerPool, keyStore)).deleted).toBe(2);
    await expect(
      keyStore.decrypt(READER, storedCiphertext(f.lead.dekId, f.lead.name)),
    ).rejects.toThrow(KeyStoreError);
    const shred = await ownerRows<{ shredded: boolean; hmac: boolean }>(
      ['admissions.leads'],
      `SELECT l.pii_shredded_at IS NOT NULL AS shredded, l.email_hmac IS NOT NULL AS hmac
         FROM admissions.leads l WHERE l.tenant_id = $1`,
      [f.franchise],
    );
    expect(shred).toEqual(
      expect.arrayContaining([
        { shredded: true, hmac: false },
        { shredded: false, hmac: true },
      ]),
    );

    // Per-record rows are refused without an approved lawful export.
    const offboarderCaller = await callerOf(offboarder);
    const context = {
      tenantIds: offboarderCaller.tenantIds,
      personId: offboarder.personId,
      scopeAll: false,
    };
    expect(
      (await failureOf(offboardingExportAdmissions(api.writer, context, f.franchise, true))).code,
    ).toBe('42501');
    // An export without a lawful basis holds counts only: no id, no number.
    const requested = await requestOffboardingExport(
      api.writer,
      await writeOf(offboarder, f.franchise),
      {
        purposeCode: 'franchise_exit_handover',
        recipientPersonId: f.admin.personId,
        includePersonalData: false,
      },
    );
    const exportId = requested.body.exportId!;
    await decideExport(approver, exportId);
    await releaseOffboardingExport(api.writer, await writeOf(offboarder, f.franchise));
    const link = await createOffboardingExportLink(
      api.writer,
      { personId: f.admin.personId },
      idem(),
      exportId,
    );
    const token = new URL(link.url, 'https://example.test').searchParams.get('token')!;
    const file = await downloadOffboardingExport(
      api.writer,
      { personId: f.admin.personId },
      exportId,
      token,
    );
    expect(file.csv).toContain('"program_enrollment","","active"');
    expect(file.csv).toContain('"program_enrollment","","transferred_out"');
    expect(file.csv).not.toContain(f.studentNumber);
    expect(file.csv).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/);
  });
});
