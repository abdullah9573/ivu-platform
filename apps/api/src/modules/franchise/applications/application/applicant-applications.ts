import {
  ConflictException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type {
  AttachApplicationDocumentRequest,
  CreateFranchiseApplicationRequest,
  FranchiseApplication,
  FranchiseApplicationStatus,
  FranchiseApplicationSummary,
  UpdateFranchiseApplicationRequest,
} from '@ivu/contracts';
import {
  FRANCHISE_APPLICATION_LOCK_CLASS,
  HQ_TENANT_ID,
  executeIdempotent,
  personKeyId,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import { readFileFacts } from '../../../files/index.js';
import {
  PHASE_ONE_MODELS,
  missingForSubmission,
  ownerListProblem,
  proposedTypeOf,
} from '../domain/application-rules.js';
import {
  deleteDocument,
  insertApplication,
  insertDocument,
  listApplications,
  readApplication,
  readDocuments,
  readOwners,
  replaceOwners,
  setApplicationStatus,
  updateDraft,
  type ApplicationRow,
} from '../infrastructure/application-store.js';
import { applicantView, auditApplication, mapped, toSummary } from './application-common.js';

// The applicant's side of a franchise application (Milestone 1 task 19;
// FMS-04 "application forms", FMS-05; SRS §27 POST /v1/franchise-applications;
// milestone Decisions 13 and 17; decision log 2026-12-22).
//
// The applicant has no tenant scope: every transaction carries only their
// person id, and the rows live on the HQ tenant with the applicant as their
// owner (self scope, data model 2.19.5). Anyone else's application is
// invisible, so it answers 404 (data model 4.3). The draft lives only on the
// server (Decisions 17). Contact details are not copied: the applicant is
// the signed-in person (data minimisation). Owners' names are encrypted
// under the application's own data key before they reach the database (D14).
//
// Documents are files the applicant uploaded through /v1/me/files (task 6's
// checks, malware scan included). The file facts are read in a transaction
// of the files module and the franchise rows written in one of this module
// (D9: never two module schemas in one transaction); `available` and
// `rejected` are final, so what was read stays true. A submission needs
// every attached file `available`.

/** The signed-in applicant (the controller checked the applicant client). */
export interface ApplicantCaller {
  readonly personId: string;
}

/** What every applicant write needs from the request, all from the server side. */
export interface ApplicantWrite {
  readonly caller: ApplicantCaller;
  readonly idempotency: IdempotencyRequest;
}

/** A write's outcome and the application as it now stands. */
export interface ApplicantOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly application: FranchiseApplication;
}

function selfContext(caller: ApplicantCaller): TransactionContext {
  return { tenantIds: [], personId: caller.personId, scopeAll: false };
}

function modelOpen(model: CreateFranchiseApplicationRequest['franchiseModel']): void {
  if (!PHASE_ONE_MODELS.includes(model)) {
    throw new UnprocessableEntityException({ code: 'franchise.model_not_open' });
  }
}

/** The caller's own application, or 404. */
async function ownApplication(
  tx: ContextTransaction,
  caller: ApplicantCaller,
  applicationId: string,
  lock = false,
): Promise<ApplicationRow> {
  const row = await readApplication(tx, HQ_TENANT_ID, applicationId, lock);
  if (row === undefined || row.applicantPersonId !== caller.personId) {
    throw new NotFoundException();
  }
  return row;
}

/** Reads the caller's own application (writer after a write, reader otherwise). */
export async function readOwnApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicantCaller,
  applicationId: string,
): Promise<FranchiseApplication> {
  return withTransactionContext(db, selfContext(caller), async (tx) =>
    applicantView(tx, keyStore, await ownApplication(tx, caller, applicationId), caller.personId),
  );
}

/** One page of the caller's own applications, oldest first (`limit + 1` rows read). */
export async function listOwnApplications(
  db: Database,
  caller: ApplicantCaller,
  query: {
    readonly limit: number;
    readonly afterId?: string;
    readonly status?: FranchiseApplicationStatus;
  },
): Promise<FranchiseApplicationSummary[]> {
  const rows = await withTransactionContext(db, selfContext(caller), (tx) =>
    listApplications(tx, {
      tenantId: HQ_TENANT_ID,
      applicantPersonId: caller.personId,
      limit: query.limit + 1,
      ...(query.afterId === undefined ? {} : { afterId: query.afterId }),
      ...(query.status === undefined ? {} : { status: query.status }),
    }),
  );
  return rows.map(toSummary);
}

async function respond(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicantCaller,
  outcome: IdempotentOutcome<string>,
): Promise<ApplicantOutcome> {
  const applicationId = outcome.result.resourceId;
  if (applicationId === null) throw new Error('franchise.result_invalid');
  return {
    outcome,
    application: await readOwnApplication(db, keyStore, caller, applicationId),
  };
}

/** New applications one person may start in 30 days, withdrawn ones included (abuse limit). */
export const APPLICATIONS_PER_30_DAYS = 5;

/** The caller's open application (if any) and how many they started in 30 days. */
async function applicationLoad(
  tx: ContextTransaction,
  caller: ApplicantCaller,
): Promise<{ readonly open: boolean; readonly recent: number }> {
  const result = await tx.execute<{ open: boolean; recent: number }>(
    sql`SELECT bool_or(a.status IN ('draft', 'submitted', 'due_diligence')) IS TRUE AS open,
               count(*) FILTER (WHERE a.created_at > now() - interval '30 days')::int AS recent
          FROM franchise.applications a
         WHERE a.tenant_id = ${HQ_TENANT_ID}::uuid
           AND a.applicant_person_id = ${caller.personId}::uuid`,
  );
  return { open: result.rows[0]?.open === true, recent: result.rows[0]?.recent ?? 0 };
}

/**
 * Starts a draft (POST /v1/franchise-applications): one open application per
 * applicant and at most APPLICATIONS_PER_30_DAYS in 30 days, counted under
 * the person's advisory lock (key 10). The owners' data key is made only
 * when a new draft can follow, so refused requests and replays make none.
 */
export async function createApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  body: CreateFranchiseApplicationRequest,
): Promise<ApplicantOutcome> {
  modelOpen(body.franchiseModel);
  const { caller } = write;
  const before = await withTransactionContext(db, selfContext(caller), async (tx) => {
    const load = await applicationLoad(tx, caller);
    // A stored key means a replay; an unknown country a refusal: neither
    // makes a data key (security review of task 19, API4). Both tables are
    // this module's or shared reference data (D9).
    const checked = await tx.execute<{ replay: boolean; country: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM franchise.idempotency_keys k
                          WHERE k.tenant_id = ${HQ_TENANT_ID}::uuid
                            AND k.principal_id = ${caller.personId}::uuid
                            AND k.key = ${write.idempotency.key}) AS replay,
                 EXISTS (SELECT 1 FROM ref.countries c WHERE c.code = ${body.countryCode}) AS country`,
    );
    return {
      ...load,
      replay: checked.rows[0]?.replay === true,
      country: checked.rows[0]?.country === true,
    };
  });
  if (!before.replay && !before.country) {
    throw new UnprocessableEntityException({ code: 'franchise.country_unknown' });
  }
  // No key when the request can only be a replay or a refusal.
  const dekId =
    before.replay || before.open || before.recent >= APPLICATIONS_PER_30_DAYS
      ? null
      : await keyStore.createDataKey();
  const outcome = await mapped(
    () =>
      executeIdempotent(
        db,
        selfContext(caller),
        { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
        async (tx) => {
          await tx.execute(
            sql`SELECT pg_catalog.pg_advisory_xact_lock(${FRANCHISE_APPLICATION_LOCK_CLASS}::int,
                  pg_catalog.hashtext(${caller.personId}))`,
          );
          const load = await applicationLoad(tx, caller);
          if (load.open) throw new ConflictException({ code: 'franchise.application_open_exists' });
          if (load.recent >= APPLICATIONS_PER_30_DAYS) {
            throw new HttpException(
              { code: 'franchise.application_limit' },
              HttpStatus.TOO_MANY_REQUESTS,
            );
          }
          // The state changed since the first read: the client retries.
          if (dekId === null) throw new ConflictException({ code: 'franchise.retry' });
          const id = await insertApplication(tx, {
            tenantId: HQ_TENANT_ID,
            applicantPersonId: caller.personId,
            proposedParentTenantId: HQ_TENANT_ID,
            proposedType: proposedTypeOf(body.franchiseModel),
            franchiseModel: body.franchiseModel,
            legalEntityName: body.legalEntityName,
            registrationNumber: body.registrationNumber ?? null,
            countryCode: body.countryCode,
            city: body.city ?? null,
            dekId,
          });
          await auditApplication(tx, {
            tenantId: HQ_TENANT_ID,
            personId: caller.personId,
            action: 'franchise.application.created',
            applicationId: id,
            route: write.idempotency.route,
          });
          return {
            result: { statusCode: 201, resourceType: 'franchise.application', resourceId: id },
            value: id,
          };
        },
        { keySchema: 'franchise' },
      ),
    'franchise.application_open_exists',
  );
  return respond(db, keyStore, caller, outcome);
}

/** Changes a draft; `owners` replaces the whole owner list (names encrypted first). */
export async function updateOwnDraft(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  body: UpdateFranchiseApplicationRequest,
): Promise<ApplicantOutcome> {
  const { caller } = write;
  if (body.franchiseModel !== undefined) modelOpen(body.franchiseModel);
  if (body.owners !== undefined) {
    const problem = ownerListProblem(body.owners);
    if (problem !== null) throw new UnprocessableEntityException({ code: problem });
  }
  // The application's data key, to encrypt the names before the write.
  const current = await withTransactionContext(db, selfContext(caller), (tx) =>
    ownApplication(tx, caller, applicationId),
  );
  const owners =
    body.owners === undefined
      ? undefined
      : await Promise.all(
          body.owners.map(async (owner) => ({
            fullNameEnc: (
              await keyStore.encrypt(
                personKeyId(current.dekId),
                Buffer.from(owner.fullName, 'utf8'),
              )
            ).bytes,
            ownershipBasisPoints: owner.ownershipBasisPoints,
            isApplicant: owner.isApplicant,
          })),
        );
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      selfContext(caller),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        const row = await ownApplication(tx, caller, applicationId, true);
        if (row.status !== 'draft') {
          throw new ConflictException({ code: 'franchise.application_not_editable' });
        }
        await updateDraft(tx, HQ_TENANT_ID, applicationId, {
          ...(body.legalEntityName === undefined ? {} : { legalEntityName: body.legalEntityName }),
          ...(body.registrationNumber === undefined
            ? {}
            : { registrationNumber: body.registrationNumber }),
          ...(body.countryCode === undefined ? {} : { countryCode: body.countryCode }),
          ...(body.city === undefined ? {} : { city: body.city }),
          ...(body.franchiseModel === undefined
            ? {}
            : {
                franchiseModel: body.franchiseModel,
                proposedType: proposedTypeOf(body.franchiseModel),
              }),
        });
        if (owners !== undefined) await replaceOwners(tx, HQ_TENANT_ID, applicationId, owners);
        await auditApplication(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action: 'franchise.application.updated',
          applicationId,
          route: write.idempotency.route,
        });
        return {
          result: {
            statusCode: 200,
            resourceType: 'franchise.application',
            resourceId: applicationId,
          },
          value: applicationId,
        };
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, keyStore, caller, outcome);
}

/**
 * Attaches one of the caller's own uploads to their draft. The file must be
 * theirs, of purpose `franchise.application`, and not rejected by its checks
 * (a file still being checked may be attached; submission waits for it).
 */
export async function attachDocument(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  body: AttachApplicationDocumentRequest,
): Promise<ApplicantOutcome> {
  const { caller } = write;
  const facts = await readFileFacts(db, selfContext(caller), HQ_TENANT_ID, [body.fileId]);
  const file = facts.get(body.fileId);
  if (
    file === undefined ||
    file.uploadedBy !== caller.personId ||
    file.purpose !== 'franchise.application'
  ) {
    throw new UnprocessableEntityException({ code: 'franchise.document_file_invalid' });
  }
  if (file.status === 'rejected') {
    throw new UnprocessableEntityException({ code: 'franchise.document_file_rejected' });
  }
  const outcome = await mapped(
    () =>
      executeIdempotent(
        db,
        selfContext(caller),
        { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
        async (tx) => {
          const row = await ownApplication(tx, caller, applicationId);
          if (row.status !== 'draft') {
            throw new ConflictException({ code: 'franchise.application_not_editable' });
          }
          await insertDocument(tx, {
            tenantId: HQ_TENANT_ID,
            applicationId,
            kind: body.kind,
            fileId: body.fileId,
            attachedBy: caller.personId,
          });
          await auditApplication(tx, {
            tenantId: HQ_TENANT_ID,
            personId: caller.personId,
            action: 'franchise.application.document_attached',
            applicationId,
            route: write.idempotency.route,
          });
          return {
            result: {
              statusCode: 201,
              resourceType: 'franchise.application',
              resourceId: applicationId,
            },
            value: applicationId,
          };
        },
        { keySchema: 'franchise' },
      ),
    'franchise.document_already_attached',
  );
  return respond(db, keyStore, caller, outcome);
}

/** Removes a document from the caller's draft (404 for a document that is not there). */
export async function detachDocument(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  documentId: string,
): Promise<ApplicantOutcome> {
  const { caller } = write;
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      selfContext(caller),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        const row = await ownApplication(tx, caller, applicationId);
        if (row.status !== 'draft') {
          throw new ConflictException({ code: 'franchise.application_not_editable' });
        }
        if (!(await deleteDocument(tx, HQ_TENANT_ID, applicationId, documentId))) {
          throw new NotFoundException();
        }
        await auditApplication(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action: 'franchise.application.document_detached',
          applicationId,
          route: write.idempotency.route,
        });
        return {
          result: {
            statusCode: 200,
            resourceType: 'franchise.application',
            resourceId: applicationId,
          },
          value: applicationId,
        };
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, keyStore, caller, outcome);
}

/**
 * Submits a complete draft (FMS-05): the company details, the owners, every
 * required kind of document, and every attached file checked and `available`
 * (task 6: size, hash, type, malware scan). The file facts are read first,
 * then the submission re-reads the attached files under the row lock and
 * refuses if they changed in between.
 */
export async function submitApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
): Promise<ApplicantOutcome> {
  const { caller } = write;
  const draft = await withTransactionContext(db, selfContext(caller), async (tx) => {
    const row = await ownApplication(tx, caller, applicationId);
    return { row, documents: await readDocuments(tx, HQ_TENANT_ID, applicationId) };
  });
  // A replay or a submitted application goes straight to the idempotent
  // step, which answers from the stored key or refuses the transition.
  const checkedFiles = new Set(draft.documents.map((document) => document.fileId));
  if (draft.row.status === 'draft') {
    const owners = await withTransactionContext(db, selfContext(caller), (tx) =>
      readOwners(tx, HQ_TENANT_ID, applicationId),
    );
    const missing = missingForSubmission({
      registrationNumber: draft.row.registrationNumber,
      city: draft.row.city,
      owners,
      documentKinds: draft.documents.map((document) => document.kind),
    });
    if (missing.length > 0) {
      throw new UnprocessableEntityException({
        code: 'franchise.application_incomplete',
        missing,
      });
    }
    const facts = await readFileFacts(db, selfContext(caller), HQ_TENANT_ID, [...checkedFiles]);
    for (const fileId of checkedFiles) {
      const file = facts.get(fileId);
      if (
        file === undefined ||
        file.status !== 'available' ||
        file.uploadedBy !== caller.personId
      ) {
        throw new ConflictException({ code: 'franchise.documents_not_checked' });
      }
    }
  }
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      selfContext(caller),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        await ownApplication(tx, caller, applicationId, true);
        const documents = await readDocuments(tx, HQ_TENANT_ID, applicationId);
        const now = new Set(documents.map((document) => document.fileId));
        if (now.size !== checkedFiles.size || [...now].some((id) => !checkedFiles.has(id))) {
          throw new ConflictException({ code: 'franchise.documents_changed' });
        }
        await setApplicationStatus(tx, HQ_TENANT_ID, applicationId, { to: 'submitted' });
        await auditApplication(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action: 'franchise.application.submitted',
          applicationId,
          route: write.idempotency.route,
        });
        return {
          result: {
            statusCode: 200,
            resourceType: 'franchise.application',
            resourceId: applicationId,
          },
          value: applicationId,
        };
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, keyStore, caller, outcome);
}

/** Withdraws the caller's own application before a decision. */
export async function withdrawApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
): Promise<ApplicantOutcome> {
  const { caller } = write;
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      selfContext(caller),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        await ownApplication(tx, caller, applicationId, true);
        await setApplicationStatus(tx, HQ_TENANT_ID, applicationId, { to: 'withdrawn' });
        await auditApplication(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action: 'franchise.application.withdrawn',
          applicationId,
          route: write.idempotency.route,
        });
        return {
          result: {
            statusCode: 200,
            resourceType: 'franchise.application',
            resourceId: applicationId,
          },
          value: applicationId,
        };
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, keyStore, caller, outcome);
}
