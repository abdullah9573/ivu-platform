import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  AgreementVersion,
  ApproveAgreementVersionRequest,
  CreateAgreementVersionRequest,
  FranchiseAgreement,
  GrantTerritoryRightRequest,
  RecordSignedEvidenceRequest,
  UpdateAgreementVersionRequest,
  WithdrawAgreementVersionRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { readFileFacts } from '../../../files/index.js';
import {
  REQUIRED_APPROVALS,
  approvalBlocker,
  defaultRightPeriod,
  termsProblem,
} from '../domain/agreement-rules.js';
import { ESignatureError, type ESignatureProvider } from '../domain/e-signature.js';
import {
  approvedApplicationOf,
  deleteRight,
  insertAgreement,
  insertApproval,
  insertRight,
  insertVersion,
  listVersions,
  markAgreementSigned,
  markVersionSigned,
  markVersionWithdrawn,
  readAgreement,
  readApprovals,
  readContributors,
  readPrograms,
  readRights,
  readServices,
  readVersion,
  replacePrograms,
  replaceServices,
  setEvidence,
  updateVersionTerms,
  type VersionRow,
} from '../infrastructure/agreement-store.js';

// Franchise agreements, franchise types and territory rights (Milestone 1
// task 20; FMS-02, FMS-03, FMS-06; milestone Q-19; decision log 2026-12-22).
//
// HQ staff act in their own tenant scope on app_api: it holds HQ and, by
// the franchise_director role's inheritance, every franchise below it. The
// route rule (`franchise.agreement.approve` on the tenant in the path)
// decides who may act; the database decides what may change: only callers
// whose scope holds HQ write, a version changes only while it is a draft
// without signed evidence and without approvals, its signed evidence only
// before the first approval, two different people approve the reviewed
// document, and the version is signed with the second approval in the same
// transaction. A signed or withdrawn version never changes again.
// Territory rights are checked for exclusive overlaps by a definer under
// advisory lock key 15 (FMS-03).

/** The signed-in HQ staff member and their server-side scope. */
export interface AgreementCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What every write needs from the request, all from the server side. */
export interface AgreementWrite {
  readonly caller: AgreementCaller;
  readonly tenantId: string;
  readonly idempotency: IdempotencyRequest;
}

/** A write's outcome and the version as it now stands. */
export interface VersionOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly version: AgreementVersion;
}

/** Database refusals with their HTTP status; the code is the message's own `franchise.<code>`. */
const REFUSALS: Readonly<Record<string, 403 | 409 | 422>> = {
  'franchise.permission_denied': 403,
  'franchise.approver_is_preparer': 403,
  'franchise.agreement_version_signed': 409,
  'franchise.agreement_version_locked': 409,
  'franchise.agreement_version_withdrawn': 409,
  'franchise.agreement_transition_invalid': 409,
  'franchise.agreement_ended': 409,
  'franchise.agreement_version_start': 409,
  'franchise.agreement_approvals_missing': 409,
  'franchise.agreement_evidence_missing': 409,
  'franchise.agreement_incomplete': 409,
  'franchise.version_conflict': 409,
  'franchise.territory_conflict': 409,
  // Signing after go-live (Milestone 1 task 50, migration 20261228900200):
  // a term extension needs the renewal decision and a funded teach-out.
  'franchise.renewal_decision_missing': 409,
  'franchise.teach_out_unfunded': 409,
  'franchise.renewal_terms_fixed': 409,
  'franchise.renewal_version_invalid': 422,
  'franchise.agreement_application_invalid': 422,
  'franchise.agreement_too_many_parts': 422,
  'franchise.service_not_permitted': 422,
  'franchise.territory_right_outside_term': 422,
  'franchise.territory_unknown': 422,
  'franchise.centre_not_permitted': 422,
  'franchise.centre_request_start': 422,
};

/** SQLSTATEs: unique violation, exclusion violation, foreign key violation. */
const UNIQUE_VIOLATION = '23505';
const EXCLUSION_VIOLATION = '23P01';
const FOREIGN_KEY_VIOLATION = '23503';

function databaseFailure(error: unknown): { state: string; code: string | undefined } | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const state = (current as { code?: unknown }).code;
    if (typeof state === 'string' && /^[0-9A-Z]{5}$/.test(state)) {
      return { state, code: /^(franchise\.[a-z_]+):/.exec(current.message)?.[1] };
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * Turns a refusal into a fixed problem: a database message, which may name
 * values, never reaches the client. `uniqueCode` names what a unique
 * violation means on this route. Anything else is returned unchanged (500).
 */
export function agreementProblem(error: unknown, uniqueCode?: string): unknown {
  if (error instanceof HttpException) return error;
  if (error instanceof ESignatureError) {
    return new ServiceUnavailableException({ code: error.code });
  }
  const failure = databaseFailure(error);
  if (failure === undefined) return error;
  const status = failure.code === undefined ? undefined : REFUSALS[failure.code];
  if (status === 403) return new ForbiddenException({ code: failure.code });
  if (status === 409) return new ConflictException({ code: failure.code });
  if (status === 422) return new UnprocessableEntityException({ code: failure.code });
  // The overlap trigger raises its own code (mapped above); this covers an
  // exclusion violation without one, as a fallback (FMS-03).
  if (failure.state === EXCLUSION_VIOLATION) {
    return new ConflictException({ code: 'franchise.territory_conflict' });
  }
  if (failure.state === FOREIGN_KEY_VIOLATION) {
    return new UnprocessableEntityException({ code: 'franchise.territory_unknown' });
  }
  if (failure.state === UNIQUE_VIOLATION && uniqueCode !== undefined) {
    return new ConflictException({ code: uniqueCode });
  }
  return error;
}

async function mapped<T>(work: () => Promise<T>, uniqueCode?: string): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw agreementProblem(error, uniqueCode);
  }
}

/**
 * The caller's own scope, which must hold HQ and the franchise; anyone else
 * gets 404 (an object outside the caller's scope is not found, TEN-01).
 */
function agreementContext(caller: AgreementCaller, tenantId: string): TransactionContext {
  if (
    tenantId === HQ_TENANT_ID ||
    !caller.tenantIds.includes(HQ_TENANT_ID) ||
    !caller.tenantIds.includes(tenantId)
  ) {
    throw new NotFoundException();
  }
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** The audit event of one agreement step: ids and codes only (D12). */
function auditAgreement(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly personId: string;
    readonly action: string;
    readonly versionId: string;
    readonly route: string;
    readonly reasonCode?: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  return writeAuditEvent(tx, {
    tenantId: input.tenantId,
    occurredAt: new Date(),
    // Approvals and signing are admin decisions; drafting is API activity.
    category:
      input.action.endsWith('.approved') || input.action.endsWith('.signed')
        ? 'admin'
        : 'api_activity',
    action: input.action,
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: input.personId },
    target: {
      type: 'franchise.agreement_version',
      id: input.versionId,
      tenantId: input.tenantId,
    },
    route: input.route.replace(/^[A-Z]+ /, ''),
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

function iso(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}

async function versionView(tx: ContextTransaction, row: VersionRow): Promise<AgreementVersion> {
  const [programs, services, rights, approvals] = [
    await readPrograms(tx, row.tenantId, row.id),
    await readServices(tx, row.tenantId, row.id),
    await readRights(tx, row.tenantId, row.id),
    await readApprovals(tx, row.tenantId, row.id),
  ];
  return {
    id: row.id,
    agreementId: row.agreementId,
    versionNo: row.versionNo,
    status: row.status,
    franchiseType: row.franchiseType,
    effectiveFrom: row.effectiveFrom,
    expiresOn: row.expiresOn,
    renewalNoticeDays: row.renewalNoticeDays,
    renewalNoticeOn: row.renewalNoticeOn,
    subFranchisingAllowed: row.subFranchisingAllowed,
    preparedBy: row.preparedBy,
    programs,
    services,
    territoryRights: rights.map((right) => ({
      id: right.id,
      territoryId: right.territoryId,
      countryCode: right.countryCode,
      areaCode: right.areaCode,
      exclusivity: right.exclusivity,
      onlineRecruitmentRule: right.onlineRecruitmentRule,
      validFrom: iso(right.validFromMs),
      validTo: iso(right.validToMs),
    })),
    signedEvidence:
      row.signedFileId === null ||
      row.signatureProvider === null ||
      row.signatureReference === null ||
      row.evidenceRecordedBy === null ||
      row.evidenceRecordedAtMs === null
        ? null
        : {
            fileId: row.signedFileId,
            provider: row.signatureProvider,
            reference: row.signatureReference,
            recordedBy: row.evidenceRecordedBy,
            recordedAt: iso(row.evidenceRecordedAtMs),
          },
    approvals: approvals.map((approval) => ({
      approverPersonId: approval.approverPersonId,
      signedFileId: approval.signedFileId,
      reasonCode: approval.reasonCode,
      approvedAt: iso(approval.approvedAtMs),
    })),
    signedAt: row.signedAtMs === null ? null : iso(row.signedAtMs),
    rowVersion: row.rowVersion,
    createdAt: iso(row.createdAtMs),
    updatedAt: iso(row.updatedAtMs),
  };
}

async function visibleVersion(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
  lock = false,
): Promise<VersionRow> {
  const row = await readVersion(tx, tenantId, versionId, lock);
  if (row === undefined) throw new NotFoundException();
  return row;
}

/** The franchise's agreement with its versions, newest first, or 404. */
export async function readFranchiseAgreement(
  db: Database,
  caller: AgreementCaller,
  tenantId: string,
): Promise<FranchiseAgreement> {
  return withTransactionContext(db, agreementContext(caller, tenantId), async (tx) => {
    const agreement = await readAgreement(tx, tenantId);
    if (agreement === undefined) throw new NotFoundException();
    const versions = await listVersions(tx, tenantId, agreement.id);
    return {
      id: agreement.id,
      tenantId,
      applicationId: agreement.applicationId,
      status: agreement.status,
      versions: versions.map((version) => ({
        id: version.id,
        versionNo: version.versionNo,
        status: version.status,
        franchiseType: version.franchiseType,
        effectiveFrom: version.effectiveFrom,
        expiresOn: version.expiresOn,
        renewalNoticeOn: version.renewalNoticeOn,
        signedAt: version.signedAtMs === null ? null : iso(version.signedAtMs),
      })),
      createdAt: iso(agreement.createdAtMs),
    };
  });
}

/** One version with its programs, services, rights, evidence and approvals, or 404. */
export async function readAgreementVersion(
  db: Database,
  caller: AgreementCaller,
  tenantId: string,
  versionId: string,
): Promise<AgreementVersion> {
  return withTransactionContext(db, agreementContext(caller, tenantId), async (tx) =>
    versionView(tx, await visibleVersion(tx, tenantId, versionId)),
  );
}

async function respond(
  db: Database,
  write: AgreementWrite,
  outcome: IdempotentOutcome<string>,
): Promise<VersionOutcome> {
  const versionId = outcome.result.resourceId;
  if (versionId === null) throw new Error('franchise.result_invalid');
  return {
    outcome,
    version: await readAgreementVersion(db, write.caller, write.tenantId, versionId),
  };
}

function written(versionId: string, statusCode = 200) {
  return {
    result: { statusCode, resourceType: 'franchise.agreement_version', resourceId: versionId },
    value: versionId,
  };
}

/**
 * Every program named exists in the curriculum (kind R reference data, read
 * in a transaction of its own, D9); 422 otherwise.
 */
async function assertProgramsExist(
  db: Database,
  context: TransactionContext,
  programIds: readonly string[],
): Promise<void> {
  if (programIds.length === 0) return;
  const found = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM curriculum.programs p
           WHERE p.id = ANY (${`{${programIds.join(',')}}`}::uuid[])`,
    );
    return result.rows[0]?.count ?? 0;
  });
  if (found !== new Set(programIds).size) {
    throw new UnprocessableEntityException({ code: 'franchise.program_unknown' });
  }
}

function assertTerms(terms: Parameters<typeof termsProblem>[0]): void {
  const problem = termsProblem(terms);
  if (problem !== null) throw new UnprocessableEntityException({ code: problem });
}

/**
 * Starts a draft version: the agreement is created with the first one, from
 * the approved application the franchise tenant came from (FMS-05). One
 * draft at a time.
 */
export async function createAgreementVersion(
  db: Database,
  write: AgreementWrite,
  body: CreateAgreementVersionRequest,
): Promise<VersionOutcome> {
  const { caller, tenantId } = write;
  const context = agreementContext(caller, tenantId);
  assertTerms(body);
  await assertProgramsExist(
    db,
    context,
    body.programs.map((program) => program.programId),
  );
  const outcome = await mapped(
    () =>
      executeIdempotent(
        db,
        context,
        { ...write.idempotency, tenantId, principalId: caller.personId },
        async (tx) => {
          let agreement = await readAgreement(tx, tenantId, true);
          if (agreement === undefined) {
            const applicationId = await approvedApplicationOf(tx, HQ_TENANT_ID, tenantId);
            if (applicationId === undefined) {
              throw new UnprocessableEntityException({
                code: 'franchise.agreement_application_invalid',
              });
            }
            await insertAgreement(tx, { tenantId, applicationId, createdBy: caller.personId });
            agreement = (await readAgreement(tx, tenantId, true))!;
          }
          const versionId = await insertVersion(tx, {
            tenantId,
            agreementId: agreement.id,
            franchiseType: body.franchiseType,
            effectiveFrom: body.effectiveFrom,
            expiresOn: body.expiresOn,
            renewalNoticeDays: body.renewalNoticeDays,
            preparedBy: caller.personId,
          });
          await replacePrograms(
            tx,
            tenantId,
            versionId,
            body.programs.map((program) => ({
              programId: program.programId,
              capacity: program.capacity ?? null,
            })),
          );
          await replaceServices(tx, tenantId, versionId, body.services);
          await auditAgreement(tx, {
            tenantId,
            personId: caller.personId,
            action: 'franchise.agreement_version.created',
            versionId,
            route: write.idempotency.route,
          });
          return written(versionId, 201);
        },
        { keySchema: 'franchise' },
      ),
    // The one-draft index: another draft of this agreement is open.
    'franchise.agreement_draft_exists',
  );
  return respond(db, write, outcome);
}

/** Changes a draft's terms, programs or services before evidence and approvals. */
export async function updateAgreementVersion(
  db: Database,
  write: AgreementWrite,
  versionId: string,
  body: UpdateAgreementVersionRequest,
): Promise<VersionOutcome> {
  const { caller, tenantId } = write;
  const context = agreementContext(caller, tenantId);
  if (body.programs !== undefined) {
    await assertProgramsExist(
      db,
      context,
      body.programs.map((program) => program.programId),
    );
  }
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        const current = await visibleVersion(tx, tenantId, versionId, true);
        if (current.rowVersion !== body.rowVersion) {
          throw new ConflictException({ code: 'franchise.version_conflict' });
        }
        const terms = {
          franchiseType: body.franchiseType ?? current.franchiseType,
          effectiveFrom: body.effectiveFrom ?? current.effectiveFrom,
          expiresOn: body.expiresOn ?? current.expiresOn,
          renewalNoticeDays: body.renewalNoticeDays ?? current.renewalNoticeDays,
        };
        assertTerms({
          ...terms,
          services: body.services ?? (await readServices(tx, tenantId, versionId)),
        });
        // The triggers check the type against the services after each
        // statement: an online-only type goes after its services are
        // replaced, any other type before a centre service is added.
        const servicesFirst = terms.franchiseType === 'online';
        if (servicesFirst && body.services !== undefined) {
          await replaceServices(tx, tenantId, versionId, body.services);
        }
        if (!(await updateVersionTerms(tx, tenantId, versionId, body.rowVersion, terms))) {
          throw new ConflictException({ code: 'franchise.version_conflict' });
        }
        if (!servicesFirst && body.services !== undefined) {
          await replaceServices(tx, tenantId, versionId, body.services);
        }
        if (body.programs !== undefined) {
          await replacePrograms(
            tx,
            tenantId,
            versionId,
            body.programs.map((program) => ({
              programId: program.programId,
              capacity: program.capacity ?? null,
            })),
          );
        }
        await auditAgreement(tx, {
          tenantId,
          personId: caller.personId,
          action: 'franchise.agreement_version.updated',
          versionId,
          route: write.idempotency.route,
        });
        return written(versionId);
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, write, outcome);
}

/**
 * Grants a territory right on a draft: by default for the whole term. The
 * database refuses an exclusive overlap with another franchise (FMS-03).
 */
export async function grantTerritoryRight(
  db: Database,
  write: AgreementWrite,
  versionId: string,
  body: GrantTerritoryRightRequest,
): Promise<VersionOutcome> {
  const { caller, tenantId } = write;
  const outcome = await mapped(
    () =>
      executeIdempotent(
        db,
        agreementContext(caller, tenantId),
        { ...write.idempotency, tenantId, principalId: caller.personId },
        async (tx) => {
          const version = await visibleVersion(tx, tenantId, versionId);
          const term = defaultRightPeriod(version.effectiveFrom, version.expiresOn);
          const validFrom = body.validFrom ?? term.validFrom;
          const validTo = body.validTo ?? term.validTo;
          if (Date.parse(validTo) <= Date.parse(validFrom)) {
            throw new UnprocessableEntityException({
              code: 'franchise.territory_right_outside_term',
            });
          }
          await insertRight(tx, {
            tenantId,
            versionId,
            territoryId: body.territoryId,
            exclusivity: body.exclusivity,
            onlineRecruitmentRule: body.onlineRecruitmentRule,
            validFrom,
            validTo,
            createdBy: caller.personId,
          });
          await auditAgreement(tx, {
            tenantId,
            personId: caller.personId,
            action: 'franchise.territory_right.granted',
            versionId,
            route: write.idempotency.route,
          });
          return written(versionId, 201);
        },
        { keySchema: 'franchise' },
      ),
    'franchise.territory_conflict',
  );
  return respond(db, write, outcome);
}

/** Removes a territory right from a draft without signed evidence or approvals. */
export async function removeTerritoryRight(
  db: Database,
  write: AgreementWrite,
  versionId: string,
  rightId: string,
): Promise<VersionOutcome> {
  const { caller, tenantId } = write;
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      agreementContext(caller, tenantId),
      { ...write.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        await visibleVersion(tx, tenantId, versionId);
        if (!(await deleteRight(tx, tenantId, versionId, rightId))) {
          throw new NotFoundException();
        }
        await auditAgreement(tx, {
          tenantId,
          personId: caller.personId,
          action: 'franchise.territory_right.removed',
          versionId,
          route: write.idempotency.route,
        });
        return written(versionId);
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, write, outcome);
}

/**
 * Records the signed agreement as the draft's evidence through the
 * ESignatureProvider (milestone Q-19): a checked (`available`) PDF the caller
 * uploaded with purpose `franchise.agreement` in this tenant (task 6:
 * malware scan included). Only before the first approval.
 */
export async function recordSignedEvidence(
  db: Database,
  signatures: ESignatureProvider,
  write: AgreementWrite,
  versionId: string,
  body: RecordSignedEvidenceRequest,
): Promise<VersionOutcome> {
  const { caller, tenantId } = write;
  const context = agreementContext(caller, tenantId);
  const facts = await readFileFacts(db, context, tenantId, [body.fileId]);
  const file = facts.get(body.fileId);
  if (
    file === undefined ||
    file.purpose !== 'franchise.agreement' ||
    file.uploadedBy !== caller.personId ||
    file.status !== 'available'
  ) {
    throw new UnprocessableEntityException({ code: 'franchise.evidence_not_checked' });
  }
  // Inside the idempotent work, so a retried request replays the stored
  // answer and never calls the provider again (security review). The
  // version is locked and must take evidence (a draft in scope without
  // approvals) before the provider is called; the request key makes a
  // repeated call answer the same provider record, never a second envelope.
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        const version = await visibleVersion(tx, tenantId, versionId, true);
        if (version.status !== 'draft') {
          throw new ConflictException({
            code:
              version.status === 'withdrawn'
                ? 'franchise.agreement_version_withdrawn'
                : 'franchise.agreement_version_signed',
          });
        }
        if ((await readApprovals(tx, tenantId, versionId)).length > 0) {
          throw new ConflictException({ code: 'franchise.agreement_version_locked' });
        }
        const signature = await signatures.recordSignedDocument({
          tenantId,
          agreementVersionId: versionId,
          fileId: body.fileId,
          requestKey: `${versionId}:${body.fileId}`,
        });
        await setEvidence(tx, {
          tenantId,
          versionId,
          fileId: body.fileId,
          provider: signature.provider,
          reference: signature.reference,
          recordedBy: caller.personId,
        });
        await auditAgreement(tx, {
          tenantId,
          personId: caller.personId,
          action: 'franchise.agreement_version.evidence_recorded',
          versionId,
          route: write.idempotency.route,
        });
        return written(versionId);
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, write, outcome);
}

/**
 * Records the caller's approval of a complete draft with signed evidence.
 * With the second approval by a different person the version is signed,
 * and a draft agreement with it, in the same transaction (FMS-06, Q-19).
 */
export async function approveAgreementVersion(
  db: Database,
  write: AgreementWrite,
  versionId: string,
  body: ApproveAgreementVersionRequest,
): Promise<VersionOutcome> {
  const { caller, tenantId } = write;
  const outcome = await mapped(
    () =>
      executeIdempotent(
        db,
        agreementContext(caller, tenantId),
        { ...write.idempotency, tenantId, principalId: caller.personId },
        async (tx) => {
          const version = await visibleVersion(tx, tenantId, versionId, true);
          if (version.status !== 'draft') {
            throw new ConflictException({ code: 'franchise.agreement_version_signed' });
          }
          const approvers = (await readApprovals(tx, tenantId, versionId)).map(
            (approval) => approval.approverPersonId,
          );
          const blocker = approvalBlocker({
            hasEvidence: version.signedFileId !== null,
            preparedBy: version.preparedBy,
            evidenceRecordedBy: version.evidenceRecordedBy,
            contributors: await readContributors(tx, tenantId, versionId),
            approvers,
            caller: caller.personId,
          });
          if (blocker === 'franchise.approver_is_preparer') {
            throw new ForbiddenException({ code: blocker });
          }
          if (blocker !== null) throw new ConflictException({ code: blocker });
          // The approval binds the content the approver reviewed: the row
          // version and the signed document (commit security review).
          if (
            version.rowVersion !== body.rowVersion ||
            version.signedFileId !== body.signedFileId
          ) {
            throw new ConflictException({ code: 'franchise.version_conflict' });
          }
          await insertApproval(tx, {
            tenantId,
            versionId,
            approverPersonId: caller.personId,
            signedFileId: body.signedFileId,
            reasonCode: body.reasonCode,
          });
          await auditAgreement(tx, {
            tenantId,
            personId: caller.personId,
            action: 'franchise.agreement_version.approved',
            versionId,
            route: write.idempotency.route,
            reasonCode: body.reasonCode,
          });
          if (approvers.length + 1 >= REQUIRED_APPROVALS) {
            await markVersionSigned(tx, tenantId, versionId);
            await markAgreementSigned(tx, tenantId, version.agreementId);
            await auditAgreement(tx, {
              tenantId,
              personId: caller.personId,
              action: 'franchise.agreement_version.signed',
              versionId,
              route: write.idempotency.route,
            });
          }
          return written(versionId);
        },
        { keySchema: 'franchise' },
      ),
    'franchise.agreement_already_approved',
  );
  return respond(db, write, outcome);
}

/**
 * Withdraws a draft that will not be signed, even after one approval
 * (domain review of task 20): it keeps its parts and approvals as history,
 * its territory rights stop reserving their areas, and the agreement takes
 * a new draft.
 */
export async function withdrawAgreementVersion(
  db: Database,
  write: AgreementWrite,
  versionId: string,
  body: WithdrawAgreementVersionRequest,
): Promise<VersionOutcome> {
  const { caller, tenantId } = write;
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      agreementContext(caller, tenantId),
      { ...write.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        const version = await visibleVersion(tx, tenantId, versionId, true);
        if (version.status !== 'draft' || !(await markVersionWithdrawn(tx, tenantId, versionId))) {
          throw new ConflictException({ code: 'franchise.agreement_transition_invalid' });
        }
        await auditAgreement(tx, {
          tenantId,
          personId: caller.personId,
          action: 'franchise.agreement_version.withdrawn',
          versionId,
          route: write.idempotency.route,
          reasonCode: body.reasonCode,
        });
        return written(versionId);
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, write, outcome);
}
