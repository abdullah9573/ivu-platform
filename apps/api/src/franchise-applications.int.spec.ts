import { createHash, randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { ApplicationDocumentKind } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  loadCallerAccess,
  withTransactionContext,
  type DatabaseClients,
  type IdempotencyRequest,
} from './platform/index.js';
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
  selfContext,
  staffContext,
  type FakePerson,
} from './platform/db/testing/identity-fixtures.js';
import { createTestClients } from './platform/db/testing/test-database.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
import {
  SELF_UPLOADS_PER_DAY,
  completeSelfUpload,
  createSelfUpload,
  type ObjectStorage,
} from './modules/files/index.js';
import {
  APPLICATIONS_PER_30_DAYS,
  DUE_DILIGENCE_CHECK_TYPES,
  REQUIRED_DOCUMENT_KINDS,
  approveApplication,
  attachDocument,
  createApplication,
  listQueue,
  readOwnApplication,
  readReview,
  recordDueDiligenceCheck,
  rejectApplication,
  startDueDiligence,
  submitApplication,
  updateOwnDraft,
  withdrawApplication,
  type ReviewCaller,
} from './modules/franchise/index.js';
import { createFranchiseTenant } from './modules/tenancy/index.js';

// Franchise applications and due diligence (Milestone 1 task 19 "Done when";
// FMS-05, FMS-08; migrations 20261222110100 to 20261222110400), against the
// migrated database through the module's application functions:
//
// - an incomplete or failed check blocks approval (FMS-05);
// - no franchise tenant exists without an approved application;
// - one application cannot create two tenants;
// - an applicant sees only their own application (404 otherwise);
// - approver != reviewer; invalid status steps are refused;
// - documents must be the applicant's own uploads that passed task 6's checks;
// - the self-upload cap holds under parallel requests;
// - the tables keep the tenant wall; audit events carry no details.

const DB = 'scratch_franchise_applications';
const PDF = new TextEncoder().encode('%PDF-1.7 example application document');

describe('franchise applications and due diligence (M1-19)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  // Only presigning is used here; no bytes travel (the worker's verdict is written directly).
  const storage = {
    presignUpload: (input: { readonly key: string; readonly expiresInSeconds: number }) =>
      Promise.resolve({
        url: 'https://files.example.com/upload',
        fields: { key: input.key },
        expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000),
      }),
  } as unknown as ObjectStorage;
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let runbookA: FakePerson;
  let runbookB: FakePerson;
  let privacyOfficer: FakePerson;
  let director: FakePerson;
  let reviewer: FakePerson;
  let secondReviewer: FakePerson;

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

  async function hqCaller(person: FakePerson): Promise<ReviewCaller> {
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

  /** One of the applicant's uploads, checked by the worker as clean (`available`) unless told otherwise. */
  async function uploadedFile(person: FakePerson, available = true): Promise<string> {
    const body = {
      purpose: 'franchise.application' as const,
      contentType: 'application/pdf' as const,
      sizeBytes: PDF.length,
      sha256: createHash('sha256').update(PDF).digest('hex'),
    };
    const created = await createSelfUpload(api.writer, storage, {
      caller: { personId: person.personId },
      idempotency: idem('POST /v1/me/files', body),
      body,
    });
    const fileId = created.upload.file.id;
    await completeSelfUpload(api.writer, {
      caller: { personId: person.personId },
      fileId,
      idempotency: idem('POST /v1/me/files/:fileId/complete'),
    });
    if (available) {
      // The worker's verdict, as files.verify-upload writes it (task 6).
      await withTransactionContext(
        worker.writer,
        { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
        (tx) =>
          tx.execute(
            sql`UPDATE core.files SET status = 'available', scan_status = 'clean',
                       s3_version_id = 'example-version-1', scanned_at = now()
                 WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${fileId}::uuid`,
          ),
      );
    }
    return fileId;
  }

  async function newApplicant(): Promise<FakePerson> {
    return registerFakePerson(api, keyStore, fakeEmail('applicant'));
  }

  /** A draft with company details and one owner (no documents yet). */
  async function draftOf(applicant: FakePerson): Promise<string> {
    const body = {
      legalEntityName: 'Example Learning Partners Ltd',
      registrationNumber: 'EX-0001',
      countryCode: 'XA',
      city: 'Example City',
      franchiseModel: 'hybrid' as const,
    };
    const created = await createApplication(
      api.writer,
      keyStore,
      { caller: applicant, idempotency: idem('POST /v1/franchise-applications', body) },
      body,
    );
    const owners = {
      owners: [{ fullName: 'Alex Example', ownershipBasisPoints: 10000, isApplicant: true }],
    };
    await updateOwnDraft(
      api.writer,
      keyStore,
      {
        caller: applicant,
        idempotency: idem('PATCH /v1/me/franchise-applications/:applicationId', owners),
      },
      created.application.id,
      owners,
    );
    return created.application.id;
  }

  async function attach(
    applicant: FakePerson,
    applicationId: string,
    kind: ApplicationDocumentKind,
    fileId: string,
  ): Promise<void> {
    const body = { kind, fileId };
    await attachDocument(
      api.writer,
      keyStore,
      {
        caller: applicant,
        idempotency: idem('POST /v1/me/franchise-applications/:applicationId/documents', body),
      },
      applicationId,
      body,
    );
  }

  async function submit(applicant: FakePerson, applicationId: string) {
    return submitApplication(
      api.writer,
      keyStore,
      {
        caller: applicant,
        idempotency: idem('POST /v1/me/franchise-applications/:applicationId/submit'),
      },
      applicationId,
    );
  }

  /** A submitted application of a new applicant: complete, every file checked. */
  async function submitted(): Promise<{ applicant: FakePerson; id: string }> {
    const applicant = await newApplicant();
    const id = await draftOf(applicant);
    for (const kind of REQUIRED_DOCUMENT_KINDS) {
      await attach(applicant, id, kind, await uploadedFile(applicant));
    }
    await submit(applicant, id);
    return { applicant, id };
  }

  async function openDueDiligence(id: string, by: FakePerson = reviewer): Promise<void> {
    await startDueDiligence(
      api.writer,
      keyStore,
      {
        caller: await hqCaller(by),
        idempotency: idem('POST /v1/franchise-applications/:applicationId/due-diligence'),
      },
      id,
    );
  }

  async function record(
    id: string,
    checkType: (typeof DUE_DILIGENCE_CHECK_TYPES)[number],
    outcome: 'passed' | 'failed',
    by: FakePerson = reviewer,
  ) {
    const body = { outcome, reasonCode: 'example_check_outcome' };
    return recordDueDiligenceCheck(
      api.writer,
      keyStore,
      {
        caller: await hqCaller(by),
        idempotency: idem('POST /v1/franchise-applications/:applicationId/checks/:checkType', body),
      },
      id,
      checkType,
      body,
    );
  }

  /** Every check passed: legal by the second reviewer, the rest by the first (two reviewers). */
  async function passAll(id: string): Promise<void> {
    for (const type of DUE_DILIGENCE_CHECK_TYPES) {
      await record(id, type, 'passed', type === 'legal' ? secondReviewer : reviewer);
    }
  }

  const APPROVAL = { reasonCode: 'due_diligence_complete', timezone: 'UTC' };

  async function approve(id: string, by: FakePerson = director, idempotency?: IdempotencyRequest) {
    return approveApplication(
      api.writer,
      keyStore,
      {
        caller: await hqCaller(by),
        idempotency:
          idempotency ?? idem('POST /v1/franchise-applications/:applicationId/approve', APPROVAL),
      },
      id,
      APPROVAL,
    );
  }

  async function tenantsFrom(applicationId: string): Promise<Record<string, unknown>[]> {
    const result = await withTransactionContext(
      api.writer,
      staffContext(director.personId, (await hqCaller(director)).tenantIds),
      (tx) =>
        tx.execute<Record<string, unknown>>(
          sql`SELECT t.id::text AS id, t.type, t.status, t.name, p.parent_id::text AS parent_id
                FROM core.tenants t
                JOIN core.tenant_parents p ON p.tenant_id = t.id AND p.valid_to IS NULL
               WHERE t.source_type = 'franchise_application'
                 AND t.source_id = ${applicationId}::uuid`,
        ),
    );
    return result.rows;
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    const seeded = await seedOperator(DB, api, keyStore);
    ({ runbookA, runbookB } = seeded);
    privacyOfficer = await hqHolder('privacy_officer');
    director = await hqHolder('franchise_director');
    reviewer = await hqHolder('due_diligence_reviewer');
    secondReviewer = await hqHolder('due_diligence_reviewer');
  });

  afterAll(async () => {
    await Promise.all([api.close(), worker.close()]);
  });

  describe('the applicant', () => {
    it('sees only their own application; anyone else gets 404, and HQ never sees a draft', async () => {
      const owner = await newApplicant();
      const other = await newApplicant();
      const id = await draftOf(owner);

      const own = await readOwnApplication(api.writer, keyStore, owner, id);
      expect(own.status).toBe('draft');
      expect(own.owners).toEqual([
        expect.objectContaining({ fullName: 'Alex Example', ownershipBasisPoints: 10000 }),
      ]);
      await expect(readOwnApplication(api.writer, keyStore, other, id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(
        readReview(api.writer, keyStore, await hqCaller(director), id),
      ).rejects.toBeInstanceOf(NotFoundException);
      const queue = await listQueue(api.writer, await hqCaller(director), { limit: 100 });
      expect(queue.map((item) => item.id)).not.toContain(id);
    });

    it('keeps owner names only as key-store envelopes in the database (D14)', async () => {
      const applicant = await newApplicant();
      const id = await draftOf(applicant);
      const rows = await withTransactionContext(api.writer, selfContext(applicant.personId), (tx) =>
        tx.execute<{ full_name_enc: Buffer }>(
          sql`SELECT full_name_enc FROM franchise.application_owners
               WHERE application_id = ${id}::uuid`,
        ),
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]!.full_name_enc.subarray(0, 4).toString('hex')).toBe('49564501');
      expect(rows.rows[0]!.full_name_enc.toString('utf8')).not.toContain('Alex Example');
    });

    it('has one open application at a time and cannot ask for a master franchise in Phase 1', async () => {
      const applicant = await newApplicant();
      await draftOf(applicant);
      await expect(draftOf(applicant)).rejects.toMatchObject({
        response: { code: 'franchise.application_open_exists' },
      });
      const master = {
        legalEntityName: 'Example Master Partner Ltd',
        countryCode: 'XA',
        franchiseModel: 'master' as const,
      };
      await expect(
        createApplication(
          api.writer,
          keyStore,
          {
            caller: await newApplicant(),
            idempotency: idem('POST /v1/franchise-applications', master),
          },
          master,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.model_not_open' } });
    });

    it('attaches only their own uploads of the application purpose', async () => {
      const applicant = await newApplicant();
      const stranger = await newApplicant();
      const id = await draftOf(applicant);
      await expect(
        attach(applicant, id, 'legal_entity', await uploadedFile(stranger)),
      ).rejects.toMatchObject({ response: { code: 'franchise.document_file_invalid' } });
    });

    it('cannot submit an incomplete draft or one whose files are not checked yet (FMS-05)', async () => {
      const applicant = await newApplicant();
      const id = await draftOf(applicant);
      await expect(submit(applicant, id)).rejects.toMatchObject({
        response: { code: 'franchise.application_incomplete' },
      });

      // Every kind attached, but one file still waits for its malware scan.
      for (const [index, kind] of REQUIRED_DOCUMENT_KINDS.entries()) {
        await attach(applicant, id, kind, await uploadedFile(applicant, index !== 0));
      }
      await expect(submit(applicant, id)).rejects.toMatchObject({
        response: { code: 'franchise.documents_not_checked' },
      });

      // The database refuses an incomplete submission too (any writer).
      const bare = await newApplicant();
      const bareId = await draftOf(bare);
      const failure = await failureOf(
        withTransactionContext(api.writer, selfContext(bare.personId), (tx) =>
          tx.execute(
            sql`UPDATE franchise.applications SET status = 'submitted', submitted_at = now()
                 WHERE id = ${bareId}::uuid`,
          ),
        ),
      );
      expect(failure.message).toContain('franchise.application_incomplete');
    });

    it('submits a complete application with checked files, then may withdraw it', async () => {
      const { applicant, id } = await submitted();
      expect((await readOwnApplication(api.writer, keyStore, applicant, id)).status).toBe(
        'submitted',
      );
      const withdrawn = await withdrawApplication(
        api.writer,
        keyStore,
        {
          caller: applicant,
          idempotency: idem('POST /v1/me/franchise-applications/:applicationId/withdraw'),
        },
        id,
      );
      expect(withdrawn.application.status).toBe('withdrawn');
    });
  });

  describe('due diligence and the decision', () => {
    it('blocks approval while a check is pending or failed (FMS-05)', async () => {
      const { id } = await submitted();
      await openDueDiligence(id);
      await record(id, 'risk', 'passed');
      await record(id, 'finance', 'passed');
      await record(id, 'legal', 'passed', secondReviewer);
      await expect(approve(id)).rejects.toMatchObject({
        response: { code: 'franchise.checks_not_passed' },
      });
      await record(id, 'academic', 'failed', secondReviewer);
      await expect(approve(id)).rejects.toMatchObject({
        response: { code: 'franchise.checks_not_passed' },
      });
      // The database holds the rule for any writer, not only the API.
      const failure = await failureOf(
        withTransactionContext(api.writer, staffContext(director.personId, [HQ_TENANT_ID]), (tx) =>
          tx.execute(
            sql`UPDATE franchise.applications
                   SET status = 'approved', decided_by = ${director.personId}::uuid,
                       decided_at = now(), decision_reason_code = 'example'
                 WHERE id = ${id}::uuid`,
          ),
        ),
      );
      expect(failure.message).toContain('franchise.checks_not_passed');
      expect(await tenantsFrom(id)).toEqual([]);
    });

    it('refuses a decider who recorded a check (approver != reviewer)', async () => {
      const { id } = await submitted();
      await openDueDiligence(id);
      await passAll(id);
      await expect(approve(id, reviewer)).rejects.toBeInstanceOf(ForbiddenException);
      const body = { reasonCode: 'example_rejection' };
      await expect(
        rejectApplication(
          api.writer,
          keyStore,
          {
            caller: await hqCaller(reviewer),
            idempotency: idem('POST /v1/franchise-applications/:applicationId/reject', body),
          },
          id,
          body,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.decider_is_reviewer' } });
    });

    it('refuses invalid steps: no approval before due diligence, no applicant review, nothing after a decision (FMS-08)', async () => {
      const { applicant, id } = await submitted();
      await expect(approve(id)).rejects.toBeInstanceOf(ConflictException);
      const asApplicant = await failureOf(
        withTransactionContext(api.writer, selfContext(applicant.personId), (tx) =>
          tx.execute(
            sql`UPDATE franchise.applications SET status = 'due_diligence' WHERE id = ${id}::uuid`,
          ),
        ),
      );
      expect(asApplicant.message).toContain('franchise.permission_denied');

      const body = { reasonCode: 'example_rejection' };
      const rejected = await rejectApplication(
        api.writer,
        keyStore,
        {
          caller: await hqCaller(director),
          idempotency: idem('POST /v1/franchise-applications/:applicationId/reject', body),
        },
        id,
        body,
      );
      expect(rejected.application.status).toBe('rejected');
      await expect(openDueDiligence(id)).rejects.toBeInstanceOf(ConflictException);
      await expect(
        withdrawApplication(
          api.writer,
          keyStore,
          {
            caller: applicant,
            idempotency: idem('POST /v1/me/franchise-applications/:applicationId/withdraw'),
          },
          id,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('approves with all checks passed and creates one franchise tenant, born approved, however often it is retried', async () => {
      const { id } = await submitted();
      await openDueDiligence(id);
      await passAll(id);
      const key = idem('POST /v1/franchise-applications/:applicationId/approve', APPROVAL);

      const approved = await approve(id, director, key);
      expect(approved.application.status).toBe('approved');
      expect(approved.application.decidedBy).toBe(director.personId);
      const tenants = await tenantsFrom(id);
      expect(tenants).toEqual([
        expect.objectContaining({
          id: approved.application.createdTenantId,
          type: 'franchise',
          status: 'approved',
          name: 'Example Learning Partners Ltd',
          parent_id: HQ_TENANT_ID,
        }),
      ]);

      // A replay and a direct second creation give the same tenant, never a second one.
      const replayed = await approve(id, director, key);
      expect(replayed.outcome.replayed).toBe(true);
      const again = await createFranchiseTenant(
        api.writer,
        {
          tenantIds: (await hqCaller(director)).tenantIds,
          personId: director.personId,
          scopeAll: false,
        },
        { applicationId: id, timezone: 'UTC' },
      );
      expect(again).toBe(approved.application.createdTenantId);
      expect(await tenantsFrom(id)).toHaveLength(1);
    });
  });

  describe('review fixes', () => {
    it('lets one reviewer record either the legal or the finance check, never both (two reviewers)', async () => {
      const { id } = await submitted();
      await openDueDiligence(id);
      await record(id, 'legal', 'passed');
      await expect(record(id, 'finance', 'passed')).rejects.toMatchObject({
        response: { code: 'franchise.check_same_reviewer' },
      });
      // The database holds the rule for any writer.
      const failure = await failureOf(
        withTransactionContext(api.writer, staffContext(reviewer.personId, [HQ_TENANT_ID]), (tx) =>
          tx.execute(
            sql`UPDATE franchise.due_diligence_checks
                   SET status = 'passed', reviewer_person_id = ${reviewer.personId}::uuid,
                       outcome_reason_code = 'example', decided_at = now()
                 WHERE application_id = ${id}::uuid AND check_type = 'finance'`,
          ),
        ),
      );
      expect(failure.message).toContain('franchise.check_same_reviewer');
      await record(id, 'finance', 'passed', secondReviewer);
    });

    it('lets only one of two parallel legal and finance records by the same person succeed (PR #72 review)', async () => {
      // Through the API: the application row lock serialises the two writes.
      const first = await submitted();
      await openDueDiligence(first.id);
      const viaApi = await Promise.allSettled([
        record(first.id, 'legal', 'passed'),
        record(first.id, 'finance', 'passed'),
      ]);
      expect(viaApi.filter((result) => result.status === 'fulfilled')).toHaveLength(1);

      // Straight in the database, as any writer: the trigger's row lock
      // makes the second transaction see the first one's check.
      const second = await submitted();
      await openDueDiligence(second.id);
      const write = (checkType: 'legal' | 'finance') =>
        withTransactionContext(
          api.writer,
          staffContext(reviewer.personId, [HQ_TENANT_ID]),
          async (tx) => {
            await tx.execute(
              sql`UPDATE franchise.due_diligence_checks
                     SET status = 'passed', reviewer_person_id = ${reviewer.personId}::uuid,
                         outcome_reason_code = 'example', decided_at = now()
                   WHERE application_id = ${second.id}::uuid AND check_type = ${checkType}`,
            );
            // Hold the transaction open briefly so the two overlap.
            await tx.execute(sql`SELECT pg_catalog.pg_sleep(0.2)`);
          },
        );
      const direct = await Promise.allSettled([write('legal'), write('finance')]);
      expect(direct.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    });

    it('refuses the person who opened due diligence as the decider (separation of duties)', async () => {
      const { id } = await submitted();
      // The director opens due diligence (the route needs a reviewer
      // permission; the database rule holds for any opener).
      await withTransactionContext(
        api.writer,
        staffContext(director.personId, [HQ_TENANT_ID]),
        async (tx) => {
          await tx.execute(
            sql`UPDATE franchise.applications SET status = 'due_diligence'
                 WHERE id = ${id}::uuid`,
          );
          await tx.execute(
            sql`INSERT INTO franchise.due_diligence_checks (tenant_id, application_id,
                                                             check_type, opened_by)
                SELECT ${HQ_TENANT_ID}::uuid, ${id}::uuid, t, ${director.personId}::uuid
                  FROM unnest(ARRAY['risk', 'finance', 'legal', 'academic']) t`,
          );
        },
      );
      await passAll(id);
      await expect(approve(id)).rejects.toMatchObject({
        response: { code: 'franchise.decider_opened_review' },
      });
      const body = { reasonCode: 'example_rejection' };
      await expect(
        rejectApplication(
          api.writer,
          keyStore,
          {
            caller: await hqCaller(director),
            idempotency: idem('POST /v1/franchise-applications/:applicationId/reject', body),
          },
          id,
          body,
        ),
      ).rejects.toMatchObject({ response: { code: 'franchise.decider_opened_review' } });
      expect(await tenantsFrom(id)).toEqual([]);
    });

    it('resumes an approval whose tenant was not created yet, making exactly one tenant', async () => {
      const { id } = await submitted();
      await openDueDiligence(id);
      await passAll(id);
      // The state after a committed approval whose tenant step failed.
      await withTransactionContext(
        api.writer,
        staffContext(director.personId, [HQ_TENANT_ID]),
        (tx) =>
          tx.execute(
            sql`UPDATE franchise.applications
                   SET status = 'approved', decided_by = ${director.personId}::uuid,
                       decided_at = now(), decision_reason_code = 'due_diligence_complete'
                 WHERE id = ${id}::uuid`,
          ),
      );
      expect(await tenantsFrom(id)).toEqual([]);
      const resumed = await approve(id);
      expect(resumed.application.createdTenantId).not.toBeNull();
      expect(await tenantsFrom(id)).toHaveLength(1);
    });

    it('lets no app role write a timeline row directly (append-only history)', async () => {
      const { applicant, id } = await submitted();
      const failure = await failureOf(
        withTransactionContext(api.writer, selfContext(applicant.personId), (tx) =>
          tx.execute(
            sql`INSERT INTO franchise.status_history (tenant_id, entity_type, entity_id,
                                                       from_status, to_status, actor_type,
                                                       actor_id)
                VALUES (${HQ_TENANT_ID}::uuid, 'franchise.application', ${id}::uuid,
                        'due_diligence', 'approved', 'person', ${applicant.personId}::uuid)`,
          ),
        ),
      );
      expect(failure.code).toBe('42501');
    });

    it("never shows HQ a draft's owners or documents", async () => {
      const applicant = await newApplicant();
      const id = await draftOf(applicant);
      await attach(applicant, id, 'legal_entity', await uploadedFile(applicant));
      const rows = await withTransactionContext(
        api.writer,
        staffContext(director.personId, [HQ_TENANT_ID]),
        async (tx) => ({
          owners: (
            await tx.execute<{ one: number }>(
              sql`SELECT 1 AS one FROM franchise.application_owners WHERE application_id = ${id}::uuid`,
            )
          ).rows.length,
          documents: (
            await tx.execute<{ one: number }>(
              sql`SELECT 1 AS one FROM franchise.application_documents
                   WHERE application_id = ${id}::uuid`,
            )
          ).rows.length,
        }),
      );
      expect(rows).toEqual({ owners: 0, documents: 0 });
    });

    it('makes no data key for a replay or an unknown country (API4)', async () => {
      const applicant = await newApplicant();
      const body = {
        legalEntityName: 'Example Learning Partners Ltd',
        countryCode: 'XA',
        franchiseModel: 'online' as const,
      };
      const key = idem('POST /v1/franchise-applications', body);
      const created = await createApplication(
        api.writer,
        keyStore,
        { caller: applicant, idempotency: key },
        body,
      );
      await withdrawApplication(
        api.writer,
        keyStore,
        {
          caller: applicant,
          idempotency: idem('POST /v1/me/franchise-applications/:applicationId/withdraw'),
        },
        created.application.id,
      );
      const spy = vi.spyOn(keyStore, 'createDataKey');
      try {
        const replay = await createApplication(
          api.writer,
          keyStore,
          { caller: applicant, idempotency: key },
          body,
        );
        expect(replay.outcome.replayed).toBe(true);
        const unknown = { ...body, countryCode: 'ZZ' };
        await expect(
          createApplication(
            api.writer,
            keyStore,
            { caller: applicant, idempotency: idem('POST /v1/franchise-applications', unknown) },
            unknown,
          ),
        ).rejects.toMatchObject({ response: { code: 'franchise.country_unknown' } });
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it('caps new applications per applicant, withdrawn ones included', async () => {
      const applicant = await newApplicant();
      for (let index = 0; index < APPLICATIONS_PER_30_DAYS; index += 1) {
        const id = await draftOf(applicant);
        await withdrawApplication(
          api.writer,
          keyStore,
          {
            caller: applicant,
            idempotency: idem('POST /v1/me/franchise-applications/:applicationId/withdraw'),
          },
          id,
        );
      }
      await expect(draftOf(applicant)).rejects.toMatchObject({
        response: { code: 'franchise.application_limit' },
      });
    });

    it('audits an HQ read of an application (data access, ids only)', async () => {
      const { id } = await submitted();
      await readReview(
        api.writer,
        keyStore,
        await hqCaller(director),
        id,
        'GET /v1/franchise-applications/:applicationId',
      );
      const reader = createTestClients('app_audit_reader', DB);
      try {
        const events = await withTransactionContext(
          reader.writer,
          { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
          (tx) =>
            tx.execute<{ category: string; details: Buffer | null }>(
              sql`SELECT category, details FROM audit.events
                   WHERE action = 'franchise.application.read' AND target_id = ${id}::uuid`,
            ),
        );
        expect(events.rows).toEqual([{ category: 'data_access', details: null }]);
      } finally {
        await reader.close();
      }
    });
  });

  describe('franchise tenants', () => {
    it('never exist without an approved application', async () => {
      const { id } = await submitted();
      const callerAccess = await hqCaller(director);
      await expect(
        createFranchiseTenant(
          api.writer,
          { tenantIds: callerAccess.tenantIds, personId: director.personId, scopeAll: false },
          { applicationId: id, timezone: 'UTC' },
        ),
      ).rejects.toMatchObject({ code: 'tenancy.tenant_source_not_approved' });
      // The older function still refuses every franchise type (D13, V-N5).
      const legacy = await failureOf(
        withTransactionContext(
          api.writer,
          staffContext(director.personId, callerAccess.tenantIds),
          (tx) =>
            tx.execute(
              sql`SELECT core.create_tenant('franchise', ${HQ_TENANT_ID}::uuid, 'Example',
                                            'franchise_application', ${id}::uuid, NULL, 'XA', 'UTC')`,
            ),
        ),
      );
      expect(legacy.code).toBe('42501');
      expect(await tenantsFrom(id)).toEqual([]);
    });

    it('are created only by a holder of franchise.application.decide', async () => {
      const { id } = await submitted();
      await openDueDiligence(id);
      await passAll(id);
      await approve(id);
      const other = await submitted();
      // A reviewer (no decide permission) cannot make a tenant from it.
      await expect(
        createFranchiseTenant(
          api.writer,
          {
            tenantIds: (await hqCaller(reviewer)).tenantIds,
            personId: reviewer.personId,
            scopeAll: false,
          },
          { applicationId: other.id, timezone: 'UTC' },
        ),
      ).rejects.toMatchObject({ code: 'tenancy.permission_denied' });
    });
  });

  describe('self uploads', () => {
    it('hold the daily cap under parallel requests (commit security review)', async () => {
      const person = await newApplicant();
      // Fill the cap but two, then fire six uploads at once: exactly two pass.
      for (let index = 0; index < SELF_UPLOADS_PER_DAY - 2; index += 1) {
        await uploadedFile(person, false);
      }
      const body = {
        purpose: 'franchise.application' as const,
        contentType: 'application/pdf' as const,
        sizeBytes: PDF.length,
        sha256: createHash('sha256').update(PDF).digest('hex'),
      };
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, () =>
          createSelfUpload(api.writer, storage, {
            caller: { personId: person.personId },
            idempotency: idem('POST /v1/me/files', body),
            body,
          }),
        ),
      );
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(2);
      for (const result of results.filter((entry) => entry.status === 'rejected')) {
        expect((result as PromiseRejectedResult).reason).toMatchObject({
          response: { code: 'files.self_upload_limit' },
        });
      }
    });
  });

  describe('walls and evidence', () => {
    it('keeps the tenant wall on every franchise application table', async () => {
      await submitted();
      const other = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Other');
      const applicant = randomUUID();
      const probes = {
        'franchise.applications': {
          updateColumn: 'status',
          insertProbe: (tenantId: string) =>
            sql`INSERT INTO franchise.applications (tenant_id, applicant_person_id,
                  proposed_parent_tenant_id, proposed_type, franchise_model, legal_entity_name,
                  country_code, dek_id)
                VALUES (${tenantId}::uuid, ${applicant}::uuid, ${tenantId}::uuid, 'franchise',
                        'online', 'Example', 'XA', ${randomUUID()}::uuid)`,
        },
        'franchise.due_diligence_checks': {
          updateColumn: 'status',
          insertProbe: (tenantId: string) =>
            sql`INSERT INTO franchise.due_diligence_checks (tenant_id, application_id, check_type,
                                                             opened_by)
                VALUES (${tenantId}::uuid, ${randomUUID()}::uuid, 'risk', ${applicant}::uuid)`,
        },
        'franchise.application_documents': { updateColumn: 'kind' },
        'franchise.application_owners': { updateColumn: 'ownership_bp' },
        'franchise.status_history': { updateColumn: 'to_status' },
      } as const;
      for (const [table, probe] of Object.entries(probes)) {
        const violations = await checkCrossTenantIsolation({
          database: DB,
          table,
          tenantColumn: 'tenant_id',
          own: HQ_TENANT_ID,
          other,
          updateColumn: probe.updateColumn,
          readers: ['app_api'],
          ...('insertProbe' in probe ? { insertProbe: probe.insertProbe } : {}),
        });
        expect({ table, violations }).toEqual({ table, violations: [] });
      }
    });

    it('audits every step with codes and ids only, and keeps the timeline', async () => {
      const { id } = await submitted();
      const reader = createTestClients('app_audit_reader', DB);
      try {
        const events = await withTransactionContext(
          reader.writer,
          { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
          (tx) =>
            tx.execute<{ action: string; details: Buffer | null }>(
              sql`SELECT action, details FROM audit.events
                   WHERE target_type = 'franchise.application' AND target_id = ${id}::uuid
                   ORDER BY id`,
            ),
        );
        expect(events.rows.map((row) => row.action)).toEqual(
          expect.arrayContaining([
            'franchise.application.created',
            'franchise.application.updated',
            'franchise.application.document_attached',
            'franchise.application.submitted',
          ]),
        );
        expect(events.rows.every((row) => row.details === null)).toBe(true);
      } finally {
        await reader.close();
      }
      const history = await withTransactionContext(
        api.writer,
        staffContext(director.personId, [HQ_TENANT_ID]),
        (tx) =>
          tx.execute<{ from_status: string | null; to_status: string }>(
            sql`SELECT from_status, to_status FROM franchise.status_history
                 WHERE entity_id = ${id}::uuid ORDER BY id`,
          ),
      );
      expect(history.rows).toEqual([
        { from_status: null, to_status: 'draft' },
        { from_status: 'draft', to_status: 'submitted' },
      ]);
    });
  });
});
