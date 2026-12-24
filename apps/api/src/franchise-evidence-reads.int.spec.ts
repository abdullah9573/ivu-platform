import { randomBytes, randomUUID } from 'node:crypto';
import type { FilePurpose } from '@ivu/contracts';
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
import { signedAgreementFor } from './platform/db/testing/agreement-fixtures.js';
import { lifecycleReadyFor } from './platform/db/testing/onboarding-fixtures.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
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
import { issueReviewerDownload, type ObjectStorage } from './modules/files/index.js';
import {
  contractFranchise,
  downloadAgreementEvidence,
  downloadApplicationEvidence,
  downloadFundingEvidence,
  downloadOnboardingEvidence,
  downloadTeachOutPlanDocument,
  requestActivation,
  startOnboarding,
  type EvidenceCaller,
} from './modules/franchise/index.js';

// The reviewer read rule (Milestone 1 task 6b "Done when"; owner decision
// 2026-12-23, milestone Decisions 53; FMS-05, FMS-06, FMS-07, OPS-05,
// HEF-12, SEC-07, TEN-01), against the migrated database through the
// franchise module's application functions and the files module's rule:
//
// - an approver of an open case downloads a clean evidence file of it, and
//   the download is audited before the link exists (file, purpose, case,
//   reader; no content);
// - a file not linked to a reviewable case, a closed case, another
//   tenant's case and a caller without the purpose's code get 404;
// - the requester, preparer or submitter of a case gets 403;
// - a pending or infected file is never downloadable;
// - no reviewer can change or delete the file.

const DB = 'scratch_evidence_reads';
const ROUTE = '/v1/test/evidence-files/:fileId/download';

/** A storage that presigns without a network; records what it signed. */
function fakeStorage(): ObjectStorage & { readonly presigned: { key: string }[] } {
  const presigned: { key: string }[] = [];
  return {
    presigned,
    presignDownload: (input: { key: string; versionId: string }) => {
      presigned.push({ key: input.key });
      return Promise.resolve({
        url: `https://files.example.test/${input.key}?v=${input.versionId}`,
        expiresAt: new Date(Date.now() + 60_000),
      });
    },
  } as unknown as ObjectStorage & { readonly presigned: { key: string }[] };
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

describe('files reviewer read rule (M1-6b)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const storage = fakeStorage();
  let api: DatabaseClients;
  let sealer: DatabaseClients;
  let operator: FakePerson;
  let runbookA: FakePerson;
  let runbookB: FakePerson;
  let privacyOfficer: FakePerson;
  let directorA: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
  let financeA: FakePerson;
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

  async function callerOf(person: FakePerson): Promise<EvidenceCaller> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return { personId: person.personId, tenantIds: access.tenantIds, grants: access.grants };
  }

  function idem(route: string, body: unknown = {}): IdempotencyRequest {
    return {
      key: `test-${randomUUID()}`,
      route,
      requestHash: idempotencyRequestHash({ method: route.split(' ')[0]!, route, body }),
    };
  }

  async function write(person: FakePerson, tenantId: string, route: string, body: unknown = {}) {
    const caller = await callerOf(person);
    return {
      caller: { personId: caller.personId, tenantIds: caller.tenantIds },
      tenantId,
      idempotency: idem(route, body),
    };
  }

  /** Test-only: rows written as the table owner, FORCE lifted for this transaction. */
  async function asTableOwner(
    tables: readonly string[],
    work: (client: pg.Client) => Promise<void>,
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

  /**
   * An upload of the purpose in the tenant, taken through task 6's steps as
   * the table owner: clean (`available`), still `uploaded` (scan pending)
   * or rejected as infected.
   */
  async function uploadedFile(
    tenantId: string,
    purpose: FilePurpose,
    uploaderId: string,
    state: 'clean' | 'pending' | 'infected' = 'clean',
  ): Promise<string> {
    const id = randomUUID();
    await asTableOwner(['core.files'], async (client) => {
      await client.query(
        `INSERT INTO core.files (tenant_id, id, purpose, module, sha256, size_bytes, content_type,
           classification, retention_category, uploaded_by, upload_expires_at)
         VALUES ($1, $2, $3, 'franchise', $4, 100, 'application/pdf', 'confidential',
                 'franchise_onboarding', $5, now() + interval '10 minutes')`,
        [tenantId, id, purpose, randomBytes(32), uploaderId],
      );
      await client.query(
        `UPDATE core.files SET status = 'uploaded', uploaded_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      if (state === 'clean') {
        await client.query(
          `UPDATE core.files SET status = 'available', scan_status = 'clean',
                  s3_version_id = 'example-version-1', scanned_at = now()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantId, id],
        );
      } else if (state === 'infected') {
        await client.query(
          `UPDATE core.files SET status = 'rejected', scan_status = 'infected',
                  rejection_reason = 'infected', scanned_at = now()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantId, id],
        );
      }
    });
    return id;
  }

  async function franchise(status: 'approved' | 'onboarding' = 'approved'): Promise<string> {
    tenantCounter += 1;
    const tenantId = await createNetworkTenant(
      DB,
      'franchise',
      HQ_TENANT_ID,
      `Example Evidence Franchise ${tenantCounter}`,
    );
    if (status === 'onboarding') {
      await signedAgreementFor(DB, tenantId, { programVersionIds: [] });
      const body = { reasonCode: 'agreement_signed' };
      await contractFranchise(
        api.writer,
        await write(directorA, tenantId, 'POST /v1/franchises/:tenantId/contract', body),
        body,
      );
      await startOnboarding(
        api.writer,
        await write(directorA, tenantId, 'POST /v1/franchises/:tenantId/start-onboarding', body),
        body,
      );
    }
    return tenantId;
  }

  async function auditedReads(fileId: string): Promise<Record<string, unknown>[]> {
    const { rows } = await sealer.writerPool.query<Record<string, unknown>>(
      `SELECT tenant_id::text, category, actor_id::text, target_type, target_id::text,
              route, convert_from(details, 'UTF8')::jsonb AS details
         FROM audit.events
        WHERE target_id = $1 AND action = 'core.file.reviewer_download_issued'`,
      [fileId],
    );
    return rows;
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    const seeded = await seedOperator(DB, api, keyStore);
    ({ runbookA, runbookB, operator } = seeded);
    privacyOfficer = await hqHolder('privacy_officer');
    directorA = await hqHolder('franchise_director');
    directorB = await hqHolder('franchise_director');
    directorC = await hqHolder('franchise_director');
    financeA = await hqHolder('hq_finance_approver');
  });

  afterAll(async () => {
    await Promise.all([api?.close(), sealer?.close()]);
  });

  describe('due-diligence evidence (FMS-05)', () => {
    /** An application in due diligence opened by directorC, with one recorded check. */
    async function application(
      status: 'due_diligence' | 'approved' = 'due_diligence',
      applicantId: string = randomUUID(),
    ) {
      const applicationId = randomUUID();
      const reviewer = randomUUID();
      const fileId = await uploadedFile(HQ_TENANT_ID, 'franchise.due_diligence', reviewer);
      await asTableOwner(
        ['franchise.applications', 'franchise.due_diligence_checks'],
        async (client) => {
          await client.query(
            `INSERT INTO franchise.applications (tenant_id, id, applicant_person_id,
               proposed_parent_tenant_id, proposed_type, franchise_model, legal_entity_name,
               registration_number, country_code, city, dek_id, status, submitted_at,
               decided_by, decided_at, decision_reason_code)
             VALUES ($1, $2, $3, $1, 'franchise', 'hybrid', 'Example Learning Partners Ltd',
                     'EX-1', 'XA', 'Example City', $4, $5, now(),
                     CASE WHEN $5 = 'approved' THEN $6::uuid END,
                     CASE WHEN $5 = 'approved' THEN now() END,
                     CASE WHEN $5 = 'approved' THEN 'example_approval' END)`,
            [HQ_TENANT_ID, applicationId, applicantId, randomUUID(), status, randomUUID()],
          );
          await client.query(
            `INSERT INTO franchise.due_diligence_checks (tenant_id, application_id, check_type,
               status, opened_by, reviewer_person_id, outcome_reason_code, evidence_file_id,
               decided_at)
             VALUES ($1, $2, 'legal', 'passed', $3, $4, 'example_passed', $5, now())`,
            [HQ_TENANT_ID, applicationId, directorC.personId, reviewer, fileId],
          );
        },
      );
      return { applicationId, fileId };
    }

    it('serves the decider a clean evidence file and audits the read first', async () => {
      const { applicationId, fileId } = await application();
      const link = await downloadApplicationEvidence(api.writer, storage, {
        caller: await callerOf(directorA),
        applicationId,
        fileId,
        route: ROUTE,
        enabled: true,
      });
      expect(link.url).toContain(`tenants/${HQ_TENANT_ID}/files/${fileId}`);
      expect(await auditedReads(fileId)).toEqual([
        {
          tenant_id: HQ_TENANT_ID,
          category: 'data_access',
          actor_id: directorA.personId,
          target_type: 'core.file',
          target_id: fileId,
          route: ROUTE,
          details: {
            purpose: 'franchise.due_diligence',
            case_type: 'franchise.application',
            case_id: applicationId,
          },
        },
      ]);
    });

    it('refuses the person who opened due diligence, a decided application and an unlinked file', async () => {
      const { applicationId, fileId } = await application();
      expect(
        await problemOf(
          downloadApplicationEvidence(api.writer, storage, {
            caller: await callerOf(directorC),
            applicationId,
            fileId,
            route: ROUTE,
            enabled: true,
          }),
        ),
      ).toEqual({ status: 403, code: 'franchise.reviewer_is_preparer' });
      const decided = await application('approved');
      const other = await uploadedFile(HQ_TENANT_ID, 'franchise.due_diligence', randomUUID());
      for (const [id, file] of [
        [decided.applicationId, decided.fileId],
        [applicationId, other],
      ] as const) {
        expect(
          await problemOf(
            downloadApplicationEvidence(api.writer, storage, {
              caller: await callerOf(directorA),
              applicationId: id,
              fileId: file,
              route: ROUTE,
              enabled: true,
            }),
          ),
        ).toMatchObject({ status: 404 });
      }
      expect(await auditedReads(fileId)).toEqual([]);
    });

    it('serves neither the applicant nor a caller without HQ in scope (TEN-01)', async () => {
      const own = await application('due_diligence', directorB.personId);
      const director = await callerOf(directorA);
      for (const [caller, fixture] of [
        [await callerOf(directorB), own],
        [{ ...director, tenantIds: director.tenantIds.filter((id) => id !== HQ_TENANT_ID) }, own],
      ] as const) {
        expect(
          await problemOf(
            downloadApplicationEvidence(api.writer, storage, {
              caller,
              applicationId: fixture.applicationId,
              fileId: fixture.fileId,
              route: ROUTE,
              enabled: true,
            }),
          ),
        ).toMatchObject({ status: 404 });
      }
      expect(await auditedReads(own.fileId)).toEqual([]);
    });
  });

  describe('signed agreement document (FMS-06, Q-19)', () => {
    async function draftVersion(
      tenantId: string,
      status: 'draft' | 'withdrawn' = 'draft',
      recorder: FakePerson = directorA,
    ): Promise<{ versionId: string; fileId: string }> {
      const fileId = await uploadedFile(tenantId, 'franchise.agreement', recorder.personId);
      const versionId = randomUUID();
      await asTableOwner(
        ['franchise.agreements', 'franchise.agreement_versions'],
        async (client) => {
          const agreementId = randomUUID();
          await client.query(
            `INSERT INTO franchise.agreements (tenant_id, id, application_id, created_by)
             VALUES ($1, $2, $3, $4)`,
            [tenantId, agreementId, randomUUID(), directorA.personId],
          );
          await client.query(
            `INSERT INTO franchise.agreement_versions (tenant_id, id, agreement_id, version_no,
               franchise_type, effective_from, expires_on, renewal_notice_days, status,
               prepared_by, signed_file_id, signature_provider, signature_reference,
               evidence_recorded_by, evidence_recorded_at)
             VALUES ($1, $2, $3, 1, 'hybrid', '2027-01-01', '2030-01-01', 90, $4, $5, $6,
                     'local-fake', 'example-ref-1', $7, now())`,
            [
              tenantId,
              versionId,
              agreementId,
              status,
              directorA.personId,
              fileId,
              recorder.personId,
            ],
          );
        },
      );
      return { versionId, fileId };
    }

    it('serves a second approver, never the preparer, and nothing once the version is closed', async () => {
      const tenantId = await franchise();
      const { versionId, fileId } = await draftVersion(tenantId);
      const link = await downloadAgreementEvidence(api.writer, storage, {
        caller: await callerOf(directorB),
        tenantId,
        versionId,
        fileId,
        route: ROUTE,
        enabled: true,
      });
      expect(link.url).toContain(`tenants/${tenantId}/files/${fileId}`);
      expect(await auditedReads(fileId)).toMatchObject([
        {
          tenant_id: tenantId,
          actor_id: directorB.personId,
          details: { case_type: 'franchise.agreement_version', case_id: versionId },
        },
      ]);
      expect(
        await problemOf(
          downloadAgreementEvidence(api.writer, storage, {
            caller: await callerOf(directorA),
            tenantId,
            versionId,
            fileId,
            route: ROUTE,
            enabled: true,
          }),
        ),
      ).toEqual({ status: 403, code: 'franchise.reviewer_is_preparer' });
      const otherTenant = await franchise();
      const withdrawn = await draftVersion(otherTenant, 'withdrawn');
      expect(
        await problemOf(
          downloadAgreementEvidence(api.writer, storage, {
            caller: await callerOf(directorB),
            tenantId: otherTenant,
            versionId: withdrawn.versionId,
            fileId: withdrawn.fileId,
            route: ROUTE,
            enabled: true,
          }),
        ),
      ).toMatchObject({ status: 404 });
      // The tenant wall: the version under another franchise's path is not found.
      expect(
        await problemOf(
          downloadAgreementEvidence(api.writer, storage, {
            caller: await callerOf(directorB),
            tenantId: otherTenant,
            versionId,
            fileId,
            route: ROUTE,
            enabled: true,
          }),
        ),
      ).toMatchObject({ status: 404 });
    });

    it('never serves the evidence recorder, who is not the preparer', async () => {
      const tenantId = await franchise();
      const { versionId, fileId } = await draftVersion(tenantId, 'draft', directorC);
      expect(
        await problemOf(
          downloadAgreementEvidence(api.writer, storage, {
            caller: await callerOf(directorC),
            tenantId,
            versionId,
            fileId,
            route: ROUTE,
            enabled: true,
          }),
        ),
      ).toEqual({ status: 403, code: 'franchise.reviewer_is_preparer' });
    });
  });

  describe('teach-out plan and funding evidence (HEF-12, Decisions 37)', () => {
    /**
     * An approved plan (v1) with a decided and a submitted funding check, a
     * draft plan (v2), and a closed plan (v3) whose submission was never
     * decided; directorA prepared them all.
     */
    async function plans(tenantId: string, submitter: FakePerson = directorA) {
      const file = (purpose: FilePurpose, by: FakePerson = directorA) =>
        uploadedFile(tenantId, purpose, by.personId);
      const draftFile = await file('franchise.teach_out_plan');
      const approvedFile = await file('franchise.teach_out_plan');
      const closedFile = await file('franchise.teach_out_plan');
      const fundingFile = await file('franchise.teach_out_funding', submitter);
      const decidedFile = await file('franchise.teach_out_funding');
      const closedFundingFile = await file('franchise.teach_out_funding');
      const draftId = randomUUID();
      const approvedId = randomUUID();
      const closedId = randomUUID();
      const checkId = randomUUID();
      const decidedId = randomUUID();
      const closedCheckId = randomUUID();
      await asTableOwner(
        ['franchise.teach_out_plans', 'franchise.teach_out_funding_checks'],
        async (client) => {
          await client.query(
            `INSERT INTO franchise.teach_out_plans (tenant_id, id, version_no, successor_tenant_id,
               plan_file_id, status, prepared_by, approved_by, approved_at)
             VALUES ($1, $2, 1, $3, $4, 'approved', $5, $6, now()),
                    ($1, $7, 2, $3, $8, 'draft', $5, NULL, NULL),
                    ($1, $9, 3, $3, $10, 'closed', $5, NULL, NULL)`,
            [
              tenantId,
              approvedId,
              HQ_TENANT_ID,
              approvedFile,
              directorA.personId,
              directorB.personId,
              draftId,
              draftFile,
              closedId,
              closedFile,
            ],
          );
          await client.query(
            `INSERT INTO franchise.teach_out_funding_checks (tenant_id, id, plan_id, reason,
               instrument, currency, amount_minor, term_cost_minor, delivery_cost_6m_minor,
               evidence_file_id, enrolled_count, submitted_by, submitted_at, status, checked_by,
               checked_at, check_reason_code)
             VALUES ($1, $2, $3, 'activation', 'bank_guarantee', 'PKR', 5000000, 4000000,
                     5000000, $4, 100, $5, now() - interval '1 hour', 'sufficient', $6,
                     now() - interval '1 hour', 'bank_letter_checked'),
                    ($1, $7, $3, 'top_up', 'bank_guarantee', 'PKR', 5000000, 4000000,
                     5000000, $8, 100, $9, now(), 'submitted', NULL, NULL, NULL),
                    ($1, $10, $11, 'activation', 'bank_guarantee', 'PKR', 5000000, 4000000,
                     5000000, $12, 100, $5, now(), 'submitted', NULL, NULL, NULL)`,
            [
              tenantId,
              decidedId,
              approvedId,
              decidedFile,
              directorA.personId,
              financeA.personId,
              checkId,
              fundingFile,
              submitter.personId,
              closedCheckId,
              closedId,
              closedFundingFile,
            ],
          );
        },
      );
      return {
        draftId,
        draftFile,
        approvedId,
        approvedFile,
        closedId,
        checkId,
        fundingFile,
        decidedId,
        decidedFile,
        closedCheckId,
        closedFundingFile,
      };
    }

    it('serves the draft plan to its second person only, and never an approved plan', async () => {
      const tenantId = await franchise();
      const fixture = await plans(tenantId);
      await downloadTeachOutPlanDocument(api.writer, storage, {
        caller: await callerOf(directorB),
        tenantId,
        planId: fixture.draftId,
        fileId: fixture.draftFile,
        route: ROUTE,
        enabled: true,
      });
      expect(await auditedReads(fixture.draftFile)).toMatchObject([
        { details: { case_type: 'franchise.teach_out_plan', case_id: fixture.draftId } },
      ]);
      expect(
        await problemOf(
          downloadTeachOutPlanDocument(api.writer, storage, {
            caller: await callerOf(directorA),
            tenantId,
            planId: fixture.draftId,
            fileId: fixture.draftFile,
            route: ROUTE,
            enabled: true,
          }),
        ),
      ).toEqual({ status: 403, code: 'franchise.reviewer_is_preparer' });
      // An approved plan, a file of another plan, and the draft under
      // another franchise's path (TEN-01).
      const otherTenant = await franchise();
      for (const [path, planId, fileId] of [
        [tenantId, fixture.approvedId, fixture.approvedFile],
        [tenantId, fixture.draftId, fixture.approvedFile],
        [otherTenant, fixture.draftId, fixture.draftFile],
      ] as const) {
        expect(
          await problemOf(
            downloadTeachOutPlanDocument(api.writer, storage, {
              caller: await callerOf(directorB),
              tenantId: path,
              planId,
              fileId,
              route: ROUTE,
              enabled: true,
            }),
          ),
        ).toMatchObject({ status: 404 });
      }
      expect(await auditedReads(fixture.approvedFile)).toEqual([]);
    });

    it('serves submitted funding evidence to HQ finance only, and never a decided check', async () => {
      const tenantId = await franchise();
      const fixture = await plans(tenantId);
      await downloadFundingEvidence(api.writer, storage, {
        caller: await callerOf(financeA),
        tenantId,
        planId: fixture.approvedId,
        checkId: fixture.checkId,
        fileId: fixture.fundingFile,
        route: ROUTE,
        enabled: true,
      });
      expect(await auditedReads(fixture.fundingFile)).toMatchObject([
        {
          actor_id: financeA.personId,
          details: {
            purpose: 'franchise.teach_out_funding',
            case_type: 'franchise.funding_check',
            case_id: fixture.checkId,
          },
        },
      ]);
      // A director is not a funding checker: the purpose's code is checked
      // on the file's tenant even past the case rules (the route's guard
      // answers 403 before; this is the files module's own wall).
      expect(
        await problemOf(
          downloadFundingEvidence(api.writer, storage, {
            caller: await callerOf(directorB),
            tenantId,
            planId: fixture.approvedId,
            checkId: fixture.checkId,
            fileId: fixture.fundingFile,
            route: ROUTE,
            enabled: true,
          }),
        ),
      ).toMatchObject({ status: 404 });
      // A decided check, a submission of a closed plan, and the check under
      // another franchise's path (TEN-01).
      const otherTenant = await franchise();
      for (const [path, planId, checkId, fileId] of [
        [tenantId, fixture.approvedId, fixture.decidedId, fixture.decidedFile],
        [tenantId, fixture.closedId, fixture.closedCheckId, fixture.closedFundingFile],
        [otherTenant, fixture.approvedId, fixture.checkId, fixture.fundingFile],
      ] as const) {
        expect(
          await problemOf(
            downloadFundingEvidence(api.writer, storage, {
              caller: await callerOf(financeA),
              tenantId: path,
              planId,
              checkId,
              fileId,
              route: ROUTE,
              enabled: true,
            }),
          ),
        ).toMatchObject({ status: 404 });
      }
      expect(await auditedReads(fixture.closedFundingFile)).toEqual([]);
    });

    it('never serves funding evidence to its submitter', async () => {
      const tenantId = await franchise();
      const fixture = await plans(tenantId, financeA);
      expect(
        await problemOf(
          downloadFundingEvidence(api.writer, storage, {
            caller: await callerOf(financeA),
            tenantId,
            planId: fixture.approvedId,
            checkId: fixture.checkId,
            fileId: fixture.fundingFile,
            route: ROUTE,
            enabled: true,
          }),
        ),
      ).toEqual({ status: 403, code: 'franchise.reviewer_is_preparer' });
    });
  });

  describe('onboarding evidence of an activation (FMS-07, OPS-05)', () => {
    async function entries(tenantId: string, recorder: string) {
      const taskFile = await uploadedFile(tenantId, 'franchise.onboarding_evidence', recorder);
      const staffFile = await uploadedFile(tenantId, 'franchise.staff_check', operator.personId);
      await asTableOwner(
        ['franchise.onboarding_tasks', 'franchise.staff_checks'],
        async (client) => {
          await client.query(
            `INSERT INTO franchise.onboarding_tasks (tenant_id, code, status, evidence_file_id,
             recorded_by)
           VALUES ($1, 'refund_rules', 'done', $2, $3)`,
            [tenantId, taskFile, recorder],
          );
          await client.query(
            `INSERT INTO franchise.staff_checks (tenant_id, membership_id, kind, outcome, checked_on,
             evidence_file_id, recorded_by)
           VALUES ($1, $2, 'training', 'passed', '2026-12-01', $3, $4)`,
            [tenantId, randomUUID(), staffFile, operator.personId],
          );
        },
      );
      return { taskFile, staffFile };
    }

    /** directorC asks for the activation; the rest of the onboarding is a fixture. */
    async function activationRequested(tenantId: string): Promise<void> {
      await lifecycleReadyFor(DB, tenantId);
      const body = { reasonCode: 'go_live_approved' };
      await requestActivation(
        api.writer,
        await write(directorC, tenantId, 'POST /v1/franchises/:tenantId/activate', body),
        body,
      );
    }

    function download(person: EvidenceCaller, tenantId: string, fileId: string) {
      return downloadOnboardingEvidence(api.writer, storage, {
        caller: person,
        tenantId,
        fileId,
        route: ROUTE,
        enabled: true,
      });
    }

    it('serves checklist and staff-check evidence of a requested activation to its second person', async () => {
      const tenantId = await franchise('onboarding');
      const { taskFile, staffFile } = await entries(tenantId, directorA.personId);
      await activationRequested(tenantId);
      for (const fileId of [taskFile, staffFile]) {
        await download(await callerOf(directorB), tenantId, fileId);
      }
      expect(await auditedReads(staffFile)).toMatchObject([
        {
          tenant_id: tenantId,
          details: {
            purpose: 'franchise.staff_check',
            case_type: 'franchise.activation',
            case_id: tenantId,
          },
        },
      ]);
      // Whoever prepared part of the onboarding, and the requester, never.
      for (const person of [directorA, directorC]) {
        expect(await problemOf(download(await callerOf(person), tenantId, staffFile))).toEqual({
          status: 403,
          code: 'franchise.reviewer_is_preparer',
        });
      }
    });

    it('serves nothing before a request, outside onboarding, for another tenant or without the code', async () => {
      const unrequested = await franchise('onboarding');
      const early = await entries(unrequested, randomUUID());
      const notOnboarding = await franchise();
      const closed = await entries(notOnboarding, randomUUID());
      const tenantId = await franchise('onboarding');
      const { taskFile } = await entries(tenantId, randomUUID());
      await activationRequested(tenantId);
      for (const [path, fileId] of [
        [unrequested, early.taskFile],
        [notOnboarding, closed.taskFile],
        // Another franchise's file under this franchise's path (TEN-01).
        [tenantId, closed.taskFile],
      ] as const) {
        expect(await problemOf(download(await callerOf(directorB), path, fileId))).toMatchObject({
          status: 404,
        });
      }
      // The files module's wall alone: a staff administrator with the
      // tenant in scope but no reviewing code, and a tenant outside the
      // caller's scope, both get 404.
      const staffAdmin = await callerOf(operator);
      expect(
        await problemOf(
          issueReviewerDownload(api.writer, storage, {
            caller: staffAdmin,
            tenantId,
            fileId: taskFile,
            purpose: 'franchise.onboarding_evidence',
            reviewCase: { type: 'franchise.activation', id: tenantId },
            route: ROUTE,
            enabled: true,
          }),
        ),
      ).toMatchObject({ status: 404 });
      const director = await callerOf(directorB);
      expect(
        await problemOf(
          issueReviewerDownload(api.writer, storage, {
            caller: { ...director, tenantIds: [HQ_TENANT_ID] },
            tenantId,
            fileId: taskFile,
            purpose: 'franchise.onboarding_evidence',
            reviewCase: { type: 'franchise.activation', id: tenantId },
            route: ROUTE,
            enabled: true,
          }),
        ),
      ).toMatchObject({ status: 404 });
      for (const fileId of [early.taskFile, closed.taskFile, taskFile]) {
        expect(await auditedReads(fileId)).toEqual([]);
      }
    });

    it('never serves a pending or infected file', async () => {
      const tenantId = await franchise('onboarding');
      const director = await callerOf(directorB);
      for (const state of ['pending', 'infected'] as const) {
        const fileId = await uploadedFile(
          tenantId,
          'franchise.onboarding_evidence',
          directorA.personId,
          state,
        );
        expect(
          await problemOf(
            issueReviewerDownload(api.writer, storage, {
              caller: director,
              tenantId,
              fileId,
              purpose: 'franchise.onboarding_evidence',
              reviewCase: { type: 'franchise.activation', id: tenantId },
              route: ROUTE,
              enabled: true,
            }),
          ),
        ).toEqual({ status: 409, code: 'files.not_available' });
        expect(await auditedReads(fileId)).toEqual([]);
      }
    });

    it('gives a reviewer no way to change or delete the file', async () => {
      const tenantId = await franchise('onboarding');
      const { taskFile } = await entries(tenantId, directorA.personId);
      const director = await callerOf(directorB);
      const context = staffContext(director.personId, director.tenantIds);
      for (const statement of [
        sql`DELETE FROM core.files WHERE tenant_id = ${tenantId}::uuid AND id = ${taskFile}::uuid`,
        sql`UPDATE core.files SET s3_version_id = 'example-version-2'
             WHERE tenant_id = ${tenantId}::uuid AND id = ${taskFile}::uuid`,
      ]) {
        await expect(
          withTransactionContext(api.writer, context, (tx) => tx.execute(statement)),
        ).rejects.toThrow();
      }
    });
  });
});
