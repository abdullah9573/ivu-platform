import type {
  AgreementService,
  AgreementStatus,
  AgreementVersionStatus,
  FranchiseType,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';

// SQL of the franchise agreement tables (Milestone 1 task 20; data model
// 2.4; migration 20261222150200). Every statement names only `franchise`
// tables, qualified, so the cross-module guard sees them (D9); every read
// and write runs under the caller's row-level security, and the triggers
// hold who may write and when.

/** An agreement row. */
export interface AgreementRow {
  readonly tenantId: string;
  readonly id: string;
  readonly applicationId: string;
  readonly status: AgreementStatus;
  readonly createdAtMs: number;
}

/** A version row. */
export interface VersionRow {
  readonly tenantId: string;
  readonly id: string;
  readonly agreementId: string;
  readonly versionNo: number;
  readonly status: AgreementVersionStatus;
  readonly franchiseType: FranchiseType;
  readonly effectiveFrom: string;
  readonly expiresOn: string;
  readonly renewalNoticeDays: number;
  readonly renewalNoticeOn: string;
  readonly subFranchisingAllowed: boolean;
  readonly preparedBy: string;
  readonly signedFileId: string | null;
  readonly signatureProvider: string | null;
  readonly signatureReference: string | null;
  readonly evidenceRecordedBy: string | null;
  readonly evidenceRecordedAtMs: number | null;
  readonly signedAtMs: number | null;
  readonly rowVersion: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** A territory right with its area. */
export interface RightRow {
  readonly id: string;
  readonly territoryId: string;
  readonly countryCode: string;
  readonly areaCode: string;
  readonly exclusivity: 'exclusive' | 'non_exclusive';
  readonly onlineRecruitmentRule: 'allowed' | 'not_allowed';
  readonly validFromMs: number;
  readonly validToMs: number;
}

/** An approval. */
export interface ApprovalRow {
  readonly approverPersonId: string;
  readonly signedFileId: string;
  readonly reasonCode: string;
  readonly approvedAtMs: number;
}

function ms(column: string) {
  return sql.raw(`(extract(epoch FROM ${column}) * 1000)::float8`);
}

/** The franchise's agreement, or undefined. */
export async function readAgreement(
  tx: ContextTransaction,
  tenantId: string,
  lock = false,
): Promise<AgreementRow | undefined> {
  const result = await tx.execute<{
    tenant_id: string;
    id: string;
    application_id: string;
    status: AgreementStatus;
    created_at_ms: number;
  }>(
    sql`SELECT a.tenant_id::text, a.id::text, a.application_id::text, a.status,
               ${ms('a.created_at')} AS created_at_ms
          FROM franchise.agreements a
         WHERE a.tenant_id = ${tenantId}::uuid
         ${lock ? sql`FOR UPDATE` : sql``}`,
  );
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : {
        tenantId: row.tenant_id,
        id: row.id,
        applicationId: row.application_id,
        status: row.status,
        createdAtMs: row.created_at_ms,
      };
}

/**
 * The approved application this franchise tenant was created from, read in
 * HQ's scope (the application belongs to HQ), or undefined.
 */
export async function approvedApplicationOf(
  tx: ContextTransaction,
  hqTenantId: string,
  franchiseTenantId: string,
): Promise<string | undefined> {
  const result = await tx.execute<{ id: string }>(
    sql`SELECT a.id::text AS id FROM franchise.applications a
         WHERE a.tenant_id = ${hqTenantId}::uuid AND a.status = 'approved'
           AND a.created_tenant_id = ${franchiseTenantId}::uuid`,
  );
  return result.rows[0]?.id;
}

/** Inserts the agreement and returns its id. */
export async function insertAgreement(
  tx: ContextTransaction,
  input: { tenantId: string; applicationId: string; createdBy: string },
): Promise<string> {
  const result = await tx.execute<{ id: string }>(
    sql`INSERT INTO franchise.agreements (tenant_id, application_id, created_by)
        VALUES (${input.tenantId}::uuid, ${input.applicationId}::uuid, ${input.createdBy}::uuid)
        RETURNING id::text AS id`,
  );
  return result.rows[0]!.id;
}

/** Moves the agreement to signed (the trigger checks a signed version exists). */
export async function markAgreementSigned(
  tx: ContextTransaction,
  tenantId: string,
  agreementId: string,
): Promise<void> {
  await tx.execute(
    sql`UPDATE franchise.agreements
           SET status = 'signed', row_version = row_version + 1, updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid AND id = ${agreementId}::uuid AND status = 'draft'`,
  );
}

const VERSION_COLUMNS = sql.raw(`v.tenant_id::text, v.id::text, v.agreement_id::text, v.version_no,
  v.status, v.franchise_type, v.effective_from::text AS effective_from,
  v.expires_on::text AS expires_on, v.renewal_notice_days,
  v.renewal_notice_on::text AS renewal_notice_on, v.sub_franchising_allowed,
  v.prepared_by::text, v.signed_file_id::text, v.signature_provider, v.signature_reference,
  v.evidence_recorded_by::text,
  (extract(epoch FROM v.evidence_recorded_at) * 1000)::float8 AS evidence_recorded_at_ms,
  (extract(epoch FROM v.signed_at) * 1000)::float8 AS signed_at_ms, v.row_version,
  (extract(epoch FROM v.created_at) * 1000)::float8 AS created_at_ms,
  (extract(epoch FROM v.updated_at) * 1000)::float8 AS updated_at_ms`);

interface RawVersion extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  agreement_id: string;
  version_no: number;
  status: AgreementVersionStatus;
  franchise_type: FranchiseType;
  effective_from: string;
  expires_on: string;
  renewal_notice_days: number;
  renewal_notice_on: string;
  sub_franchising_allowed: boolean;
  prepared_by: string;
  signed_file_id: string | null;
  signature_provider: string | null;
  signature_reference: string | null;
  evidence_recorded_by: string | null;
  evidence_recorded_at_ms: number | null;
  signed_at_ms: number | null;
  row_version: number;
  created_at_ms: number;
  updated_at_ms: number;
}

function toVersion(row: RawVersion): VersionRow {
  return {
    tenantId: row.tenant_id,
    id: row.id,
    agreementId: row.agreement_id,
    versionNo: row.version_no,
    status: row.status,
    franchiseType: row.franchise_type,
    effectiveFrom: row.effective_from,
    expiresOn: row.expires_on,
    renewalNoticeDays: row.renewal_notice_days,
    renewalNoticeOn: row.renewal_notice_on,
    subFranchisingAllowed: row.sub_franchising_allowed,
    preparedBy: row.prepared_by,
    signedFileId: row.signed_file_id,
    signatureProvider: row.signature_provider,
    signatureReference: row.signature_reference,
    evidenceRecordedBy: row.evidence_recorded_by,
    evidenceRecordedAtMs: row.evidence_recorded_at_ms,
    signedAtMs: row.signed_at_ms,
    rowVersion: row.row_version,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

/** One version of the tenant's agreement, or undefined. */
export async function readVersion(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
  lock = false,
): Promise<VersionRow | undefined> {
  const result = await tx.execute<RawVersion>(
    sql`SELECT ${VERSION_COLUMNS} FROM franchise.agreement_versions v
         WHERE v.tenant_id = ${tenantId}::uuid AND v.id = ${versionId}::uuid
         ${lock ? sql`FOR UPDATE` : sql``}`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toVersion(row);
}

/** Every version of the agreement, newest first. */
export async function listVersions(
  tx: ContextTransaction,
  tenantId: string,
  agreementId: string,
): Promise<VersionRow[]> {
  const result = await tx.execute<RawVersion>(
    sql`SELECT ${VERSION_COLUMNS} FROM franchise.agreement_versions v
         WHERE v.tenant_id = ${tenantId}::uuid AND v.agreement_id = ${agreementId}::uuid
         ORDER BY v.version_no DESC`,
  );
  return result.rows.map(toVersion);
}

/** The terms of a new draft. */
export interface NewVersion {
  readonly tenantId: string;
  readonly agreementId: string;
  readonly franchiseType: FranchiseType;
  readonly effectiveFrom: string;
  readonly expiresOn: string;
  readonly renewalNoticeDays: number;
  readonly preparedBy: string;
}

/** Inserts the next draft version (the trigger checks the number) and returns its id. */
export async function insertVersion(tx: ContextTransaction, version: NewVersion): Promise<string> {
  const result = await tx.execute<{ id: string }>(
    sql`INSERT INTO franchise.agreement_versions (tenant_id, agreement_id, version_no,
          franchise_type, effective_from, expires_on, renewal_notice_days, prepared_by)
        SELECT ${version.tenantId}::uuid, ${version.agreementId}::uuid,
               COALESCE(max(v.version_no), 0) + 1, ${version.franchiseType},
               ${version.effectiveFrom}::date, ${version.expiresOn}::date,
               ${version.renewalNoticeDays}, ${version.preparedBy}::uuid
          FROM franchise.agreement_versions v
         WHERE v.tenant_id = ${version.tenantId}::uuid
           AND v.agreement_id = ${version.agreementId}::uuid
        RETURNING id::text AS id`,
  );
  return result.rows[0]!.id;
}

/** Changes a draft's terms when its row version matches; false otherwise. */
export async function updateVersionTerms(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
  rowVersion: number,
  terms: {
    readonly franchiseType: FranchiseType;
    readonly effectiveFrom: string;
    readonly expiresOn: string;
    readonly renewalNoticeDays: number;
  },
): Promise<boolean> {
  const result = await tx.execute<{ id: string }>(
    sql`UPDATE franchise.agreement_versions
           SET franchise_type = ${terms.franchiseType},
               effective_from = ${terms.effectiveFrom}::date,
               expires_on = ${terms.expiresOn}::date,
               renewal_notice_days = ${terms.renewalNoticeDays},
               row_version = row_version + 1, updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid AND id = ${versionId}::uuid
           AND row_version = ${rowVersion}
        RETURNING id::text AS id`,
  );
  return result.rows.length === 1;
}

/** Replaces a draft's programs. */
export async function replacePrograms(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
  programs: readonly { readonly programId: string; readonly capacity: number | null }[],
): Promise<void> {
  await tx.execute(
    sql`DELETE FROM franchise.agreement_programs
         WHERE tenant_id = ${tenantId}::uuid AND agreement_version_id = ${versionId}::uuid`,
  );
  for (const program of programs) {
    await tx.execute(
      sql`INSERT INTO franchise.agreement_programs (tenant_id, agreement_version_id, program_id,
                                                    capacity)
          VALUES (${tenantId}::uuid, ${versionId}::uuid, ${program.programId}::uuid,
                  ${program.capacity})`,
    );
  }
}

/** Replaces a draft's services. */
export async function replaceServices(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
  services: readonly AgreementService[],
): Promise<void> {
  await tx.execute(
    sql`DELETE FROM franchise.agreement_services
         WHERE tenant_id = ${tenantId}::uuid AND agreement_version_id = ${versionId}::uuid`,
  );
  for (const service of services) {
    await tx.execute(
      sql`INSERT INTO franchise.agreement_services (tenant_id, agreement_version_id, service_code)
          VALUES (${tenantId}::uuid, ${versionId}::uuid, ${service})`,
    );
  }
}

/** A version's programs. */
export async function readPrograms(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
): Promise<{ programId: string; capacity: number | null }[]> {
  const result = await tx.execute<{ program_id: string; capacity: number | null }>(
    sql`SELECT p.program_id::text, p.capacity FROM franchise.agreement_programs p
         WHERE p.tenant_id = ${tenantId}::uuid AND p.agreement_version_id = ${versionId}::uuid
         ORDER BY p.program_id`,
  );
  return result.rows.map((row) => ({ programId: row.program_id, capacity: row.capacity }));
}

/** A version's services. */
export async function readServices(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
): Promise<AgreementService[]> {
  const result = await tx.execute<{ service_code: AgreementService }>(
    sql`SELECT s.service_code FROM franchise.agreement_services s
         WHERE s.tenant_id = ${tenantId}::uuid AND s.agreement_version_id = ${versionId}::uuid
         ORDER BY s.service_code`,
  );
  return result.rows.map((row) => row.service_code);
}

/** A version's territory rights with their areas (kind R, same schema). */
export async function readRights(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
): Promise<RightRow[]> {
  const result = await tx.execute<{
    id: string;
    territory_id: string;
    country_code: string;
    area_code: string;
    exclusivity: RightRow['exclusivity'];
    online_recruitment_rule: RightRow['onlineRecruitmentRule'];
    valid_from_ms: number;
    valid_to_ms: number;
  }>(
    sql`SELECT r.id::text, r.territory_id::text, t.country_code, t.area_code, r.exclusivity,
               r.online_recruitment_rule, ${ms('r.valid_from')} AS valid_from_ms,
               ${ms('r.valid_to')} AS valid_to_ms
          FROM franchise.territory_rights r
          JOIN franchise.territories t ON t.id = r.territory_id
         WHERE r.tenant_id = ${tenantId}::uuid AND r.agreement_version_id = ${versionId}::uuid
         ORDER BY r.id`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    territoryId: row.territory_id,
    countryCode: row.country_code,
    areaCode: row.area_code,
    exclusivity: row.exclusivity,
    onlineRecruitmentRule: row.online_recruitment_rule,
    validFromMs: row.valid_from_ms,
    validToMs: row.valid_to_ms,
  }));
}

/** Grants a territory right (the triggers check the draft and the overlap) and returns its id. */
export async function insertRight(
  tx: ContextTransaction,
  right: {
    readonly tenantId: string;
    readonly versionId: string;
    readonly territoryId: string;
    readonly exclusivity: RightRow['exclusivity'];
    readonly onlineRecruitmentRule: RightRow['onlineRecruitmentRule'];
    readonly validFrom: string;
    readonly validTo: string;
    readonly createdBy: string;
  },
): Promise<string> {
  const result = await tx.execute<{ id: string }>(
    sql`INSERT INTO franchise.territory_rights (tenant_id, agreement_version_id, territory_id,
          exclusivity, online_recruitment_rule, valid_from, valid_to, created_by)
        VALUES (${right.tenantId}::uuid, ${right.versionId}::uuid, ${right.territoryId}::uuid,
                ${right.exclusivity}, ${right.onlineRecruitmentRule},
                ${right.validFrom}::timestamptz, ${right.validTo}::timestamptz,
                ${right.createdBy}::uuid)
        RETURNING id::text AS id`,
  );
  return result.rows[0]!.id;
}

/** Removes a right from a draft; false when there was none. */
export async function deleteRight(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
  rightId: string,
): Promise<boolean> {
  const result = await tx.execute<{ id: string }>(
    sql`DELETE FROM franchise.territory_rights
         WHERE tenant_id = ${tenantId}::uuid AND agreement_version_id = ${versionId}::uuid
           AND id = ${rightId}::uuid
        RETURNING id::text AS id`,
  );
  return result.rows.length === 1;
}

/** Records the signed evidence on a draft. */
export async function setEvidence(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly versionId: string;
    readonly fileId: string;
    readonly provider: string;
    readonly reference: string;
    readonly recordedBy: string;
  },
): Promise<void> {
  await tx.execute(
    sql`UPDATE franchise.agreement_versions
           SET signed_file_id = ${input.fileId}::uuid, signature_provider = ${input.provider},
               signature_reference = ${input.reference},
               evidence_recorded_by = ${input.recordedBy}::uuid, evidence_recorded_at = now(),
               row_version = row_version + 1, updated_at = now()
         WHERE tenant_id = ${input.tenantId}::uuid AND id = ${input.versionId}::uuid`,
  );
}

/** A version's approvals, oldest first. */
export async function readApprovals(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
): Promise<ApprovalRow[]> {
  const result = await tx.execute<{
    approver_person_id: string;
    signed_file_id: string;
    reason_code: string;
    approved_at_ms: number;
  }>(
    sql`SELECT a.approver_person_id::text, a.signed_file_id::text, a.reason_code, ${ms('a.approved_at')} AS approved_at_ms
          FROM franchise.agreement_approvals a
         WHERE a.tenant_id = ${tenantId}::uuid AND a.agreement_version_id = ${versionId}::uuid
         ORDER BY a.approved_at, a.id`,
  );
  return result.rows.map((row) => ({
    approverPersonId: row.approver_person_id,
    signedFileId: row.signed_file_id,
    reasonCode: row.reason_code,
    approvedAtMs: row.approved_at_ms,
  }));
}

/** Everyone who changed the version's content (four eyes). */
export async function readContributors(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
): Promise<string[]> {
  const result = await tx.execute<{ person_id: string }>(
    sql`SELECT c.person_id::text FROM franchise.agreement_contributors c
         WHERE c.tenant_id = ${tenantId}::uuid AND c.agreement_version_id = ${versionId}::uuid`,
  );
  return result.rows.map((row) => row.person_id);
}

/** Records the caller's approval. */
export async function insertApproval(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly versionId: string;
    readonly approverPersonId: string;
    readonly signedFileId: string;
    readonly reasonCode: string;
  },
): Promise<void> {
  await tx.execute(
    sql`INSERT INTO franchise.agreement_approvals (tenant_id, agreement_version_id,
                                                   approver_person_id, signed_file_id,
                                                   reason_code)
        VALUES (${input.tenantId}::uuid, ${input.versionId}::uuid,
                ${input.approverPersonId}::uuid, ${input.signedFileId}::uuid,
                ${input.reasonCode})`,
  );
}

/** Signs a draft (the trigger checks the evidence and the two approvals). */
export async function markVersionSigned(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
): Promise<void> {
  await tx.execute(
    sql`UPDATE franchise.agreement_versions
           SET status = 'signed', signed_at = now(), row_version = row_version + 1,
               updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid AND id = ${versionId}::uuid AND status = 'draft'`,
  );
}

/** Withdraws a draft (the trigger checks it is one). */
export async function markVersionWithdrawn(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
): Promise<boolean> {
  const result = await tx.execute<{ id: string }>(
    sql`UPDATE franchise.agreement_versions
           SET status = 'withdrawn', row_version = row_version + 1, updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid AND id = ${versionId}::uuid AND status = 'draft'
        RETURNING id::text AS id`,
  );
  return result.rows.length === 1;
}

/** Files a centre request (the trigger checks the agreement permits a centre). */
export async function insertCentreRequest(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly proposedName: string;
    readonly countryCode: string;
    readonly requestedBy: string;
  },
): Promise<string> {
  const result = await tx.execute<{ id: string }>(
    sql`INSERT INTO franchise.centre_requests (tenant_id, proposed_name, country_code,
                                               requested_by)
        VALUES (${input.tenantId}::uuid, ${input.proposedName}, ${input.countryCode},
                ${input.requestedBy}::uuid)
        RETURNING id::text AS id`,
  );
  return result.rows[0]!.id;
}
