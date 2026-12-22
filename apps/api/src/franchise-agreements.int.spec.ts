import { randomBytes, randomUUID } from 'node:crypto';
import type { CreateAgreementVersionRequest, TenantStatus } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  loadCallerAccess,
  withTransactionContext,
  type DatabaseClients,
  type IdempotencyRequest,
} from './platform/index.js';
import { signedAgreementFor, territoryFixture } from './platform/db/testing/agreement-fixtures.js';
import { checkCrossTenantIsolation } from './platform/db/testing/cross-tenant-kit.js';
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
  staffContext,
  type FakePerson,
} from './platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from './platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from './platform/db/roles.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
import { checkEnrollmentGate } from './modules/compliance/index.js';
import {
  LocalFakeESignatureProvider,
  agreementRefusal,
  approveAgreementVersion,
  createAgreementVersion,
  grantTerritoryRight,
  readAgreementVersion,
  readFranchiseAgreement,
  recordSignedEvidence,
  removeTerritoryRight,
  submitCentreRequest,
  updateAgreementVersion,
  withdrawAgreementVersion,
  type AgreementCaller,
} from './modules/franchise/index.js';
import { transitionRule } from './modules/tenancy/index.js';
import { lifecycleReadyFor } from './platform/db/testing/onboarding-fixtures.js';

// Franchise agreements, franchise types and territory rights (Milestone 1
// task 20 "Done when"; FMS-02, FMS-03, FMS-06; migrations 20261222150000 to
// 20261222150300), against the migrated database through the module's
// application functions:
//
// - conflicting exclusive rights are blocked, also under parallel grants;
// - a signed version cannot change;
// - a program outside the agreement fails the gate;
// - an online-only franchise's centre request is refused;
// - two different HQ people approve; the version is signed with the second;
// - the tables keep the tenant wall; steps are audited and on the timeline.
// The fake e-signature provider's production refusal is the config test
// (platform/config/config.spec.ts) and the provider test.

const DB = 'scratch_franchise_agreements';
/** The fixture program EX-CERT (apps/api/refdata/fixtures/curriculum.json). */
const PROGRAM = '019b2a01-0000-7000-8000-000000000401';

describe('franchise agreements and territory rights (M1-20)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const signatures = new LocalFakeESignatureProvider({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let runbookA: FakePerson;
  let runbookB: FakePerson;
  let privacyOfficer: FakePerson;
  let directorA: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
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
      requestedBy: runbookA.personId,
      approvedBy: runbookB.personId,
      ...(roleCode === 'franchise_director' ? { secondApprovedBy: privacyOfficer.personId } : {}),
    });
    return person;
  }

  async function callerOf(person: FakePerson): Promise<AgreementCaller> {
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
  async function asTableOwner(
    tables: readonly string[],
    work: (client: import('pg').Client) => Promise<void>,
  ) {
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      for (const table of tables)
        await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
      await work(client);
      for (const table of tables)
        await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      await client.end();
    }
  }

  /**
   * A franchise tenant born `approved` from an approved application (the
   * application row written as its table owner, as task 19 would leave it).
   */
  async function approvedFranchise(): Promise<string> {
    tenantCounter += 1;
    const tenantId = await createNetworkTenant(
      DB,
      'franchise',
      HQ_TENANT_ID,
      `Example Franchise ${tenantCounter}`,
    );
    await asTableOwner(['franchise.applications'], (client) =>
      client
        .query(
          `INSERT INTO franchise.applications (tenant_id, applicant_person_id,
             proposed_parent_tenant_id, proposed_type, franchise_model, legal_entity_name,
             registration_number, country_code, city, dek_id, status, submitted_at, decided_by,
             decided_at, decision_reason_code, created_tenant_id)
           VALUES ($1, $2, $1, 'franchise', 'hybrid', 'Example Learning Partners Ltd', 'EX-1',
                   'XA', 'Example City', $3, 'approved', now(), $4, now(), 'example_approval', $5)`,
          [HQ_TENANT_ID, randomUUID(), randomUUID(), randomUUID(), tenantId],
        )
        .then(() => undefined),
    );
    return tenantId;
  }

  /** A franchise moved to `active` through the real lifecycle functions (task 15). */
  async function activeFranchise(): Promise<string> {
    const tenantId = await approvedFranchise();
    // Every franchise precondition of contracting and activation (task 21):
    // a franchise goes live only with a signed agreement, which a test that
    // sells replaces with its own version (signedAgreementFor()).
    await lifecycleReadyFor(DB, tenantId);
    let from: TenantStatus = 'approved';
    for (const step of ['contracted', 'onboarding', 'active'] as const) {
      const { rows } = await withTransactionContext(
        api.writer,
        staffContext(directorA.personId, (await callerOf(directorA)).tenantIds),
        (tx) =>
          tx.execute<{ id: string }>(
            sql`SELECT core.set_tenant_status(${tenantId}::uuid, ${step}, 'setup_step',
                                              'Example reason text')::text AS id`,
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
    return tenantId;
  }

  /**
   * A checked (`available`) signed-agreement PDF uploaded by `person` in the
   * tenant: the task 6 steps (awaiting upload, uploaded, checked clean)
   * written as the table owner.
   */
  async function signedPdf(tenantId: string, person: FakePerson): Promise<string> {
    const id = randomUUID();
    await asTableOwner(['core.files'], async (client) => {
      await client.query(
        `INSERT INTO core.files (tenant_id, id, purpose, module, sha256, size_bytes, content_type,
           classification, retention_category, uploaded_by, upload_expires_at)
         VALUES ($1, $2, 'franchise.agreement', 'franchise', $3, 100, 'application/pdf',
                 'confidential', 'franchise_contract', $4, now() + interval '10 minutes')`,
        [tenantId, id, randomBytes(32), person.personId],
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

  let areaCounter = 0;
  /**
   * A new test country (`Q` or `R` plus a letter) with its root area (whose
   * code is the country code), two regions and a city in the first.
   */
  async function areas() {
    areaCounter += 1;
    const countryCode = `${areaCounter <= 26 ? 'Q' : 'R'}${String.fromCharCode(64 + (((areaCounter - 1) % 26) + 1))}`;
    const root = await territoryFixture(DB, {
      countryCode,
      areaCode: countryCode,
      level: 'country',
    });
    const region = await territoryFixture(DB, {
      countryCode,
      areaCode: `R${areaCounter}`,
      level: 'region',
      parentId: root,
    });
    const otherRegion = await territoryFixture(DB, {
      countryCode,
      areaCode: `S${areaCounter}`,
      level: 'region',
      parentId: root,
    });
    const city = await territoryFixture(DB, {
      countryCode,
      areaCode: `T${areaCounter}`,
      level: 'city',
      parentId: region,
    });
    return { countryCode, root, region, otherRegion, city, cityCode: `T${areaCounter}` };
  }

  const TERMS: CreateAgreementVersionRequest = {
    franchiseType: 'hybrid',
    effectiveFrom: '2027-01-01',
    expiresOn: '2029-12-31',
    renewalNoticeDays: 180,
    programs: [{ programId: PROGRAM, capacity: 200 }],
    services: ['recruitment', 'centre_operations'],
  };

  async function draft(tenantId: string, terms: Partial<CreateAgreementVersionRequest> = {}) {
    const body = { ...TERMS, ...terms };
    const created = await createAgreementVersion(
      api.writer,
      await write(
        directorA,
        tenantId,
        'POST /v1/tenants/:tenantId/franchise-agreement/versions',
        body,
      ),
      body,
    );
    return created.version;
  }

  async function grant(
    tenantId: string,
    versionId: string,
    territoryId: string,
    exclusivity: 'exclusive' | 'non_exclusive',
    period: { validFrom?: string; validTo?: string } = {},
  ) {
    const body = { territoryId, exclusivity, onlineRecruitmentRule: 'allowed' as const, ...period };
    return grantTerritoryRight(
      api.writer,
      await write(
        directorA,
        tenantId,
        'POST /v1/tenants/:tenantId/franchise-agreement/versions/:versionId/territory-rights',
        body,
      ),
      versionId,
      body,
    );
  }

  async function evidence(tenantId: string, versionId: string, by: FakePerson = directorA) {
    const body = { fileId: await signedPdf(tenantId, by) };
    return recordSignedEvidence(
      api.writer,
      signatures,
      await write(
        by,
        tenantId,
        'POST /v1/tenants/:tenantId/franchise-agreement/versions/:versionId/signed-evidence',
        body,
      ),
      versionId,
      body,
    );
  }

  /** An approval of the version as it now stands (row version and signed document). */
  async function approve(
    tenantId: string,
    versionId: string,
    by: FakePerson,
    reviewed: { rowVersion?: number; signedFileId?: string } = {},
  ) {
    const current = await readAgreementVersion(api.writer, await callerOf(by), tenantId, versionId);
    const body = {
      rowVersion: reviewed.rowVersion ?? current.rowVersion,
      signedFileId: reviewed.signedFileId ?? current.signedEvidence?.fileId ?? randomUUID(),
      reasonCode: 'terms_checked',
    };
    return approveAgreementVersion(
      api.writer,
      await write(
        by,
        tenantId,
        'POST /v1/tenants/:tenantId/franchise-agreement/versions/:versionId/approve',
        body,
      ),
      versionId,
      body,
    );
  }

  /** A signed version through the real steps: draft, one right, evidence, two approvals. */
  async function signedThroughApi(
    tenantId: string,
    territoryId: string,
    terms: Partial<CreateAgreementVersionRequest> = {},
  ) {
    const version = await draft(tenantId, terms);
    await grant(tenantId, version.id, territoryId, 'non_exclusive');
    await evidence(tenantId, version.id);
    await approve(tenantId, version.id, directorB);
    return (await approve(tenantId, version.id, directorC)).version;
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    ({ runbookA, runbookB } = await seedOperator(DB, api, keyStore));
    privacyOfficer = await hqHolder('privacy_officer');
    directorA = await hqHolder('franchise_director');
    directorB = await hqHolder('franchise_director');
    directorC = await hqHolder('franchise_director');
  });

  afterAll(async () => {
    await api.close();
  });

  describe('versions and signing (FMS-06, Q-19)', () => {
    it('signs a version only with signed evidence and two approvals by two different people', async () => {
      const tenantId = await approvedFranchise();
      const { region } = await areas();
      const version = await draft(tenantId);
      expect(version).toMatchObject({
        versionNo: 1,
        status: 'draft',
        renewalNoticeOn: '2029-07-04',
        programs: [{ programId: PROGRAM, capacity: 200 }],
        services: ['centre_operations', 'recruitment'],
      });
      await grant(tenantId, version.id, region, 'exclusive');

      // No approval before the signed document is recorded.
      await expect(approve(tenantId, version.id, directorB)).rejects.toMatchObject({
        response: { code: 'franchise.agreement_evidence_missing' },
      });
      const withEvidence = await evidence(tenantId, version.id);
      expect(withEvidence.version.signedEvidence).toMatchObject({
        provider: 'local-fake',
        recordedBy: directorA.personId,
      });

      const first = await approve(tenantId, version.id, directorB);
      expect(first.version.status).toBe('draft');
      // The same person never counts twice.
      await expect(approve(tenantId, version.id, directorB)).rejects.toMatchObject({
        response: { code: 'franchise.agreement_already_approved' },
      });
      const second = await approve(tenantId, version.id, directorC);
      expect(second.version.status).toBe('signed');
      expect(second.version.approvals.map((a) => a.approverPersonId).sort()).toEqual(
        [directorB.personId, directorC.personId].sort(),
      );
      const agreement = await readFranchiseAgreement(
        api.writer,
        await callerOf(directorA),
        tenantId,
      );
      expect(agreement.status).toBe('signed');
      expect(agreement.versions.map((v) => v.status)).toEqual(['signed']);
    });

    it('never lets the preparer or the evidence recorder approve; two other HQ people sign (four eyes)', async () => {
      const tenantId = await approvedFranchise();
      const { region } = await areas();
      // Director A prepares the draft; director B records the signed document.
      const version = await draft(tenantId);
      await grant(tenantId, version.id, region, 'non_exclusive');
      await evidence(tenantId, version.id, directorB);
      for (const person of [directorA, directorB]) {
        await expect(approve(tenantId, version.id, person)).rejects.toMatchObject({
          status: 403,
          response: { code: 'franchise.approver_is_preparer' },
        });
      }
      // The database refuses it for any writer past the API.
      const current = await readAgreementVersion(
        api.writer,
        await callerOf(directorA),
        tenantId,
        version.id,
      );
      for (const person of [directorA, directorB]) {
        const failure = await failureOf(
          withTransactionContext(
            api.writer,
            staffContext(person.personId, (await callerOf(person)).tenantIds),
            (tx) =>
              tx.execute(
                sql`INSERT INTO franchise.agreement_approvals (tenant_id, agreement_version_id,
                      approver_person_id, signed_file_id, reason_code)
                    VALUES (${tenantId}::uuid, ${version.id}::uuid, ${person.personId}::uuid,
                            ${current.signedEvidence!.fileId}::uuid, 'terms_checked')`,
              ),
          ),
        );
        expect(failure.message).toContain('franchise.approver_is_preparer');
      }
      // Two other HQ people approve, and the version is signed.
      const directorD = await hqHolder('franchise_director');
      await approve(tenantId, version.id, directorC);
      const signed = await approve(tenantId, version.id, directorD);
      expect(signed.version.status).toBe('signed');
    });

    it('never lets anyone who changed a program, a service or a territory right approve (four eyes)', async () => {
      const tenantId = await approvedFranchise();
      const { region } = await areas();
      const [programEditor, serviceEditor, rightGranter, approverE, approverF] = [
        await hqHolder('franchise_director'),
        await hqHolder('franchise_director'),
        await hqHolder('franchise_director'),
        await hqHolder('franchise_director'),
        await hqHolder('franchise_director'),
      ];
      const PATCH = 'PATCH /v1/tenants/:tenantId/franchise-agreement/versions/:versionId';
      const version = await draft(tenantId);
      const programs = { rowVersion: version.rowVersion, programs: [{ programId: PROGRAM }] };
      const afterPrograms = await updateAgreementVersion(
        api.writer,
        await write(programEditor, tenantId, PATCH, programs),
        version.id,
        programs,
      );
      const services = {
        rowVersion: afterPrograms.version.rowVersion,
        services: ['recruitment' as const],
      };
      await updateAgreementVersion(
        api.writer,
        await write(serviceEditor, tenantId, PATCH, services),
        version.id,
        services,
      );
      const right = {
        territoryId: region,
        exclusivity: 'non_exclusive' as const,
        onlineRecruitmentRule: 'allowed' as const,
      };
      await grantTerritoryRight(
        api.writer,
        await write(
          rightGranter,
          tenantId,
          'POST /v1/tenants/:tenantId/franchise-agreement/versions/:versionId/territory-rights',
          right,
        ),
        version.id,
        right,
      );
      await evidence(tenantId, version.id);

      for (const editor of [programEditor, serviceEditor, rightGranter]) {
        await expect(approve(tenantId, version.id, editor)).rejects.toMatchObject({
          status: 403,
          response: { code: 'franchise.approver_is_preparer' },
        });
      }
      await approve(tenantId, version.id, approverE);
      const signed = await approve(tenantId, version.id, approverF);
      expect(signed.version.status).toBe('signed');
    });

    it('never signs a version that its preparer approved, whatever path wrote the approval', async () => {
      const tenantId = await approvedFranchise();
      const version = await draft(tenantId);
      await grant(tenantId, version.id, (await areas()).region, 'non_exclusive');
      const recorded = await evidence(tenantId, version.id);
      await approve(tenantId, version.id, directorB);
      // The preparer's approval, written as the table owner past the
      // approval trigger (a repair gone wrong).
      const client = await connect(MIGRATOR_ROLE, DB);
      try {
        await client.query('BEGIN');
        await client.query('ALTER TABLE franchise.agreement_approvals NO FORCE ROW LEVEL SECURITY');
        await client.query(
          'ALTER TABLE franchise.agreement_approvals DISABLE TRIGGER check_agreement_approval',
        );
        await client.query(
          `INSERT INTO franchise.agreement_approvals (tenant_id, agreement_version_id,
             approver_person_id, signed_file_id, reason_code)
           VALUES ($1, $2, $3, $4, 'terms_checked')`,
          [tenantId, version.id, directorA.personId, recorded.version.signedEvidence!.fileId],
        );
        await client.query(
          'ALTER TABLE franchise.agreement_approvals ENABLE TRIGGER check_agreement_approval',
        );
        await client.query('ALTER TABLE franchise.agreement_approvals FORCE ROW LEVEL SECURITY');
        await client.query('COMMIT');
      } finally {
        await client.end();
      }
      const failure = await failureOf(
        withTransactionContext(
          api.writer,
          staffContext(directorC.personId, (await callerOf(directorC)).tenantIds),
          (tx) =>
            tx.execute(
              sql`UPDATE franchise.agreement_versions SET status = 'signed', signed_at = now()
                   WHERE tenant_id = ${tenantId}::uuid AND id = ${version.id}::uuid`,
            ),
        ),
      );
      expect(failure.message).toContain('franchise.approver_is_preparer');
    });

    it('refuses to sign with one approval even for a writer past the API', async () => {
      const tenantId = await approvedFranchise();
      const { region } = await areas();
      const version = await draft(tenantId);
      await grant(tenantId, version.id, region, 'non_exclusive');
      await evidence(tenantId, version.id);
      await approve(tenantId, version.id, directorB);
      const failure = await failureOf(
        withTransactionContext(
          api.writer,
          staffContext(directorA.personId, (await callerOf(directorA)).tenantIds),
          (tx) =>
            tx.execute(
              sql`UPDATE franchise.agreement_versions SET status = 'signed', signed_at = now()
                   WHERE id = ${version.id}::uuid`,
            ),
        ),
      );
      expect(failure.message).toContain('franchise.agreement_approvals_missing');
    });

    it('binds an approval to the reviewed row version and signed document', async () => {
      const tenantId = await approvedFranchise();
      const { region } = await areas();
      const version = await draft(tenantId);
      await grant(tenantId, version.id, region, 'non_exclusive');
      const recorded = await evidence(tenantId, version.id);
      await expect(
        approve(tenantId, version.id, directorB, { rowVersion: recorded.version.rowVersion - 1 }),
      ).rejects.toMatchObject({ response: { code: 'franchise.version_conflict' } });
      await expect(
        approve(tenantId, version.id, directorB, { signedFileId: randomUUID() }),
      ).rejects.toMatchObject({ response: { code: 'franchise.version_conflict' } });
      const approved = await approve(tenantId, version.id, directorB);
      expect(approved.version.approvals[0]!.signedFileId).toBe(
        recorded.version.signedEvidence!.fileId,
      );

      // The database refuses an approval naming another document, and signing
      // when an approval names another document than the version's.
      const context = staffContext(directorC.personId, (await callerOf(directorC)).tenantIds);
      const wrongFile = await failureOf(
        withTransactionContext(api.writer, context, (tx) =>
          tx.execute(
            sql`INSERT INTO franchise.agreement_approvals (tenant_id, agreement_version_id,
                  approver_person_id, signed_file_id, reason_code)
                VALUES (${tenantId}::uuid, ${version.id}::uuid, ${directorC.personId}::uuid,
                        ${randomUUID()}::uuid, 'terms_checked')`,
          ),
        ),
      );
      expect(wrongFile.message).toContain('franchise.version_conflict');
    });

    it('never signs a version whose approvals name another document than its own', async () => {
      // A second approval naming another document, written as the table
      // owner past the approval trigger (a repair gone wrong).
      const other = await approvedFranchise();
      const swapped = await draft(other);
      await grant(other, swapped.id, (await areas()).region, 'non_exclusive');
      await evidence(other, swapped.id);
      await approve(other, swapped.id, directorB);
      const client = await connect(MIGRATOR_ROLE, DB);
      try {
        await client.query('BEGIN');
        await client.query('ALTER TABLE franchise.agreement_approvals NO FORCE ROW LEVEL SECURITY');
        await client.query(
          'ALTER TABLE franchise.agreement_approvals DISABLE TRIGGER check_agreement_approval',
        );
        await client.query(
          `INSERT INTO franchise.agreement_approvals (tenant_id, agreement_version_id,
             approver_person_id, signed_file_id, reason_code)
           VALUES ($1, $2, $3, $4, 'terms_checked')`,
          [other, swapped.id, directorC.personId, randomUUID()],
        );
        await client.query(
          'ALTER TABLE franchise.agreement_approvals ENABLE TRIGGER check_agreement_approval',
        );
        await client.query('ALTER TABLE franchise.agreement_approvals FORCE ROW LEVEL SECURITY');
        await client.query('COMMIT');
      } finally {
        await client.end();
      }
      const failure = await failureOf(
        withTransactionContext(
          api.writer,
          staffContext(directorA.personId, (await callerOf(directorA)).tenantIds),
          (tx) =>
            tx.execute(
              sql`UPDATE franchise.agreement_versions SET status = 'signed', signed_at = now()
                   WHERE tenant_id = ${other}::uuid AND id = ${swapped.id}::uuid`,
            ),
        ),
      );
      expect(failure.message).toContain('franchise.version_conflict');
    });

    it('refuses an approval of a draft without a program or territory right', async () => {
      const tenantId = await approvedFranchise();
      const version = await draft(tenantId);
      await evidence(tenantId, version.id);
      await expect(approve(tenantId, version.id, directorB)).rejects.toMatchObject({
        response: { code: 'franchise.agreement_incomplete' },
      });
    });

    it('never changes a signed version: terms, programs, services, rights or evidence (FMS-06)', async () => {
      const tenantId = await approvedFranchise();
      const { region } = await areas();
      const signed = await signedThroughApi(tenantId, region);
      expect(signed.status).toBe('signed');

      const body = { rowVersion: signed.rowVersion, renewalNoticeDays: 90 };
      await expect(
        updateAgreementVersion(
          api.writer,
          await write(
            directorA,
            tenantId,
            'PATCH /v1/tenants/:tenantId/franchise-agreement/versions/:versionId',
            body,
          ),
          signed.id,
          body,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.agreement_version_signed' } });
      await expect(
        removeTerritoryRight(
          api.writer,
          await write(
            directorA,
            tenantId,
            'DELETE /v1/tenants/:tenantId/franchise-agreement/versions/:versionId/territory-rights/:rightId',
          ),
          signed.id,
          signed.territoryRights[0]!.id,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.agreement_version_signed' } });

      // The database refuses every writer but the table owner.
      const context = staffContext(directorA.personId, (await callerOf(directorA)).tenantIds);
      for (const statement of [
        sql`UPDATE franchise.agreement_versions SET expires_on = '2030-12-31' WHERE id = ${signed.id}::uuid`,
        sql`UPDATE franchise.agreement_versions SET status = 'draft', signed_at = NULL WHERE id = ${signed.id}::uuid`,
        sql`INSERT INTO franchise.agreement_programs (tenant_id, agreement_version_id, program_id)
            VALUES (${tenantId}::uuid, ${signed.id}::uuid, ${randomUUID()}::uuid)`,
        sql`DELETE FROM franchise.agreement_services WHERE agreement_version_id = ${signed.id}::uuid`,
        sql`UPDATE franchise.agreement_versions SET signed_file_id = ${randomUUID()}::uuid WHERE id = ${signed.id}::uuid`,
      ]) {
        const failure = await failureOf(
          withTransactionContext(api.writer, context, (tx) => tx.execute(statement)),
        );
        expect(failure.message).toMatch(
          /franchise\.agreement_version_(signed|locked)|franchise\.agreement_transition_invalid/,
        );
      }
      // Approvals are append-only.
      const removal = await failureOf(
        withTransactionContext(api.writer, context, (tx) =>
          tx.execute(
            sql`DELETE FROM franchise.agreement_approvals WHERE agreement_version_id = ${signed.id}::uuid`,
          ),
        ),
      );
      expect(removal.code).toBe('42501');
    });

    it('keeps one draft at a time; a change after the first approval is refused', async () => {
      const tenantId = await approvedFranchise();
      const { region } = await areas();
      const version = await draft(tenantId);
      await expect(draft(tenantId)).rejects.toMatchObject({
        response: { code: 'franchise.agreement_draft_exists' },
      });
      await grant(tenantId, version.id, region, 'non_exclusive');
      await evidence(tenantId, version.id);
      const approved = await approve(tenantId, version.id, directorB);
      const body = { rowVersion: approved.version.rowVersion, renewalNoticeDays: 90 };
      await expect(
        updateAgreementVersion(
          api.writer,
          await write(
            directorB,
            tenantId,
            'PATCH /v1/tenants/:tenantId/franchise-agreement/versions/:versionId',
            body,
          ),
          version.id,
          body,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.agreement_version_locked' } });
    });

    it('replays a retried evidence request, even after the first approval (retries are safe)', async () => {
      const tenantId = await approvedFranchise();
      const { region } = await areas();
      const version = await draft(tenantId);
      await grant(tenantId, version.id, region, 'non_exclusive');
      const body = { fileId: await signedPdf(tenantId, directorA) };
      const retried = await write(
        directorA,
        tenantId,
        'POST /v1/tenants/:tenantId/franchise-agreement/versions/:versionId/signed-evidence',
        body,
      );
      const first = await recordSignedEvidence(api.writer, signatures, retried, version.id, body);
      await approve(tenantId, version.id, directorC);
      const again = await recordSignedEvidence(api.writer, signatures, retried, version.id, body);
      expect(again.outcome.replayed).toBe(true);
      expect(again.version.signedEvidence).toEqual(first.version.signedEvidence);
    });

    it('takes as evidence only a checked agreement upload of the caller in this tenant', async () => {
      const tenantId = await approvedFranchise();
      const version = await draft(tenantId);
      const othersFile = await signedPdf(tenantId, directorB);
      const body = { fileId: othersFile };
      await expect(
        recordSignedEvidence(
          api.writer,
          signatures,
          await write(
            directorA,
            tenantId,
            'POST /v1/tenants/:tenantId/franchise-agreement/versions/:versionId/signed-evidence',
            body,
          ),
          version.id,
          body,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.evidence_not_checked' } });
    });

    it('creates no agreement for a tenant without an approved application, and none for HQ', async () => {
      const bare = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Bare');
      await expect(draft(bare)).rejects.toMatchObject({
        response: { code: 'franchise.agreement_application_invalid' },
      });
      await expect(draft(HQ_TENANT_ID)).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('franchise types and centres (FMS-02)', () => {
    it('refuses a centre service for an online-only franchise', async () => {
      const tenantId = await approvedFranchise();
      await expect(draft(tenantId, { franchiseType: 'online' })).rejects.toMatchObject({
        response: { code: 'franchise.service_not_permitted' },
      });
    });

    it("refuses an online-only franchise's centre request and accepts a hybrid one's", async () => {
      const online = await approvedFranchise();
      const hybrid = await approvedFranchise();
      const { region, otherRegion } = await areas();
      // Terms around today: the database decides with its own clock.
      const current = { effectiveFrom: '2020-01-01', expiresOn: '2099-12-31' };
      await signedThroughApi(online, region, {
        ...current,
        franchiseType: 'online',
        services: ['recruitment'],
      });
      await signedThroughApi(hybrid, otherRegion, current);
      const staff = (tenantId: string) => ({ personId: randomUUID(), tenantIds: [tenantId] });
      const request = { proposedName: 'Example Centre', countryCode: 'XA' };

      await expect(
        submitCentreRequest(api.writer, staff(online), online, request),
      ).rejects.toMatchObject({
        response: { code: 'franchise.centre_not_permitted' },
      });
      await expect(
        submitCentreRequest(api.writer, staff(hybrid), hybrid, request),
      ).resolves.toMatch(/^[0-9a-f-]{36}$/);
      // No agreement at all: refused too.
      const none = await approvedFranchise();
      await expect(
        submitCentreRequest(api.writer, staff(none), none, request),
      ).rejects.toMatchObject({
        response: { code: 'franchise.centre_not_permitted' },
      });
    });
  });

  describe('territory rights (FMS-03)', () => {
    it('blocks conflicting exclusive rights on the area, an ancestor or a descendant', async () => {
      const first = await approvedFranchise();
      const second = await approvedFranchise();
      const { root, region, otherRegion, city } = await areas();
      const firstVersion = await draft(first);
      await grant(first, firstVersion.id, region, 'exclusive');
      const secondVersion = await draft(second);

      for (const [territoryId, exclusivity] of [
        [region, 'exclusive'],
        [region, 'non_exclusive'],
        [city, 'non_exclusive'],
        [root, 'exclusive'],
        [root, 'non_exclusive'],
      ] as const) {
        await expect(
          grant(second, secondVersion.id, territoryId, exclusivity),
        ).rejects.toMatchObject({
          response: { code: 'franchise.territory_conflict' },
        });
      }
      // A sibling area, or the same area after the right ends, is free.
      await expect(
        grant(second, secondVersion.id, otherRegion, 'exclusive'),
      ).resolves.toBeDefined();
      const laterTenant = await approvedFranchise();
      const later = await draft(laterTenant, {
        effectiveFrom: '2030-01-01',
        expiresOn: '2032-12-31',
      });
      await expect(grant(laterTenant, later.id, region, 'exclusive')).resolves.toBeDefined();
    });

    it('lets two franchises hold non-exclusive rights on one area', async () => {
      const first = await approvedFranchise();
      const second = await approvedFranchise();
      const { region } = await areas();
      await grant(first, (await draft(first)).id, region, 'non_exclusive');
      await expect(
        grant(second, (await draft(second)).id, region, 'non_exclusive'),
      ).resolves.toBeDefined();
    });

    it('lets only one of two parallel exclusive grants on one area pass (advisory lock key 15)', async () => {
      const first = await approvedFranchise();
      const second = await approvedFranchise();
      const { region, city } = await areas();
      const firstVersion = await draft(first);
      const secondVersion = await draft(second);
      const results = await Promise.allSettled([
        grant(first, firstVersion.id, region, 'exclusive'),
        grant(second, secondVersion.id, city, 'exclusive'),
      ]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const refused = results.find(
        (result) => result.status === 'rejected',
      ) as PromiseRejectedResult;
      expect(refused.reason).toMatchObject({ response: { code: 'franchise.territory_conflict' } });
    });

    it('refuses a grant outside read committed, where the lock could not see a conflict', async () => {
      const tenantId = await approvedFranchise();
      const { region } = await areas();
      const version = await draft(tenantId);
      // Any writer, the table owner included: the trigger runs for all.
      const client = await connect(MIGRATOR_ROLE, DB);
      let message = '';
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        await client.query(
          `INSERT INTO franchise.territory_rights (tenant_id, agreement_version_id, territory_id,
             exclusivity, valid_from, valid_to, created_by)
           VALUES ($1, $2, $3, 'exclusive', '2027-01-01T00:00:00Z', '2028-01-01T00:00:00Z', $4)`,
          [tenantId, version.id, region, randomUUID()],
        );
      } catch (error) {
        message = (error as Error).message;
      } finally {
        await client.query('ROLLBACK');
        await client.end();
      }
      expect(message).toContain('franchise.territory_check_isolation');
    });

    it('keeps a right inside the agreement term', async () => {
      const tenantId = await approvedFranchise();
      const { region } = await areas();
      const version = await draft(tenantId);
      await expect(
        grant(tenantId, version.id, region, 'non_exclusive', {
          validFrom: '2026-01-01T00:00:00Z',
          validTo: '2027-06-01T00:00:00Z',
        }),
      ).rejects.toMatchObject({ response: { code: 'franchise.territory_right_outside_term' } });
    });
    it('refuses a term change that leaves a right outside the term', async () => {
      const tenantId = await approvedFranchise();
      const { region } = await areas();
      const version = await draft(tenantId);
      const granted = await grant(tenantId, version.id, region, 'non_exclusive');
      const body = { rowVersion: granted.version.rowVersion, effectiveFrom: '2028-01-01' };
      await expect(
        updateAgreementVersion(
          api.writer,
          await write(
            directorA,
            tenantId,
            'PATCH /v1/tenants/:tenantId/franchise-agreement/versions/:versionId',
            body,
          ),
          version.id,
          body,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.territory_right_outside_term' } });
    });

    it('frees the area of a withdrawn draft, even one with an approval', async () => {
      const first = await approvedFranchise();
      const second = await approvedFranchise();
      const { region } = await areas();
      const firstDraft = await draft(first);
      await grant(first, firstDraft.id, region, 'exclusive');
      await evidence(first, firstDraft.id);
      await approve(first, firstDraft.id, directorB);
      const secondDraft = await draft(second);
      await expect(grant(second, secondDraft.id, region, 'exclusive')).rejects.toMatchObject({
        response: { code: 'franchise.territory_conflict' },
      });

      const body = { reasonCode: 'terms_renegotiated' };
      const withdrawn = await withdrawAgreementVersion(
        api.writer,
        await write(
          directorB,
          first,
          'POST /v1/tenants/:tenantId/franchise-agreement/versions/:versionId/withdraw',
          body,
        ),
        firstDraft.id,
        body,
      );
      expect(withdrawn.version.status).toBe('withdrawn');
      await expect(grant(second, secondDraft.id, region, 'exclusive')).resolves.toBeDefined();
      // The agreement takes a new draft; the withdrawn one never changes.
      await expect(draft(first)).resolves.toMatchObject({ versionNo: 2, status: 'draft' });
      await expect(approve(first, firstDraft.id, directorC)).rejects.toMatchObject({
        response: { code: 'franchise.agreement_version_signed' },
      });
    });

    it('frees the area of a signed version from the start of the later signed version that replaces it', async () => {
      const first = await approvedFranchise();
      const second = await approvedFranchise();
      const { region, otherRegion } = await areas();
      const term = { effectiveFrom: '2027-01-01', expiresOn: '2035-12-31' };
      const v1 = await draft(first, term);
      await grant(first, v1.id, region, 'exclusive');
      await evidence(first, v1.id);
      await approve(first, v1.id, directorB);
      await approve(first, v1.id, directorC);
      // Version 2 starts in 2030 without the region.
      const v2 = await draft(first, { effectiveFrom: '2030-01-01', expiresOn: '2035-12-31' });
      await grant(first, v2.id, otherRegion, 'non_exclusive');
      await evidence(first, v2.id);
      await approve(first, v2.id, directorB);
      await approve(first, v2.id, directorC);

      const later = await draft(second, { effectiveFrom: '2029-01-01', expiresOn: '2035-12-31' });
      await expect(
        grant(second, later.id, region, 'exclusive', {
          validFrom: '2029-06-01T00:00:00Z',
          validTo: '2031-01-01T00:00:00Z',
        }),
      ).rejects.toMatchObject({ response: { code: 'franchise.territory_conflict' } });
      await expect(
        grant(second, later.id, region, 'exclusive', {
          validFrom: '2030-01-01T00:00:00Z',
          validTo: '2031-01-01T00:00:00Z',
        }),
      ).resolves.toBeDefined();
    });

    it('locks programs, services and rights once the signed evidence is recorded (FMS-06)', async () => {
      const tenantId = await approvedFranchise();
      const { region, otherRegion } = await areas();
      const version = await draft(tenantId);
      await grant(tenantId, version.id, region, 'non_exclusive');
      const recorded = await evidence(tenantId, version.id);
      await expect(grant(tenantId, version.id, otherRegion, 'non_exclusive')).rejects.toMatchObject(
        { response: { code: 'franchise.agreement_version_locked' } },
      );
      const body = { rowVersion: recorded.version.rowVersion, services: ['recruitment' as const] };
      await expect(
        updateAgreementVersion(
          api.writer,
          await write(
            directorA,
            tenantId,
            'PATCH /v1/tenants/:tenantId/franchise-agreement/versions/:versionId',
            body,
          ),
          version.id,
          body,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.agreement_version_locked' } });
    });
  });

  describe('the enrollment gate (task 16 with the agreement step)', () => {
    async function gate(
      tenantId: string,
      request: Partial<Parameters<typeof checkEnrollmentGate>[2]> = {},
    ) {
      return checkEnrollmentGate(
        api.writer,
        {
          context: { tenantIds: [tenantId], personId: null, scopeAll: false },
          actor: { type: 'service', id: randomUUID() },
        },
        {
          activity: 'recruit',
          tenantId,
          programVersionId: FIXTURE_PROGRAM_VERSION,
          deliveryCountryCode: 'XA',
          deliveryMode: 'online',
          location: { type: 'online', ref: '*' },
          ...request,
        },
      );
    }

    it('answers agreement_missing for a franchise without a signed agreement', async () => {
      // No franchise goes live without one since task 21 (FMS-06), so the
      // agreement step is asked directly for a franchise not yet contracted.
      const tenantId = await approvedFranchise();
      const refusal = await withTransactionContext(
        api.writer,
        staffContext(directorA.personId, (await callerOf(directorA)).tenantIds),
        (tx) =>
          agreementRefusal(tx, {
            franchiseId: tenantId,
            programId: PROGRAM,
            deliveryCountryCode: 'XA',
            deliveryMode: 'online',
            location: { type: 'online', ref: '*' },
          }),
      );
      expect(refusal).toBe('franchise.agreement_missing');
    });

    it('refuses a program outside the agreement', async () => {
      const tenantId = await activeFranchise();
      await signedAgreementFor(DB, tenantId, { programVersionIds: [] });
      expect(await gate(tenantId)).toEqual({
        allowed: false,
        reasonCode: 'franchise.program_not_in_agreement',
      });
    });

    it('refuses an expired agreement (SRS §29: an expired agreement blocks new enrollment)', async () => {
      const tenantId = await activeFranchise();
      await signedAgreementFor(DB, tenantId, {
        programVersionIds: [FIXTURE_PROGRAM_VERSION],
        effectiveFrom: '2020-01-01',
        expiresOn: '2021-12-31',
      });
      expect(await gate(tenantId)).toEqual({
        allowed: false,
        reasonCode: 'franchise.agreement_expired',
      });
    });

    it('refuses centre delivery by an online-only franchise (FMS-02)', async () => {
      const tenantId = await activeFranchise();
      await signedAgreementFor(DB, tenantId, {
        programVersionIds: [FIXTURE_PROGRAM_VERSION],
        franchiseType: 'online',
      });
      expect(
        await gate(tenantId, {
          deliveryMode: 'support_centre',
          location: { type: 'country', ref: '*' },
        }),
      ).toEqual({ allowed: false, reasonCode: 'franchise.delivery_mode_not_permitted' });
    });

    it('refuses delivery in a country where the franchise holds no right (FMS-03)', async () => {
      const tenantId = await activeFranchise();
      await signedAgreementFor(DB, tenantId, { programVersionIds: [FIXTURE_PROGRAM_VERSION] });
      expect(
        await gate(tenantId, { deliveryMode: 'hybrid', location: { type: 'country', ref: '*' } }),
      ).toEqual({ allowed: false, reasonCode: 'franchise.territory_not_granted' });
    });

    it('refuses online recruitment where the right on the country does not allow it (FMS-03)', async () => {
      const tenantId = await activeFranchise();
      const { countryCode, root } = await areas();
      await signedAgreementFor(DB, tenantId, {
        programVersionIds: [FIXTURE_PROGRAM_VERSION],
        territoryIds: [root],
        onlineRecruitmentRule: 'not_allowed',
      });
      expect(await gate(tenantId, { deliveryCountryCode: countryCode })).toEqual({
        allowed: false,
        reasonCode: 'franchise.online_recruitment_not_permitted',
      });
    });

    it('does not let a right on part of a country sell country-wide, at a centre or online (FMS-03)', async () => {
      const tenantId = await activeFranchise();
      const { countryCode, region } = await areas();
      await signedAgreementFor(DB, tenantId, {
        programVersionIds: [FIXTURE_PROGRAM_VERSION],
        territoryIds: [region],
      });
      for (const request of [
        { deliveryMode: 'hybrid' as const, location: { type: 'country' as const, ref: '*' } },
        { deliveryMode: 'online' as const, location: { type: 'online' as const, ref: '*' } },
      ]) {
        expect(await gate(tenantId, { deliveryCountryCode: countryCode, ...request })).toEqual({
          allowed: false,
          reasonCode: 'franchise.territory_not_granted',
        });
      }
    });

    it('never falls back to an older version when the current one has expired (FMS-06)', async () => {
      const tenantId = await activeFranchise();
      const { countryCode, root } = await areas();
      const v1 = await draft(tenantId, { effectiveFrom: '2020-01-01', expiresOn: '2099-12-31' });
      await grant(tenantId, v1.id, root, 'non_exclusive');
      await evidence(tenantId, v1.id);
      await approve(tenantId, v1.id, directorB);
      await approve(tenantId, v1.id, directorC);
      expect(await gate(tenantId, { deliveryCountryCode: countryCode })).not.toMatchObject({
        reasonCode: expect.stringMatching(/^franchise\./),
      });
      // Version 2 started in 2021 and expired in 2022: it is the current
      // version, so the agreement is expired, not version 1 again.
      const v2 = await draft(tenantId, { effectiveFrom: '2021-01-01', expiresOn: '2022-12-31' });
      await grant(tenantId, v2.id, root, 'non_exclusive');
      await evidence(tenantId, v2.id);
      await approve(tenantId, v2.id, directorB);
      await approve(tenantId, v2.id, directorC);
      expect(await gate(tenantId, { deliveryCountryCode: countryCode })).toEqual({
        allowed: false,
        reasonCode: 'franchise.agreement_expired',
      });
      await expect(
        submitCentreRequest(
          api.writer,
          { personId: randomUUID(), tenantIds: [tenantId] },
          tenantId,
          {
            proposedName: 'Example Centre',
            countryCode,
          },
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.centre_not_permitted' } });
    });

    it('refuses a named territory the franchise holds no right on, and passes one it holds (FMS-03)', async () => {
      const tenantId = await activeFranchise();
      const { countryCode, region, cityCode, otherRegion } = await areas();
      void otherRegion;
      await signedAgreementFor(DB, tenantId, {
        programVersionIds: [FIXTURE_PROGRAM_VERSION],
        territoryIds: [region],
      });
      const atPlace = (ref: string) =>
        gate(tenantId, {
          deliveryCountryCode: countryCode,
          deliveryMode: 'hybrid',
          location: { type: 'territory', ref },
        });
      // The sibling region is not covered.
      expect(await atPlace(`S${cityCode.slice(1)}`)).toEqual({
        allowed: false,
        reasonCode: 'franchise.territory_not_granted',
      });
      // A city under the granted region passes the agreement step; the
      // compliance step then decides (no authorization for this fixture).
      const decision = await atPlace(cityCode);
      expect(decision.allowed).toBe(false);
      expect((decision as { reasonCode: string }).reasonCode).toMatch(/^compliance\./);
    });
  });

  describe('walls and evidence', () => {
    it('keeps the tenant wall on every agreement table', async () => {
      const own = await approvedFranchise();
      const other = await approvedFranchise();
      const { region, otherRegion } = await areas();
      const current = { effectiveFrom: '2020-01-01', expiresOn: '2099-12-31' };
      await signedThroughApi(own, region, current);
      await signedThroughApi(other, otherRegion, current);
      for (const tenantId of [own, other]) {
        await submitCentreRequest(
          api.writer,
          { personId: randomUUID(), tenantIds: [tenantId] },
          tenantId,
          { proposedName: 'Example Centre', countryCode: 'XA' },
        );
      }
      const probes = {
        'franchise.agreements': { updateColumn: 'status' },
        'franchise.agreement_versions': { updateColumn: 'status' },
        'franchise.agreement_programs': { updateColumn: 'capacity' },
        'franchise.agreement_services': { updateColumn: 'service_code' },
        'franchise.agreement_approvals': { updateColumn: 'reason_code' },
        'franchise.territory_rights': { updateColumn: 'exclusivity' },
        'franchise.centre_requests': { updateColumn: 'proposed_name' },
        'franchise.agreement_contributors': { updateColumn: 'person_id' },
      } as const;
      for (const [table, probe] of Object.entries(probes)) {
        const violations = await checkCrossTenantIsolation({
          database: DB,
          table,
          tenantColumn: 'tenant_id',
          own,
          other,
          updateColumn: probe.updateColumn,
          readers: ['app_api'],
        });
        expect({ table, violations }).toEqual({ table, violations: [] });
      }
    });

    it('refuses agreement writes by franchise staff, whose scope never holds HQ', async () => {
      const tenantId = await approvedFranchise();
      const version = await draft(tenantId);
      const failure = await failureOf(
        withTransactionContext(api.writer, staffContext(randomUUID(), [tenantId]), (tx) =>
          tx.execute(
            sql`INSERT INTO franchise.agreement_services (tenant_id, agreement_version_id, service_code)
                VALUES (${tenantId}::uuid, ${version.id}::uuid, 'learner_support')`,
          ),
        ),
      );
      expect(failure.code).toBe('42501');
    });

    it('answers 404 to a caller without the franchise in scope', async () => {
      const tenantId = await approvedFranchise();
      const version = await draft(tenantId);
      await expect(
        readAgreementVersion(
          api.writer,
          { personId: randomUUID(), tenantIds: [HQ_TENANT_ID] },
          tenantId,
          version.id,
        ),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('audits each step with ids only and keeps the timeline', async () => {
      const tenantId = await approvedFranchise();
      const { region } = await areas();
      const signed = await signedThroughApi(tenantId, region);
      const reader = createTestClients('app_audit_reader', DB);
      try {
        const events = await withTransactionContext(
          reader.writer,
          { tenantIds: [tenantId], personId: null, scopeAll: false },
          (tx) =>
            tx.execute<{ action: string; details: Buffer | null }>(
              sql`SELECT action, details FROM audit.events
                   WHERE target_type = 'franchise.agreement_version' AND target_id = ${signed.id}::uuid
                   ORDER BY id`,
            ),
        );
        expect(events.rows.map((row) => row.action)).toEqual([
          'franchise.agreement_version.created',
          'franchise.territory_right.granted',
          'franchise.agreement_version.evidence_recorded',
          'franchise.agreement_version.approved',
          'franchise.agreement_version.approved',
          'franchise.agreement_version.signed',
        ]);
        expect(events.rows.every((row) => row.details === null)).toBe(true);
      } finally {
        await reader.close();
      }
      const history = await withTransactionContext(
        api.writer,
        staffContext(directorA.personId, [tenantId]),
        (tx) =>
          tx.execute<{ entity_type: string; from_status: string | null; to_status: string }>(
            sql`SELECT entity_type, from_status, to_status FROM franchise.status_history
                 WHERE tenant_id = ${tenantId}::uuid ORDER BY id`,
          ),
      );
      expect(history.rows).toHaveLength(4);
      expect(history.rows).toEqual(
        expect.arrayContaining([
          { entity_type: 'franchise.agreement', from_status: null, to_status: 'draft' },
          { entity_type: 'franchise.agreement_version', from_status: null, to_status: 'draft' },
          { entity_type: 'franchise.agreement_version', from_status: 'draft', to_status: 'signed' },
          { entity_type: 'franchise.agreement', from_status: 'draft', to_status: 'signed' },
        ]),
      );
    });
  });
});
