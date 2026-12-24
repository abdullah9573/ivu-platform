import type { FileContentType, FilePurpose } from '@ivu/contracts';

// The reviewed registry of file purposes (Milestone 1 task 6; data model 2.2
// `files`; threat model data classes; decision log 2026-12-21). The client
// names only a purpose; everything that decides how the file is stored,
// who may see it and how long it is kept comes from here, never from the
// request (threat model API-1). A new purpose is a reviewed code change,
// together with its contract value in @ivu/contracts.

/** File classification (data model 2.2; threat model data classes). */
export type FileClassification = 'public' | 'internal' | 'confidential' | 'sensitive';

/** What a purpose fixes. */
export interface FilePurposeDefinition {
  /** The module the document belongs to (`core.files.module`). */
  readonly module: string;
  readonly classification: FileClassification;
  /** A data category of privacy.retention_rules (data model 2.3). */
  readonly retentionCategory: string;
  /** The types an upload for this purpose may declare. */
  readonly contentTypes: readonly FileContentType[];
  /** The largest upload in bytes. */
  readonly maxBytes: number;
  /**
   * Who may upload for this purpose: besides core.file.upload (the route's
   * rule), the caller must hold one of these permissions on the tenant
   * (security review of task 6, S2). They are the permissions of the
   * roles whose work the purpose serves, from the role catalog.
   */
  readonly uploadPermissions: readonly string[];
  /**
   * A self purpose (Milestone 1 task 19): a signed-in person uploads it for
   * themself on the HQ tenant through `/v1/me/files`, without any tenant
   * role. The tenant routes accept it only for holders of its
   * uploadPermissions (none for a purpose that is self only). The database
   * policies of migrations 20261222110400 and 20261223130250 allow self rows
   * of exactly these purposes.
   */
  readonly selfUpload?: boolean;
  /**
   * The reviewer read rule (Milestone 1 task 6b, milestone Decisions 53):
   * the permissions of the approvers who may download a file of this
   * purpose, read-only, on the file's tenant (an HQ grant that inherits
   * down reaches a franchise's file). A code alone is never enough: the
   * owning module must also find an open case the file is evidence of and
   * that the caller may decide (issueReviewerDownload()). Empty or absent:
   * nobody but the uploader downloads it through the files module. Never
   * set for a sensitive purpose, which has its own audited reader.
   */
  readonly reviewPermissions?: readonly string[];

  /**
   * A generated purpose (Milestone 1 task 58): only the server writes it,
   * through storeGeneratedFile(); no route uploads it (uploadPermissions
   * stays empty and selfUpload unset). The worker checks it like any upload.
   */
  readonly generated?: boolean;
}

const MIB = 1024 * 1024;

/**
 * Every purpose of Milestone 1. Retention categories are placeholder codes
 * until privacy.retention_rules exist (decision log 2026-12-21). The one
 * `sensitive` purpose is the applicant's identity document (task 24,
 * milestone Decisions 51): its object key is under its own prefix, only its
 * uploader reads it (staff access by assignment through an audited reader
 * comes with the identity check of task 26, threat model "Sensitive" row,
 * 02 D15), and its uploads are refused where sensitive storage is not set
 * up: a sensitive purpose must sign `x-amz-server-side-encryption=aws:kms`
 * and the per-class key id into the upload policy (S3 default encryption is
 * per bucket, not per prefix), which comes with the AWS key setup
 * (`TODO(M1-14)`); until then only development and test accept them.
 */
export const FILE_PURPOSES: Readonly<Record<FilePurpose, FilePurposeDefinition>> = {
  // Due-diligence evidence of a franchise application (FMS-05, task 19).
  'franchise.due_diligence': {
    module: 'franchise',
    classification: 'confidential',
    retentionCategory: 'franchise_due_diligence',
    contentTypes: ['application/pdf', 'image/png', 'image/jpeg'],
    maxBytes: 20 * MIB,
    // due_diligence_reviewer and franchise_director (HQ).
    uploadPermissions: ['franchise.due_diligence.record', 'franchise.application.decide'],
    // The HQ decider reads the checks' evidence of an application in due
    // diligence (task 6b).
    reviewPermissions: ['franchise.application.decide'],
  },
  // A signed franchise agreement (FMS-06, task 20; Milestone 1 Q-19: upload
  // plus two HQ approvals until an e-signature provider is chosen).
  'franchise.agreement': {
    module: 'franchise',
    classification: 'confidential',
    retentionCategory: 'franchise_contract',
    contentTypes: ['application/pdf'],
    maxBytes: 20 * MIB,
    // franchise_director (HQ), who approves agreements.
    uploadPermissions: ['franchise.agreement.approve'],
    // The second HQ approver reads the signed document (task 6b, Q-19).
    reviewPermissions: ['franchise.agreement.approve'],
  },
  // An applicant's academic evidence: transcripts, certificates and English
  // tests (CMS-ADM-02/03, task 24). Never an identity document (task 6
  // decision (e), milestone Decisions 51): those have their own purpose.
  'admissions.evidence': {
    module: 'admissions',
    classification: 'confidential',
    retentionCategory: 'admissions_evidence',
    contentTypes: ['application/pdf', 'image/png', 'image/jpeg'],
    maxBytes: 10 * MIB,
    // counsellor (franchise) and admissions_officer (HQ) on tenant routes.
    uploadPermissions: ['admissions.application.review', 'admissions.eligibility_exception.decide'],
    // The applicant uploads their own through /v1/me/files (task 24, task
    // 40 decision (4)).
    selfUpload: true,
  },
  // An applicant's identity document (CMS-ADM-02; milestone Decisions 51):
  // sensitive (threat model 3.1, 02 D15), malware-scanned like every file,
  // with its own retention category, read by its uploader and, through the
  // audited staff reader of task 26, by the HQ identity officer only.
  // Nobody uploads it on a tenant route.
  // TODO(M1-46): the short retention period of this category (a rule in
  // refdata/privacy.json, pending legal review) and its purge after the
  // identity check (task 26) has ended the document's purpose.
  'admissions.identity_document': {
    module: 'admissions',
    classification: 'sensitive',
    retentionCategory: 'admissions_identity_document',
    contentTypes: ['application/pdf', 'image/png', 'image/jpeg'],
    maxBytes: 10 * MIB,
    uploadPermissions: [],
    selfUpload: true,
  },
  // A franchise applicant's own documents (FMS-05, task 19): the legal
  // entity, business plan, references, funding evidence, jurisdictional and
  // ownership documents. Uploaded in self scope; HQ reviewers see the
  // attachment on the application.
  'franchise.application': {
    module: 'franchise',
    classification: 'confidential',
    retentionCategory: 'franchise_application',
    contentTypes: ['application/pdf', 'image/png', 'image/jpeg'],
    maxBytes: 20 * MIB,
    // Nobody uploads it on a tenant route: only the applicant, for themself.
    uploadPermissions: [],
    selfUpload: true,
    // No reviewer read yet: HQ downloads of an applicant's own documents
    // wait for the nosniff header of task 12 (owner decision 2026-12-22 (2)).
    // TODO(M1-12): add `franchise.application.read` reviewers with it.
  },
  // Evidence of an onboarding checklist or HEF item (FMS-07, Decisions 30;
  // task 21): compliance documents, refund rules, complaints routes, HEF
  // validations. Uploaded by HQ in the franchise tenant.
  'franchise.onboarding_evidence': {
    module: 'franchise',
    classification: 'confidential',
    retentionCategory: 'franchise_onboarding',
    contentTypes: ['application/pdf', 'image/png', 'image/jpeg'],
    maxBytes: 20 * MIB,
    // franchise_director (HQ), who runs onboarding and activation.
    uploadPermissions: ['franchise.lifecycle.activate'],
    // The activation approver, who prepared none of the onboarding (task 6b).
    reviewPermissions: ['franchise.lifecycle.activate'],
  },
  // A training or certification record of a staff member (OPS-05, task 21).
  // Background check documents are special-category data and have no
  // purpose (threat model 3.1): only the outcome is recorded.
  'franchise.staff_check': {
    module: 'franchise',
    classification: 'confidential',
    retentionCategory: 'franchise_staff_check',
    contentTypes: ['application/pdf', 'image/png', 'image/jpeg'],
    maxBytes: 10 * MIB,
    // franchise_admin and the HQ staff admins, who manage staff memberships.
    uploadPermissions: ['core.membership.manage'],
    // The activation approver checks staff training (OPS-05, task 6b).
    reviewPermissions: ['franchise.lifecycle.activate'],
  },
  // A franchise's teach-out (continuity) plan (REG-06, HEF-12, task 21).
  'franchise.teach_out_plan': {
    module: 'franchise',
    classification: 'confidential',
    retentionCategory: 'franchise_teach_out',
    contentTypes: ['application/pdf'],
    maxBytes: 20 * MIB,
    uploadPermissions: ['franchise.lifecycle.activate'],
    // The second HQ person who approves the plan (task 6b).
    reviewPermissions: ['franchise.lifecycle.activate'],
  },
  // The bank letter or escrow statement that evidences the teach-out
  // funding HQ holds (Decisions 37, task 21).
  'franchise.teach_out_funding': {
    module: 'franchise',
    classification: 'confidential',
    retentionCategory: 'franchise_teach_out',
    contentTypes: ['application/pdf'],
    maxBytes: 20 * MIB,
    uploadPermissions: ['franchise.lifecycle.activate'],
    // HQ finance, who checks the funding (owner decision 2026-12-23, task 6b).
    reviewPermissions: ['franchise.funding.check'],
  },
  // Evidence that a renewal remediation item was put right (FMS-10, task
  // 50): compliance documents, policies, audit responses. Uploaded in the
  // franchise tenant by HQ or by the franchise admin.
  'franchise.remediation_evidence': {
    module: 'franchise',
    classification: 'confidential',
    retentionCategory: 'franchise_renewal',
    contentTypes: ['application/pdf', 'image/png', 'image/jpeg'],
    maxBytes: 20 * MIB,
    // franchise_director (HQ), who works renewals, and the franchise admin
    // for the items HQ assigned to the franchise (owner decision 2026-12-24).
    uploadPermissions: ['franchise.renewal.manage', 'franchise.remediation_evidence.submit'],
  },
  // A payment provider's statement file (FINF-05, task 32): plain CSV text
  // in the provider's format, parsed by the finance module's StatementParser
  // only once the file is available (clean scan). Small: the import reads it
  // in the request, under the parser's row cap.
  'finance.provider_statement': {
    module: 'finance',
    classification: 'confidential',
    retentionCategory: 'finance_provider_statement',
    contentTypes: ['text/csv'],
    maxBytes: 1 * MIB,
    // hq_finance_officer (HQ), who imports statements.
    uploadPermissions: ['finance.reconciliation.manage'],
  },
  // An enrolment letter (CMS-SIS-06, task 58): a PDF the API generates from
  // the student record when the registrar approves the request, stored on
  // the HQ tenant with the student as owner and served only to the student
  // through the sis module once the worker's checks made it available.
  'sis.enrolment_letter': {
    module: 'sis',
    classification: 'confidential',
    retentionCategory: 'sis_enrolment_letter',
    contentTypes: ['application/pdf'],
    maxBytes: 1 * MIB,
    uploadPermissions: [],
    generated: true,
  },
};

/** The definition of a purpose (every contract value has one). */
export function filePurpose(purpose: FilePurpose): FilePurposeDefinition {
  return FILE_PURPOSES[purpose];
}
