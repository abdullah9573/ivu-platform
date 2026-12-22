import type {
  ApplicationDocumentKind,
  DueDiligenceCheckType,
  FranchiseApplicationStatus,
  FranchiseModel,
} from '@ivu/contracts';
import { sql, type SQL } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';

// SQL of the franchise application tables (Milestone 1 task 19; data model
// 2.4; migration 20261222110200). Every statement names only `franchise`
// tables, qualified, so the cross-module guard sees them (D9); every read and
// write runs under the caller's row-level security, and the triggers hold
// the status steps and who may take them.

/** An application row as the module uses it. */
export interface ApplicationRow {
  readonly tenantId: string;
  readonly id: string;
  readonly applicantPersonId: string;
  readonly proposedType: 'franchise' | 'master_franchise';
  readonly franchiseModel: FranchiseModel;
  readonly legalEntityName: string;
  readonly registrationNumber: string | null;
  readonly countryCode: string;
  readonly city: string | null;
  readonly dekId: string;
  readonly status: FranchiseApplicationStatus;
  readonly submittedAtMs: number | null;
  readonly decidedBy: string | null;
  readonly decidedAtMs: number | null;
  readonly decisionReasonCode: string | null;
  readonly createdTenantId: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

interface RawApplicationRow extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  applicant_person_id: string;
  proposed_type: ApplicationRow['proposedType'];
  franchise_model: FranchiseModel;
  legal_entity_name: string;
  registration_number: string | null;
  country_code: string;
  city: string | null;
  dek_id: string;
  status: FranchiseApplicationStatus;
  submitted_at_ms: number | null;
  decided_by: string | null;
  decided_at_ms: number | null;
  decision_reason_code: string | null;
  created_tenant_id: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

const APPLICATION_COLUMNS = sql`a.tenant_id::text, a.id::text, a.applicant_person_id::text,
  a.proposed_type, a.franchise_model, a.legal_entity_name, a.registration_number, a.country_code,
  a.city, a.dek_id::text, a.status,
  (extract(epoch FROM a.submitted_at) * 1000)::float8 AS submitted_at_ms,
  a.decided_by::text, (extract(epoch FROM a.decided_at) * 1000)::float8 AS decided_at_ms,
  a.decision_reason_code, a.created_tenant_id::text,
  (extract(epoch FROM a.created_at) * 1000)::float8 AS created_at_ms,
  (extract(epoch FROM a.updated_at) * 1000)::float8 AS updated_at_ms`;

function toApplicationRow(row: RawApplicationRow): ApplicationRow {
  return {
    tenantId: row.tenant_id,
    id: row.id,
    applicantPersonId: row.applicant_person_id,
    proposedType: row.proposed_type,
    franchiseModel: row.franchise_model,
    legalEntityName: row.legal_entity_name,
    registrationNumber: row.registration_number,
    countryCode: row.country_code,
    city: row.city,
    dekId: row.dek_id,
    status: row.status,
    submittedAtMs: row.submitted_at_ms,
    decidedBy: row.decided_by,
    decidedAtMs: row.decided_at_ms,
    decisionReasonCode: row.decision_reason_code,
    createdTenantId: row.created_tenant_id,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

/** A new draft: everything else comes from column defaults and the trigger's rules. */
export interface NewApplication {
  readonly tenantId: string;
  readonly applicantPersonId: string;
  readonly proposedParentTenantId: string;
  readonly proposedType: 'franchise' | 'master_franchise';
  readonly franchiseModel: FranchiseModel;
  readonly legalEntityName: string;
  readonly registrationNumber: string | null;
  readonly countryCode: string;
  readonly city: string | null;
  readonly dekId: string;
}

/** Inserts a draft and returns its id. */
export async function insertApplication(
  tx: ContextTransaction,
  application: NewApplication,
): Promise<string> {
  const result = await tx.execute<{ id: string }>(
    sql`INSERT INTO franchise.applications (tenant_id, applicant_person_id,
                                            proposed_parent_tenant_id, proposed_type,
                                            franchise_model, legal_entity_name,
                                            registration_number, country_code, city, dek_id)
        VALUES (${application.tenantId}::uuid, ${application.applicantPersonId}::uuid,
                ${application.proposedParentTenantId}::uuid, ${application.proposedType},
                ${application.franchiseModel}, ${application.legalEntityName},
                ${application.registrationNumber}, ${application.countryCode},
                ${application.city}, ${application.dekId}::uuid)
        RETURNING id::text AS id`,
  );
  return result.rows[0]!.id;
}

/** One application visible to the transaction, or undefined; `lock` takes the row lock. */
export async function readApplication(
  tx: ContextTransaction,
  tenantId: string,
  applicationId: string,
  lock = false,
): Promise<ApplicationRow | undefined> {
  const result = await tx.execute<RawApplicationRow>(
    sql`SELECT ${APPLICATION_COLUMNS} FROM franchise.applications a
         WHERE a.tenant_id = ${tenantId}::uuid AND a.id = ${applicationId}::uuid
         ${lock ? sql`FOR UPDATE` : sql``}`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toApplicationRow(row);
}

/** A keyset page of applications, oldest first; `applicantPersonId` limits it to one applicant. */
export async function listApplications(
  tx: ContextTransaction,
  filter: {
    readonly tenantId: string;
    readonly applicantPersonId?: string;
    readonly status?: FranchiseApplicationStatus;
    readonly afterId?: string;
    readonly limit: number;
  },
): Promise<ApplicationRow[]> {
  const conditions: SQL[] = [sql`a.tenant_id = ${filter.tenantId}::uuid`];
  if (filter.applicantPersonId !== undefined) {
    conditions.push(sql`a.applicant_person_id = ${filter.applicantPersonId}::uuid`);
  }
  if (filter.status !== undefined) conditions.push(sql`a.status = ${filter.status}`);
  if (filter.afterId !== undefined) conditions.push(sql`a.id > ${filter.afterId}::uuid`);
  const result = await tx.execute<RawApplicationRow>(
    sql`SELECT ${APPLICATION_COLUMNS} FROM franchise.applications a
         WHERE ${sql.join(conditions, sql` AND `)}
         ORDER BY a.id
         LIMIT ${filter.limit}`,
  );
  return result.rows.map(toApplicationRow);
}

/** The draft fields an applicant may change; undefined keeps the stored value. */
export interface DraftChanges {
  readonly legalEntityName?: string;
  readonly registrationNumber?: string | null;
  readonly countryCode?: string;
  readonly city?: string | null;
  readonly franchiseModel?: FranchiseModel;
  readonly proposedType?: 'franchise' | 'master_franchise';
}

/** Changes a draft's fields (the trigger refuses anything but the applicant's own draft). */
export async function updateDraft(
  tx: ContextTransaction,
  tenantId: string,
  applicationId: string,
  changes: DraftChanges,
): Promise<void> {
  const sets: SQL[] = [];
  if (changes.legalEntityName !== undefined) {
    sets.push(sql`legal_entity_name = ${changes.legalEntityName}`);
  }
  if (changes.registrationNumber !== undefined) {
    sets.push(sql`registration_number = ${changes.registrationNumber}`);
  }
  if (changes.countryCode !== undefined) sets.push(sql`country_code = ${changes.countryCode}`);
  if (changes.city !== undefined) sets.push(sql`city = ${changes.city}`);
  if (changes.franchiseModel !== undefined) {
    sets.push(sql`franchise_model = ${changes.franchiseModel}`);
  }
  if (changes.proposedType !== undefined) sets.push(sql`proposed_type = ${changes.proposedType}`);
  await touch(tx, tenantId, applicationId, sets);
}

/** Writes `sets` plus the D8 row version and update time. */
async function touch(
  tx: ContextTransaction,
  tenantId: string,
  applicationId: string,
  sets: readonly SQL[],
): Promise<void> {
  await tx.execute(
    sql`UPDATE franchise.applications
           SET ${sql.join([...sets, sql`row_version = row_version + 1`, sql`updated_at = now()`], sql`, `)}
         WHERE tenant_id = ${tenantId}::uuid AND id = ${applicationId}::uuid`,
  );
}

/** One status step with its decision columns; the trigger refuses a step that is not allowed. */
export async function setApplicationStatus(
  tx: ContextTransaction,
  tenantId: string,
  applicationId: string,
  step:
    | { readonly to: 'submitted' }
    | { readonly to: 'withdrawn' | 'due_diligence' }
    | {
        readonly to: 'approved' | 'rejected';
        readonly decidedBy: string;
        readonly reasonCode: string;
      },
): Promise<void> {
  const sets: SQL[] = [sql`status = ${step.to}`];
  if (step.to === 'submitted') sets.push(sql`submitted_at = now()`);
  if (step.to === 'approved' || step.to === 'rejected') {
    sets.push(
      sql`decided_by = ${step.decidedBy}::uuid`,
      sql`decided_at = now()`,
      sql`decision_reason_code = ${step.reasonCode}`,
    );
  }
  await touch(tx, tenantId, applicationId, sets);
}

/** Records the franchise tenant made from an approved application (once; the trigger checks). */
export async function setCreatedTenant(
  tx: ContextTransaction,
  tenantId: string,
  applicationId: string,
  createdTenantId: string,
): Promise<void> {
  await tx.execute(
    sql`UPDATE franchise.applications
           SET created_tenant_id = ${createdTenantId}::uuid, row_version = row_version + 1,
               updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid AND id = ${applicationId}::uuid
           AND created_tenant_id IS NULL`,
  );
}

/** An owner row: the name stays a key-store envelope here. */
export interface OwnerRow {
  readonly id: string;
  readonly fullNameEnc: Buffer;
  readonly ownershipBasisPoints: number;
  readonly isApplicant: boolean;
}

/** The owners of an application, in entry order. */
export async function readOwners(
  tx: ContextTransaction,
  tenantId: string,
  applicationId: string,
): Promise<OwnerRow[]> {
  const result = await tx.execute<{
    id: string;
    full_name_enc: Buffer;
    ownership_bp: number;
    is_applicant: boolean;
  }>(
    sql`SELECT o.id::text AS id, o.full_name_enc, o.ownership_bp, o.is_applicant
          FROM franchise.application_owners o
         WHERE o.tenant_id = ${tenantId}::uuid AND o.application_id = ${applicationId}::uuid
         ORDER BY o.id`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    fullNameEnc: row.full_name_enc,
    ownershipBasisPoints: row.ownership_bp,
    isApplicant: row.is_applicant,
  }));
}

/** Replaces the owner list of a draft (the trigger refuses anything but the applicant's draft). */
export async function replaceOwners(
  tx: ContextTransaction,
  tenantId: string,
  applicationId: string,
  owners: readonly {
    readonly fullNameEnc: Uint8Array;
    readonly ownershipBasisPoints: number;
    readonly isApplicant: boolean;
  }[],
): Promise<void> {
  await tx.execute(
    sql`DELETE FROM franchise.application_owners o
         WHERE o.tenant_id = ${tenantId}::uuid AND o.application_id = ${applicationId}::uuid`,
  );
  for (const owner of owners) {
    await tx.execute(
      sql`INSERT INTO franchise.application_owners (tenant_id, application_id, full_name_enc,
                                                     ownership_bp, is_applicant)
          VALUES (${tenantId}::uuid, ${applicationId}::uuid, ${Buffer.from(owner.fullNameEnc)},
                  ${owner.ownershipBasisPoints}, ${owner.isApplicant})`,
    );
  }
}

/** An attached document. */
export interface DocumentRow {
  readonly id: string;
  readonly kind: ApplicationDocumentKind;
  readonly fileId: string;
  readonly attachedAtMs: number;
}

/** The documents of an application, in attachment order. */
export async function readDocuments(
  tx: ContextTransaction,
  tenantId: string,
  applicationId: string,
): Promise<DocumentRow[]> {
  const result = await tx.execute<{
    id: string;
    kind: ApplicationDocumentKind;
    file_id: string;
    attached_at_ms: number;
  }>(
    sql`SELECT d.id::text AS id, d.kind, d.file_id::text AS file_id,
               (extract(epoch FROM d.created_at) * 1000)::float8 AS attached_at_ms
          FROM franchise.application_documents d
         WHERE d.tenant_id = ${tenantId}::uuid AND d.application_id = ${applicationId}::uuid
         ORDER BY d.id`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    fileId: row.file_id,
    attachedAtMs: row.attached_at_ms,
  }));
}

/** Attaches a document and returns its id (the trigger: the applicant's own draft only). */
export async function insertDocument(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly applicationId: string;
    readonly kind: ApplicationDocumentKind;
    readonly fileId: string;
    readonly attachedBy: string;
  },
): Promise<string> {
  const result = await tx.execute<{ id: string }>(
    sql`INSERT INTO franchise.application_documents (tenant_id, application_id, kind, file_id,
                                                      attached_by)
        VALUES (${input.tenantId}::uuid, ${input.applicationId}::uuid, ${input.kind},
                ${input.fileId}::uuid, ${input.attachedBy}::uuid)
        RETURNING id::text AS id`,
  );
  return result.rows[0]!.id;
}

/** Removes a document from a draft; false when there was none. */
export async function deleteDocument(
  tx: ContextTransaction,
  tenantId: string,
  applicationId: string,
  documentId: string,
): Promise<boolean> {
  const result = await tx.execute<{ id: string }>(
    sql`DELETE FROM franchise.application_documents d
         WHERE d.tenant_id = ${tenantId}::uuid AND d.application_id = ${applicationId}::uuid
           AND d.id = ${documentId}::uuid
     RETURNING d.id::text AS id`,
  );
  return result.rows.length === 1;
}

/** A due-diligence check row. */
export interface CheckRow {
  readonly id: string;
  readonly checkType: DueDiligenceCheckType;
  readonly status: 'pending' | 'passed' | 'failed';
  readonly openedBy: string;
  readonly reviewerPersonId: string | null;
  readonly outcomeReasonCode: string | null;
  readonly evidenceFileId: string | null;
  readonly decidedAtMs: number | null;
}

/** The checks of an application, in a fixed type order. */
export async function readChecks(
  tx: ContextTransaction,
  tenantId: string,
  applicationId: string,
): Promise<CheckRow[]> {
  const result = await tx.execute<{
    id: string;
    check_type: DueDiligenceCheckType;
    status: CheckRow['status'];
    opened_by: string;
    reviewer_person_id: string | null;
    outcome_reason_code: string | null;
    evidence_file_id: string | null;
    decided_at_ms: number | null;
  }>(
    sql`SELECT c.id::text AS id, c.check_type, c.status, c.opened_by::text AS opened_by,
               c.reviewer_person_id::text AS reviewer_person_id, c.outcome_reason_code,
               c.evidence_file_id::text AS evidence_file_id,
               (extract(epoch FROM c.decided_at) * 1000)::float8 AS decided_at_ms
          FROM franchise.due_diligence_checks c
         WHERE c.tenant_id = ${tenantId}::uuid AND c.application_id = ${applicationId}::uuid
         ORDER BY array_position(ARRAY['risk', 'finance', 'legal', 'academic'], c.check_type)`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    checkType: row.check_type,
    status: row.status,
    openedBy: row.opened_by,
    reviewerPersonId: row.reviewer_person_id,
    outcomeReasonCode: row.outcome_reason_code,
    evidenceFileId: row.evidence_file_id,
    decidedAtMs: row.decided_at_ms,
  }));
}

/** Opens the pending checks of an application in due diligence, as `openedBy`. */
export async function openChecks(
  tx: ContextTransaction,
  tenantId: string,
  applicationId: string,
  openedBy: string,
  types: readonly DueDiligenceCheckType[],
): Promise<void> {
  for (const type of types) {
    await tx.execute(
      sql`INSERT INTO franchise.due_diligence_checks (tenant_id, application_id, check_type,
                                                       opened_by)
          VALUES (${tenantId}::uuid, ${applicationId}::uuid, ${type}, ${openedBy}::uuid)`,
    );
  }
}

/** Records a pending check's outcome; the check id, or undefined when no pending check matched. */
export async function recordCheck(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly applicationId: string;
    readonly checkType: DueDiligenceCheckType;
    readonly outcome: 'passed' | 'failed';
    readonly reviewerPersonId: string;
    readonly reasonCode: string;
    readonly evidenceFileId: string | null;
  },
): Promise<string | undefined> {
  const result = await tx.execute<{ id: string }>(
    sql`UPDATE franchise.due_diligence_checks
           SET status = ${input.outcome}, reviewer_person_id = ${input.reviewerPersonId}::uuid,
               outcome_reason_code = ${input.reasonCode},
               evidence_file_id = ${input.evidenceFileId}::uuid, decided_at = now(),
               row_version = row_version + 1, updated_at = now()
         WHERE tenant_id = ${input.tenantId}::uuid
           AND application_id = ${input.applicationId}::uuid
           AND check_type = ${input.checkType} AND status = 'pending'
     RETURNING id::text AS id`,
  );
  return result.rows[0]?.id;
}
