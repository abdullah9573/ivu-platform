import { NotFoundException } from '@nestjs/common';
import type { AgreementVersion, FranchiseAgreement } from '@ivu/contracts';
import {
  executeIdempotent,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  listVersions,
  readAgreement,
  readApprovals,
  readPrograms,
  readRights,
  readServices,
  readVersion,
  type VersionRow,
} from '../infrastructure/agreement-store.js';
import {
  agreementContext,
  iso,
  mapped,
  written,
  type AgreementCaller,
  type AgreementWrite,
  type VersionOutcome,
} from './agreement-access.js';

// The agreement and version views, and the shared step that answers with
// the version as it now stands (Milestone 1 task 20).

/** The signed evidence of a version, or null while any part is missing. */
function evidenceOf(row: VersionRow): AgreementVersion['signedEvidence'] {
  return row.signedFileId === null ||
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
      };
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
    signedEvidence: evidenceOf(row),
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

/** A version of the franchise the caller's RLS shows, optionally locked, or 404. */
export async function visibleVersion(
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

/**
 * One agreement step in its idempotent transaction on the franchise's keys,
 * then the version as it now stands. `uniqueCode` names what a unique
 * violation means on this route.
 */
export async function agreementStep(
  db: Database,
  write: AgreementWrite,
  context: TransactionContext,
  work: (tx: ContextTransaction) => Promise<ReturnType<typeof written>>,
  uniqueCode?: string,
): Promise<VersionOutcome> {
  const outcome = await mapped(
    () =>
      executeIdempotent(
        db,
        context,
        { ...write.idempotency, tenantId: write.tenantId, principalId: write.caller.personId },
        work,
        { keySchema: 'franchise' },
      ),
    uniqueCode,
  );
  const versionId = outcome.result.resourceId;
  if (versionId === null) throw new Error('franchise.result_invalid');
  return {
    outcome,
    version: await readAgreementVersion(db, write.caller, write.tenantId, versionId),
  };
}
