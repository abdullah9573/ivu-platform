import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  AcceptPrivacyNoticeRequest,
  AdmissionsDocument,
  AdmissionsDocumentKind,
  Application,
  ApplicationEvent,
  ApplicationPrivacyNotice,
  ApplicationStatus,
  ApplicationSummary,
  AttachAdmissionsDocumentRequest,
  CreateApplicationRequest,
  FormAnswers,
  ReassignApplicationRequest,
  SaveApplicationDraftRequest,
  StaffApplication,
  StaffApplicationSummary,
} from '@ivu/contracts';
import { FormAnswersSchema } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { checkEnrollmentGate } from '../../../compliance/index.js';
import { readFileFacts, type FileFacts } from '../../../files/index.js';
import {
  indexOwnIdentity,
  readOwnDataKeyId,
  readOwnVerifiedEmail,
  unindexOwnIdentity,
} from '../../../identity/index.js';
import { readIntakeFacts } from '../../../sis/index.js';
import {
  HQ_TENANT_ID,
  KeyStoreError,
  executeIdempotent,
  getCorrelationId,
  normalizeEmail,
  personKeyId,
  storedCiphertext,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import { catalogGateRequest } from '../../catalog/domain/catalog-rules.js';
import { flagDuplicatePersons } from '../../duplicate-persons/application/duplicate-persons.js';
import { databaseRefusal } from '../../leads/application/lead-errors.js';
import {
  allowedApplicantActions,
  applicantGateCode,
  birthDateInFuture,
  isUnderMinimumAge,
  missingForSubmission,
  purposeForKind,
  utcDate,
} from '../domain/application-rules.js';

// Applications and their documents (Milestone 1 task 24; SRS CMS-ADM-02,
// OPS-02, REG-01, REG-02; data model 2.6, 2.19.4; database design D3, D9,
// D14; milestone Decisions 17, 51; decision log 2026-12-23).
//
// The applicant has no tenant scope: every applicant transaction carries
// only their person id, and the database's self policies admit their own
// applications only, so anyone else's answers 404 (data model 4.3). The
// application is started from a published catalog entry; the server takes
// the intake, the program and (at submission) the handling franchise from
// it, never from the request, and runs the enrollment gate before the
// draft and again before the submission (REG-01, REG-02, HEF-01; no
// override). The draft lives only on the server (Decisions 17). Its
// answers are encrypted under the person's own data key (D14), so erasure
// crypto-shreds them; the database therefore cannot read them, and the
// rules on them (completeness, minimum age, country of residence in the
// entry's market) are checked here before the submission definer runs.
//
// Each read of another module runs in a transaction of its own (D9): the
// catalog entry through admissions' public reader, the intake through sis,
// the gate through compliance, the files through the files module, the
// person's key and email through core. The admissions write then runs in
// one transaction with the module's own idempotency key.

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
export interface ApplicationOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly application: Application;
}

/** A staff member and their server-side scope (loadCallerAccess). */
export interface ApplicationStaffCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** A clock, so tests never depend on the real date (tests rule). */
export type ApplicationClock = () => Date;

const systemClock: ApplicationClock = () => new Date();

function selfContext(caller: ApplicantCaller): TransactionContext {
  return { tenantIds: [], personId: caller.personId, scopeAll: false };
}

/**
 * A staff transaction: the path's tenant only (TEN-01), or, for HQ's
 * reassignment, the caller's whole scope (an HQ role that inherits down
 * reaches every franchise's applications).
 */
function staffContext(
  caller: ApplicationStaffCaller,
  tenantId: string,
  wholeScope = false,
): TransactionContext {
  // The guard answered 404 outside the scope already; this keeps the rule.
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return {
    tenantIds: wholeScope ? caller.tenantIds : [tenantId],
    personId: caller.personId,
    scopeAll: false,
  };
}

function iso(value: unknown): string {
  return new Date(value as string | Date).toISOString();
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

function auditRoute(request: IdempotencyRequest): string {
  // The audit column takes the route template only, without the method.
  return request.route.replace(/^[A-Z]+ /, '');
}

async function auditApplication(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly personId: string;
    readonly action: string;
    readonly applicationId: string;
    readonly route: string;
    readonly reasonCode?: string;
    /** The tenant the event is about (a reassignment names both, task 24 review). */
    readonly targetTenantId?: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId: input.tenantId,
    occurredAt: new Date(),
    category: 'api_activity',
    action: input.action,
    outcome: 'success',
    severity: 'info',
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    actor: { type: 'person', id: input.personId },
    target: {
      type: 'admissions.application',
      id: input.applicationId,
      ...(input.targetTenantId === undefined ? {} : { tenantId: input.targetTenantId }),
    },
    route: input.route,
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

// ---------------------------------------------------------------------------
// Database refusals
// ---------------------------------------------------------------------------

/** Database refusal prefixes of the application paths with their problem. */
const REFUSALS: Readonly<Record<string, { readonly status: 403 | 404 | 409 | 422 | 429 }>> = {
  'admissions.application_not_found': { status: 404 },
  'admissions.application_self_only': { status: 404 },
  'admissions.application_bare_draft': { status: 403 },
  'admissions.application_field_locked': { status: 403 },
  'admissions.application_not_editable': { status: 409 },
  'admissions.application_status_invalid': { status: 409 },
  'admissions.application_incomplete': { status: 422 },
  'admissions.catalog_entry_not_open': { status: 409 },
  'admissions.notice_not_valid': { status: 422 },
  'admissions.application_limit': { status: 429 },
  'admissions.document_limit': { status: 429 },
  'admissions.reassign_not_allowed': { status: 403 },
  // A legal hold covers the person or the handling tenant (task 25): a
  // neutral code that never names the hold (SEC-08).
  'admissions.reassignment_blocked': { status: 409 },
  'admissions.reassign_reason_invalid': { status: 422 },
  'admissions.reassign_same_tenant': { status: 409 },
  // A declined offer closes its intake to the person (Decisions 50, task 27).
  'admissions.application_intake_declined': { status: 409 },
};

/** A fixed problem for a refusal of the application paths; anything else unchanged. */
export function applicationProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const refusal = databaseRefusal(error);
  if (refusal === undefined) return error;
  if (refusal.sqlState === '23505') {
    if (refusal.constraint === 'applications_one_live_per_intake') {
      return new ConflictException({ code: 'admissions.application_exists' });
    }
    if (refusal.constraint === 'application_documents_file_once') {
      return new ConflictException({ code: 'admissions.document_already_attached' });
    }
  }
  if (refusal.sqlState === '40P01' || refusal.sqlState === '40001') {
    return new ConflictException({ code: 'admissions.retry' });
  }
  const known = refusal.prefix === undefined ? undefined : REFUSALS[refusal.prefix];
  if (known === undefined || refusal.prefix === undefined) return error;
  const code = refusal.prefix;
  switch (known.status) {
    case 403:
      return new ForbiddenException({ code });
    case 404:
      return new NotFoundException();
    case 409:
      return new ConflictException({ code });
    case 422:
      return new UnprocessableEntityException({ code });
    case 429:
      return new HttpException({ code }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw applicationProblem(error);
  }
}

// ---------------------------------------------------------------------------
// Rows and views
// ---------------------------------------------------------------------------

interface ApplicationRow extends Record<string, unknown> {
  id: string;
  person_id: string;
  catalog_entry_id: string;
  intake_id: string;
  program_version_id: string;
  handling_tenant_id: string | null;
  lead_id: string | null;
  application_number: string | null;
  policy_version_id: string | null;
  policy_accepted_at: string | Date | null;
  answers_dek_id: string | null;
  form_answers_enc: Buffer | null;
  status: ApplicationStatus;
  submitted_at: string | Date | null;
  row_version: number;
  created_at: string | Date;
  updated_at: string | Date;
}

const APPLICATION_COLUMNS = sql`a.id::text, a.person_id::text, a.catalog_entry_id::text,
  a.intake_id::text, a.program_version_id::text, a.handling_tenant_id::text, a.lead_id::text,
  a.application_number, a.policy_version_id::text, a.policy_accepted_at, a.answers_dek_id::text,
  a.form_answers_enc, a.status, a.submitted_at, a.row_version, a.created_at, a.updated_at`;

async function applicationRow(
  tx: ContextTransaction,
  applicationId: string,
  lock = false,
): Promise<ApplicationRow | undefined> {
  const result = await tx.execute<ApplicationRow>(
    lock
      ? sql`SELECT ${APPLICATION_COLUMNS} FROM admissions.applications a
             WHERE a.id = ${applicationId}::uuid FOR NO KEY UPDATE`
      : sql`SELECT ${APPLICATION_COLUMNS} FROM admissions.applications a
             WHERE a.id = ${applicationId}::uuid`,
  );
  return result.rows[0];
}

/** The caller's own application, or 404 (RLS shows only their own; the check repeats it). */
async function ownRow(
  tx: ContextTransaction,
  caller: ApplicantCaller,
  applicationId: string,
  lock = false,
): Promise<ApplicationRow> {
  const row = await applicationRow(tx, applicationId, lock);
  if (row === undefined || row.person_id !== caller.personId) throw new NotFoundException();
  return row;
}

interface DocumentRow extends Record<string, unknown> {
  id: string;
  kind: AdmissionsDocumentKind;
  file_id: string;
  created_at: string | Date;
}

async function documentRows(tx: ContextTransaction, applicationId: string): Promise<DocumentRow[]> {
  const result = await tx.execute<DocumentRow>(
    sql`SELECT d.id::text, d.kind, d.file_id::text, d.created_at
          FROM admissions.application_documents d
         WHERE d.application_id = ${applicationId}::uuid
         ORDER BY d.created_at, d.id`,
  );
  return result.rows;
}

/** The attached documents as one comparable value: id, kind and file of each. */
function documentSnapshot(rows: readonly DocumentRow[]): string {
  return rows
    .map((row) => `${row.id}:${row.kind}:${row.file_id}`)
    .sort()
    .join(',');
}

interface HistoryRow extends Record<string, unknown> {
  entity_type: string;
  to_status: ApplicationStatus;
  effective_at: string | Date;
}

async function historyRows(tx: ContextTransaction, applicationId: string): Promise<HistoryRow[]> {
  const result = await tx.execute<HistoryRow>(
    sql`SELECT h.entity_type, h.to_status, h.effective_at
          FROM admissions.status_history h
         WHERE h.tenant_id = ${HQ_TENANT_ID}::uuid
           AND h.entity_type IN ('admissions.application', 'admissions.application_handler')
           AND h.entity_id = ${applicationId}::uuid
         ORDER BY h.effective_at, h.id`,
  );
  return result.rows;
}

function toHistory(rows: readonly HistoryRow[]): ApplicationEvent[] {
  return rows.map((row) => ({
    kind: row.entity_type === 'admissions.application_handler' ? 'reassigned' : 'status',
    status: row.to_status,
    at: iso(row.effective_at),
  }));
}

function toDocuments(
  rows: readonly DocumentRow[],
  facts: ReadonlyMap<string, FileFacts>,
): AdmissionsDocument[] {
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    fileId: row.file_id,
    fileStatus: facts.get(row.file_id)?.status ?? 'unknown',
    attachedAt: iso(row.created_at),
  }));
}

/**
 * The draft answers, decrypted for `reader`; null when there are none or
 * the person's key is gone (erasure crypto-shredded them, D14). A key
 * store that is not configured still fails (503).
 */
async function decryptAnswers(
  keyStore: PersonalDataKeyStore,
  reader: string,
  row: ApplicationRow,
): Promise<FormAnswers | null> {
  if (row.form_answers_enc === null || row.answers_dek_id === null) return null;
  let plain: Buffer;
  try {
    plain = await keyStore.decrypt(
      { kind: 'person', id: reader },
      storedCiphertext(row.answers_dek_id, row.form_answers_enc),
    );
  } catch (error) {
    if (error instanceof KeyStoreError && error.message !== 'keystore.not_configured') return null;
    throw error;
  }
  const parsed = FormAnswersSchema.safeParse(JSON.parse(plain.toString('utf8')));
  return parsed.success ? parsed.data : null;
}

/** Reads the facts of the application's files in a files transaction (D9). */
function documentFacts(
  db: Database,
  context: TransactionContext,
  documents: readonly DocumentRow[],
): Promise<ReadonlyMap<string, FileFacts>> {
  // Every applicant upload lives on the HQ tenant (self files, task 19).
  return readFileFacts(
    db,
    context,
    HQ_TENANT_ID,
    documents.map((document) => document.file_id),
  );
}

/** Reads the caller's own application in full. */
export async function readOwnApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicantCaller,
  applicationId: string,
): Promise<Application> {
  const context = selfContext(caller);
  const { row, documents, history, liveOffer } = await withTransactionContext(
    db,
    context,
    async (tx) => {
      const own = await ownRow(tx, caller, applicationId);
      // A live (issued or accepted) offer is answered, never withdrawn (task 27).
      const live = await tx.execute<{ live: boolean }>(
        sql`SELECT EXISTS (SELECT 1 FROM admissions.offers o
                          WHERE o.application_id = ${applicationId}::uuid
                            AND o.status IN ('issued', 'accepted')) AS live`,
      );
      return {
        row: own,
        documents: await documentRows(tx, applicationId),
        history: await historyRows(tx, applicationId),
        liveOffer: live.rows[0]?.live === true,
      };
    },
  );
  const facts = await documentFacts(db, context, documents);
  const accepted = row.policy_version_id !== null;
  return {
    id: row.id,
    applicationNumber: row.application_number,
    catalogEntryId: row.catalog_entry_id,
    intakeId: row.intake_id,
    programVersionId: row.program_version_id,
    status: row.status,
    formAnswers: await decryptAnswers(keyStore, caller.personId, row),
    privacyNoticeVersionId: row.policy_version_id,
    privacyNoticeAcceptedAt: isoOrNull(row.policy_accepted_at),
    documents: toDocuments(documents, facts),
    history: toHistory(history),
    allowedActions: allowedApplicantActions(row.status, accepted, liveOffer),
    rowVersion: Number(row.row_version),
    submittedAt: isoOrNull(row.submitted_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toSummary(row: ApplicationRow): ApplicationSummary {
  return {
    id: row.id,
    applicationNumber: row.application_number,
    catalogEntryId: row.catalog_entry_id,
    intakeId: row.intake_id,
    programVersionId: row.program_version_id,
    status: row.status,
    submittedAt: isoOrNull(row.submitted_at),
    updatedAt: iso(row.updated_at),
  };
}

/** One page of the caller's own applications, newest first (`limit + 1` rows read). */
export async function listOwnApplications(
  db: Database,
  caller: ApplicantCaller,
  query: {
    readonly limit: number;
    readonly beforeId?: string;
    readonly status?: ApplicationStatus;
  },
): Promise<ApplicationSummary[]> {
  const rows = await withTransactionContext(db, selfContext(caller), async (tx) => {
    const result = await tx.execute<ApplicationRow>(
      sql`SELECT ${APPLICATION_COLUMNS} FROM admissions.applications a
           WHERE a.person_id = ${caller.personId}::uuid
             ${query.beforeId === undefined ? sql`` : sql`AND a.id < ${query.beforeId}::uuid`}
             ${query.status === undefined ? sql`` : sql`AND a.status = ${query.status}`}
           ORDER BY a.id DESC
           LIMIT ${query.limit + 1}`,
    );
    return result.rows;
  });
  return rows.map(toSummary);
}

async function respond(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicantCaller,
  outcome: IdempotentOutcome<string>,
): Promise<ApplicationOutcome> {
  const applicationId = outcome.result.resourceId;
  if (applicationId === null) throw new Error('admissions.result_invalid');
  return {
    outcome,
    application: await readOwnApplication(db, keyStore, caller, applicationId),
  };
}

// ---------------------------------------------------------------------------
// The catalog entry, the intake and the gate
// ---------------------------------------------------------------------------

interface EntryFacts {
  readonly entryId: string;
  readonly tenantId: string;
  readonly programVersionId: string;
  readonly intakeId: string;
  readonly countryCode: string;
  readonly deliveryMode: 'online' | 'support_centre' | 'hybrid';
}

/** A catalog entry published now, through admissions' public reader (task 22). */
async function publishedEntry(
  db: Database,
  context: TransactionContext,
  entryId: string,
): Promise<EntryFacts | undefined> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      tenant_id: string;
      program_version_id: string;
      intake_id: string;
      country_code: string;
      delivery_mode: EntryFacts['deliveryMode'];
    }>(
      sql`SELECT e.tenant_id::text, e.program_version_id::text, e.intake_id::text,
                 e.country_code, e.delivery_mode
            FROM admissions.published_catalog_entry(${entryId}::uuid) e`,
    );
    const row = result.rows[0];
    return row === undefined
      ? undefined
      : {
          entryId,
          tenantId: row.tenant_id,
          programVersionId: row.program_version_id,
          intakeId: row.intake_id,
          countryCode: row.country_code,
          deliveryMode: row.delivery_mode,
        };
  });
}

/** The current notice version of a market (admissions.current_application_notice()). */
async function currentNotice(tx: ContextTransaction, countryCode: string): Promise<string | null> {
  const result = await tx.execute<{ id: string | null }>(
    sql`SELECT admissions.current_application_notice(${countryCode})::text AS id`,
  );
  return result.rows[0]?.id ?? null;
}

/** The notice the applicant accepted is no longer the current one: accept it again. */
function noticeOutdated(): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code: 'admissions.notice_not_valid',
    errors: [{ path: 'privacyNotice', code: 'outdated' }],
  });
}

/** The intake still takes applications (its deadline, sis, D9). */
async function assertIntakeOpen(
  db: Database,
  context: TransactionContext,
  intakeId: string,
  now: Date,
): Promise<void> {
  const intake = (await readIntakeFacts(db, context, [intakeId])).get(intakeId);
  if (intake === undefined || intake.applicationDeadline.getTime() <= now.getTime()) {
    throw new ConflictException({ code: 'admissions.intake_closed' });
  }
}

/**
 * The enrollment gate for selling this entry's program to the applicant
 * (REG-01, REG-02, HEF-01; no override, OPS-03). A refusal is audited by
 * the gate with its own code; the applicant gets one of three coarse codes.
 */
async function assertGateAllows(
  db: Database,
  caller: ApplicantCaller,
  entry: EntryFacts,
): Promise<void> {
  const decision = await checkEnrollmentGate(
    db,
    { context: selfContext(caller), actor: { type: 'person', id: caller.personId } },
    catalogGateRequest(entry),
  );
  if (!decision.allowed) {
    throw new ConflictException({ code: applicantGateCode(decision.reasonCode) });
  }
}

// ---------------------------------------------------------------------------
// Applicant writes
// ---------------------------------------------------------------------------

/**
 * Starts a draft from a published catalog entry (POST /v1/me/applications).
 * The entry must be published, its intake open and the gate must allow the
 * sale; the database copies the intake and program from the entry again.
 */
export async function createApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  body: CreateApplicationRequest,
  now: ApplicationClock = systemClock,
): Promise<ApplicationOutcome> {
  const { caller } = write;
  const context = selfContext(caller);
  const replay = await withTransactionContext(db, context, async (tx) => {
    const found = await tx.execute<{ replay: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM admissions.idempotency_keys k
                          WHERE k.tenant_id = ${HQ_TENANT_ID}::uuid
                            AND k.principal_id = ${caller.personId}::uuid
                            AND k.key = ${write.idempotency.key}) AS replay`,
    );
    return found.rows[0]?.replay === true;
  });
  // A replay is answered from its key below, without a second gate check.
  if (!replay) {
    const entry = await publishedEntry(db, context, body.catalogEntryId);
    if (entry === undefined) {
      throw new UnprocessableEntityException({ code: 'admissions.catalog_entry_not_open' });
    }
    await assertIntakeOpen(db, context, entry.intakeId, now());
    await assertGateAllows(db, caller, entry);
  }
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        const inserted = await tx.execute<{ id: string }>(
          sql`INSERT INTO admissions.applications (person_id, catalog_entry_id)
              VALUES (${caller.personId}::uuid, ${body.catalogEntryId}::uuid)
              RETURNING id::text`,
        );
        const id = inserted.rows[0]?.id;
        if (id === undefined) throw new Error('admissions.insert_result_invalid');
        await auditApplication(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action: 'admissions.application.created',
          applicationId: id,
          route: auditRoute(write.idempotency),
        });
        return {
          result: { statusCode: 201, resourceType: 'admissions.application', resourceId: id },
          value: id,
        };
      },
      { keySchema: 'admissions' },
    ),
  );
  return respond(db, keyStore, caller, outcome);
}

/** The person's own data key, read through the identity module (D9). */
async function personKey(db: Database, caller: ApplicantCaller): Promise<string> {
  const dekId = await readOwnDataKeyId(db, caller.personId);
  if (dekId === undefined) throw new NotFoundException();
  return dekId;
}

/** One applicant write on their own application, with its key and audit event. */
async function applicantWrite(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  action: string,
  work: (tx: ContextTransaction, row: ApplicationRow) => Promise<void>,
): Promise<ApplicationOutcome> {
  const { caller } = write;
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      selfContext(caller),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        const row = await ownRow(tx, caller, applicationId, true);
        await work(tx, row);
        await auditApplication(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action,
          applicationId,
          route: auditRoute(write.idempotency),
        });
        return {
          result: {
            statusCode: 200,
            resourceType: 'admissions.application',
            resourceId: applicationId,
          },
          value: applicationId,
        };
      },
      { keySchema: 'admissions' },
    ),
  );
  return respond(db, keyStore, caller, outcome);
}

function assertDraftVersion(row: ApplicationRow, rowVersion: number): void {
  if (row.status !== 'draft') {
    throw new ConflictException({ code: 'admissions.application_not_editable' });
  }
  if (Number(row.row_version) !== rowVersion) {
    throw new ConflictException({ code: 'admissions.version_conflict' });
  }
}

/**
 * Saves the draft answers (the whole set replaces the old one), encrypted
 * under the person's own key (D14), naming the row version read.
 */
export async function saveDraft(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  body: SaveApplicationDraftRequest,
  now: ApplicationClock = systemClock,
): Promise<ApplicationOutcome> {
  const birthDate = body.formAnswers.birthDate;
  if (birthDate !== null && birthDateInFuture(birthDate, utcDate(now()))) {
    throw new UnprocessableEntityException({
      code: 'admissions.answers_invalid',
      errors: [{ path: 'formAnswers.birthDate', code: 'too_big' }],
    });
  }
  const dekId = await personKey(db, write.caller);
  const sealed = (
    await keyStore.encrypt(
      personKeyId(dekId),
      Buffer.from(JSON.stringify(body.formAnswers), 'utf8'),
    )
  ).bytes;
  return applicantWrite(
    db,
    keyStore,
    write,
    applicationId,
    'admissions.application.draft_saved',
    async (tx, row) => {
      assertDraftVersion(row, body.rowVersion);
      await tx.execute(
        sql`UPDATE admissions.applications
               SET form_answers_enc = ${Buffer.from(sealed)}, answers_dek_id = ${dekId}::uuid
             WHERE id = ${applicationId}::uuid`,
      );
    },
  );
}

interface NoticeRow extends Record<string, unknown> {
  id: string;
  title: string;
  version_no: number;
  locale: string;
  effective_from: string;
  file_id: string | null;
}

/**
 * The privacy notice for application processing in effect now for the
 * market of the application's entry: the version for the entry's country
 * first, then one for all countries; the latest in effect wins (data model
 * 2.3). The applicant may accept only this one, and must accept it again
 * before submitting once a newer one is in effect.
 */
export async function readPrivacyNotice(
  db: Database,
  caller: ApplicantCaller,
  applicationId: string,
): Promise<ApplicationPrivacyNotice> {
  const context = selfContext(caller);
  const entryId = await withTransactionContext(
    db,
    context,
    async (tx) => (await ownRow(tx, caller, applicationId)).catalog_entry_id,
  );
  const entry = await publishedEntry(db, context, entryId);
  if (entry === undefined)
    throw new ConflictException({ code: 'admissions.catalog_entry_not_open' });
  // One selection for serving, accepting and submitting: the database's
  // admissions.current_application_notice() (commit review of task 24).
  const notice = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<NoticeRow>(
      sql`SELECT v.id::text, n.title, v.version_no, v.locale, v.effective_from::text,
                 v.file_id::text
            FROM privacy.notice_versions v
            JOIN privacy.notices n ON n.id = v.notice_id
           WHERE v.id = admissions.current_application_notice(${entry.countryCode})`,
    );
    return result.rows[0];
  });
  // Production has no applicant notice until the owner publishes its text
  // (as for leads, task 23): no application can be sent before it exists.
  if (notice === undefined) throw new ConflictException({ code: 'admissions.notice_unavailable' });
  return {
    noticeVersionId: notice.id,
    title: notice.title,
    versionNo: Number(notice.version_no),
    locale: notice.locale,
    effectiveFrom: notice.effective_from,
    fileId: notice.file_id,
  };
}

/**
 * Records that the applicant read this notice version: only the current one
 * of the entry's market (422 `admissions.notice_not_valid` otherwise; the
 * guard checks it again).
 */
export async function acceptPrivacyNotice(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  body: AcceptPrivacyNoticeRequest,
): Promise<ApplicationOutcome> {
  return applicantWrite(
    db,
    keyStore,
    write,
    applicationId,
    'admissions.application.privacy_notice_accepted',
    async (tx, row) => {
      assertDraftVersion(row, body.rowVersion);
      // Only the current notice of the entry's market (the selection that
      // readPrivacyNotice() serves; the guard checks it again on a change).
      const market = await tx.execute<{ country_code: string }>(
        sql`SELECT e.country_code FROM admissions.published_catalog_entry(${row.catalog_entry_id}::uuid) e`,
      );
      const country = market.rows[0]?.country_code;
      if (country === undefined) {
        throw new ConflictException({ code: 'admissions.catalog_entry_not_open' });
      }
      if ((await currentNotice(tx, country)) !== body.noticeVersionId) {
        throw new UnprocessableEntityException({ code: 'admissions.notice_not_valid' });
      }
      await tx.execute(
        sql`UPDATE admissions.applications SET policy_version_id = ${body.noticeVersionId}::uuid
             WHERE id = ${applicationId}::uuid`,
      );
    },
  );
}

/**
 * Attaches one of the caller's own uploads to their draft. The file must be
 * theirs and of the purpose its kind demands: an identity document only
 * under `admissions.identity_document`, never as academic evidence, and
 * nothing else under it (milestone Decisions 51). A file still being
 * checked may be attached; the submission waits for it.
 */
export async function attachDocument(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  body: AttachAdmissionsDocumentRequest,
): Promise<ApplicationOutcome> {
  const { caller } = write;
  const facts = await readFileFacts(db, selfContext(caller), HQ_TENANT_ID, [body.fileId]);
  const file = facts.get(body.fileId);
  if (file === undefined || file.uploadedBy !== caller.personId) {
    throw new UnprocessableEntityException({ code: 'admissions.document_file_invalid' });
  }
  const purpose = purposeForKind(body.kind);
  if (file.purpose !== purpose) {
    throw new UnprocessableEntityException({ code: 'admissions.document_purpose_invalid' });
  }
  if (file.status === 'rejected') {
    throw new UnprocessableEntityException({ code: 'admissions.document_file_rejected' });
  }
  return applicantWrite(
    db,
    keyStore,
    write,
    applicationId,
    'admissions.application.document_attached',
    async (tx, row) => {
      if (row.status !== 'draft') {
        throw new ConflictException({ code: 'admissions.application_not_editable' });
      }
      await tx.execute(
        sql`INSERT INTO admissions.application_documents (application_id, kind, file_id,
                                                          file_purpose)
            VALUES (${applicationId}::uuid, ${body.kind}, ${body.fileId}::uuid, ${purpose})`,
      );
    },
  );
}

/** Removes a document from the caller's draft (404 for one that is not there). */
export async function detachDocument(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  documentId: string,
): Promise<ApplicationOutcome> {
  return applicantWrite(
    db,
    keyStore,
    write,
    applicationId,
    'admissions.application.document_detached',
    async (tx, row) => {
      if (row.status !== 'draft') {
        throw new ConflictException({ code: 'admissions.application_not_editable' });
      }
      const deleted = await tx.execute<{ id: string }>(
        sql`DELETE FROM admissions.application_documents
             WHERE id = ${documentId}::uuid AND application_id = ${applicationId}::uuid
            RETURNING id::text`,
      );
      if (deleted.rows.length === 0) throw new NotFoundException();
    },
  );
}

/** The lead blind index of the person's verified email (the key is outside the database). */
async function leadEmailIndex(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicantCaller,
): Promise<{ readonly hmac: Buffer; readonly keyVersion: number } | null> {
  const email = await readOwnVerifiedEmail(db, keyStore, caller.personId);
  if (email === undefined) return null;
  const index = await keyStore.blindIndex('lead_email', normalizeEmail(email));
  return { hmac: index.hmac, keyVersion: index.keyVersion };
}

/**
 * Brings the applicant's person links in line with the application's
 * handling tenant (core.link_applicant(), a core-only transaction, D9).
 * Safe to repeat; a replayed submission runs it again, so a link missed by
 * a failure is repaired.
 */
async function linkApplicant(
  db: Database,
  context: TransactionContext,
  applicationId: string,
): Promise<void> {
  await withTransactionContext(db, context, (tx) =>
    tx.execute(sql`SELECT core.link_applicant(${applicationId}::uuid)`),
  );
}

/**
 * Duplicate-person detection after a submission (Milestone 1 task 25; D14,
 * D23): the applicant's identity HMAC (their name and the birth date they
 * gave) goes to core in a core transaction, then admissions flags any
 * matching person to HQ in an admissions transaction (D9). Neither step
 * answers anything to the applicant, and the handling franchise never
 * sees a flag: the submission's answer is the same with or without a
 * match. Safe to repeat; a replayed submission runs it again, so a flag
 * missed by a failure is raised then.
 */
async function detectDuplicatePersonNow(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicantCaller,
  applicationId: string,
): Promise<void> {
  const row = await withTransactionContext(db, selfContext(caller), (tx) =>
    ownRow(tx, caller, applicationId),
  );
  if (row.status === 'draft' || row.status === 'withdrawn') return;
  const answers = await decryptAnswers(keyStore, caller.personId, row);
  if (answers?.birthDate == null) return;
  const indexed = await indexOwnIdentity(
    db,
    keyStore,
    caller.personId,
    applicationId,
    answers.birthDate,
  );
  if (indexed) await flagDuplicatePersons(db, caller.personId, applicationId);
}

const duplicateLogger = new Logger('Admissions');

/**
 * Runs detection without ever changing the submission's answer: a failure
 * (a key-store outage, a lock conflict) is logged with a code only and
 * never reaches the applicant, so no error tells them a match exists
 * (security and domain review of task 25). The worker's sweep
 * (`admissions-duplicate-persons`) raises a missed flag; a replay of the
 * submission sets a missed identity HMAC.
 */
async function detectDuplicatePerson(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicantCaller,
  applicationId: string,
): Promise<void> {
  try {
    await detectDuplicatePersonNow(db, keyStore, caller, applicationId);
  } catch {
    duplicateLogger.warn('admissions.duplicate_detection_failed');
  }
}

/** Test seams of the submission (never set by the routes). */
export interface SubmissionHooks {
  /**
   * Runs after the checks and before the locked submission, so a test can
   * change the draft in between (the race the locked re-check refuses).
   */
  readonly afterChecks?: () => Promise<void>;
}

/**
 * Submits a complete draft (CMS-ADM-02). Checked here, before the
 * submission definer: every missing piece (422 `admissions.application_incomplete`
 * with `errors`), the minimum age (422 `admissions.applicant_under_18`),
 * the country of residence in the entry's market (the delivery country of
 * an online sale is the applicant's, REG-01), the entry still published and
 * its intake open, the gate, and every attached file checked and clean.
 * The definer then sets the handling tenant from the entry, the number and
 * the conversion of the person's contacted lead there; the person link
 * follows in a core transaction.
 */
export async function submitApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  now: ApplicationClock = systemClock,
  hooks: SubmissionHooks = {},
): Promise<ApplicationOutcome> {
  const { caller } = write;
  const context = selfContext(caller);
  const draft = await withTransactionContext(db, context, async (tx) => ({
    row: await ownRow(tx, caller, applicationId),
    documents: await documentRows(tx, applicationId),
  }));
  // A replay or a submitted application goes straight to the idempotent
  // step, which answers from the stored key or refuses the transition.
  const checkedFiles = new Set(draft.documents.map((document) => document.file_id));
  // What was checked: the answers and notice (the row version) and every
  // document with its kind; the locked submission refuses any change made
  // meanwhile (review of task 24: a parallel save must never slip unchecked
  // answers through).
  const checkedVersion = Number(draft.row.row_version);
  const checkedDocuments = documentSnapshot(draft.documents);
  let leadIndex: { readonly hmac: Buffer; readonly keyVersion: number } | null = null;
  let marketCountry: string | null = null;
  if (draft.row.status === 'draft') {
    const answers = await decryptAnswers(keyStore, caller.personId, draft.row);
    const missing = missingForSubmission({
      answers,
      privacyNoticeAccepted: draft.row.policy_version_id !== null,
      documentKinds: draft.documents.map((document) => document.kind),
    });
    if (missing.length > 0 || answers === null) {
      throw new UnprocessableEntityException({
        code: 'admissions.application_incomplete',
        errors: missing,
      });
    }
    const today = utcDate(now());
    if (answers.birthDate !== null && isUnderMinimumAge(answers.birthDate, today)) {
      throw new UnprocessableEntityException({ code: 'admissions.applicant_under_18' });
    }
    const entry = await publishedEntry(db, context, draft.row.catalog_entry_id);
    if (entry === undefined || entry.intakeId !== draft.row.intake_id) {
      throw new ConflictException({ code: 'admissions.catalog_entry_not_open' });
    }
    if (answers.countryOfResidence !== entry.countryCode) {
      throw new UnprocessableEntityException({
        code: 'admissions.residence_outside_market',
        errors: [{ path: 'formAnswers.countryOfResidence', code: 'not_in_market' }],
      });
    }
    const current = await withTransactionContext(db, context, (tx) =>
      currentNotice(tx, entry.countryCode),
    );
    if (current === null || current !== draft.row.policy_version_id) throw noticeOutdated();
    marketCountry = entry.countryCode;
    await assertIntakeOpen(db, context, entry.intakeId, now());
    await assertGateAllows(db, caller, entry);
    const facts = await documentFacts(db, context, draft.documents);
    for (const fileId of checkedFiles) {
      const file = facts.get(fileId);
      if (file?.status !== 'available' || file.uploadedBy !== caller.personId) {
        throw new ConflictException({ code: 'admissions.documents_not_checked' });
      }
    }
    leadIndex = await leadEmailIndex(db, keyStore, caller);
  }
  await hooks.afterChecks?.();
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        const locked = await ownRow(tx, caller, applicationId, true);
        // A replay is answered from its key before this runs; a submitted
        // application is refused by the definer.
        if (locked.status === 'draft') {
          if (Number(locked.row_version) !== checkedVersion) {
            throw new ConflictException({ code: 'admissions.version_conflict' });
          }
          if (documentSnapshot(await documentRows(tx, applicationId)) !== checkedDocuments) {
            throw new ConflictException({ code: 'admissions.documents_changed' });
          }
          // The accepted notice is still the current one (a newer one may
          // have taken effect since the check).
          if (
            marketCountry === null ||
            (await currentNotice(tx, marketCountry)) !== locked.policy_version_id
          ) {
            throw noticeOutdated();
          }
        }
        await tx.execute(
          sql`SELECT s.application_number
                FROM admissions.submit_application(
                  ${applicationId}::uuid,
                  ${leadIndex === null ? null : leadIndex.hmac}::bytea,
                  ${leadIndex === null ? null : leadIndex.keyVersion}::integer) s`,
        );
        await auditApplication(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action: 'admissions.application.submitted',
          applicationId,
          route: auditRoute(write.idempotency),
        });
        return {
          result: {
            statusCode: 200,
            resourceType: 'admissions.application',
            resourceId: applicationId,
          },
          value: applicationId,
        };
      },
      { keySchema: 'admissions' },
    ),
  );
  await linkApplicant(db, context, applicationId);
  await detectDuplicatePerson(db, keyStore, caller, applicationId);
  return respond(db, keyStore, caller, outcome);
}

/**
 * Withdraws the caller's own application before a decision (the guard has
 * the steps); the handling franchise's access to the person ends with it
 * (core.link_applicant() closes the links of a withdrawn application).
 */
export async function withdrawApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
): Promise<ApplicationOutcome> {
  const withdrawn = await applicantWrite(
    db,
    keyStore,
    write,
    applicationId,
    'admissions.application.withdrawn',
    async (tx) => {
      await tx.execute(
        sql`UPDATE admissions.applications SET status = 'withdrawn'
             WHERE id = ${applicationId}::uuid`,
      );
    },
  );
  await linkApplicant(db, selfContext(write.caller), applicationId);
  // With no live application left, the person no longer matches as a
  // duplicate (task 25; data minimisation). The match also checks for a
  // live application itself, so a failure here is only logged.
  await unindexOwnIdentity(db, write.caller.personId).catch(() => {
    duplicateLogger.warn('admissions.identity_unindex_failed');
  });
  return withdrawn;
}

// ---------------------------------------------------------------------------
// Staff of the handling tenant
// ---------------------------------------------------------------------------

function toStaffSummary(row: ApplicationRow): StaffApplicationSummary {
  if (row.application_number === null || row.handling_tenant_id === null) {
    throw new Error('admissions.staff_row_invalid');
  }
  return {
    id: row.id,
    applicationNumber: row.application_number,
    personId: row.person_id,
    intakeId: row.intake_id,
    programVersionId: row.program_version_id,
    handlingTenantId: row.handling_tenant_id,
    status: row.status,
    submittedAt: iso(row.submitted_at),
    updatedAt: iso(row.updated_at),
  };
}

/** One page of the applications the tenant handles, newest first (`limit + 1` rows read). */
export async function listTenantApplications(
  db: Database,
  caller: ApplicationStaffCaller,
  tenantId: string,
  query: {
    readonly limit: number;
    readonly beforeId?: string;
    readonly status?: ApplicationStatus;
  },
): Promise<StaffApplicationSummary[]> {
  const rows = await withTransactionContext(db, staffContext(caller, tenantId), async (tx) => {
    const result = await tx.execute<ApplicationRow>(
      sql`SELECT ${APPLICATION_COLUMNS} FROM admissions.applications a
           WHERE a.handling_tenant_id = ${tenantId}::uuid
             AND a.status NOT IN ('draft', 'withdrawn')
             ${query.beforeId === undefined ? sql`` : sql`AND a.id < ${query.beforeId}::uuid`}
             ${query.status === undefined ? sql`` : sql`AND a.status = ${query.status}`}
           ORDER BY a.id DESC
           LIMIT ${query.limit + 1}`,
    );
    return result.rows;
  });
  return rows.map(toStaffSummary);
}

/**
 * One application the tenant handles (404 for any other, a draft or a
 * withdrawn one included). The answers are decrypted for the reader (metered per person)
 * and every read is audited, so `db` is the writer.
 */
export async function readTenantApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ApplicationStaffCaller,
  tenantId: string,
  applicationId: string,
): Promise<StaffApplication> {
  const context = staffContext(caller, tenantId);
  const { row, documents, history } = await withTransactionContext(db, context, async (tx) => {
    const found = await applicationRow(tx, applicationId);
    // A withdrawn application is no longer the franchise's (commit security
    // review of task 24; the database policy hides it too).
    if (
      found === undefined ||
      found.handling_tenant_id !== tenantId ||
      found.status === 'draft' ||
      found.status === 'withdrawn'
    ) {
      throw new NotFoundException();
    }
    // Staff read the applicant's decrypted answers: every read is a
    // data-access event on the tenant's stream, IDs only (SEC-07; security
    // review of task 24), committed before the answers are returned.
    const correlationId = getCorrelationId();
    await writeAuditEvent(tx, {
      tenantId,
      occurredAt: new Date(),
      category: 'data_access',
      action: 'admissions.application.read',
      outcome: 'success',
      severity: 'info',
      actor: { type: 'person', id: caller.personId },
      target: { type: 'admissions.application', id: applicationId, tenantId },
      route: '/v1/tenants/{tenantId}/applications/{applicationId}',
      ...(correlationId === undefined ? {} : { correlationId }),
    });
    return {
      row: found,
      documents: await documentRows(tx, applicationId),
      history: await historyRows(tx, applicationId),
    };
  });
  const summary = toStaffSummary(row);
  return {
    id: summary.id,
    applicationNumber: summary.applicationNumber,
    personId: summary.personId,
    catalogEntryId: row.catalog_entry_id,
    intakeId: summary.intakeId,
    programVersionId: summary.programVersionId,
    handlingTenantId: summary.handlingTenantId,
    leadId: row.lead_id,
    status: summary.status,
    formAnswers: await decryptAnswers(keyStore, caller.personId, row),
    privacyNoticeVersionId: row.policy_version_id,
    // Staff never read the applicant's uploads here: they download each
    // document through the eligibility routes (task 26), whose definer
    // checks again that the file is the applicant's own clean upload of the
    // document's purpose, and audits the link.
    documents: toDocuments(documents, new Map()),
    history: toHistory(history),
    submittedAt: summary.submittedAt,
    updatedAt: summary.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// HQ reassignment
// ---------------------------------------------------------------------------

/** What an HQ reassignment needs from the request, all from the server side. */
export interface ReassignWrite {
  readonly caller: ApplicationStaffCaller;
  readonly idempotency: IdempotencyRequest;
}

/** The new handling tenant passes the gate for the program in the application's market. */
async function assertReassignable(
  db: Database,
  context: TransactionContext,
  caller: ApplicationStaffCaller,
  applicationId: string,
  body: ReassignApplicationRequest,
): Promise<void> {
  const facts = await withTransactionContext(db, context, async (tx) => {
    const row = await applicationRow(tx, applicationId);
    if (row === undefined || row.status === 'draft') throw new NotFoundException();
    const entry = await tx.execute<{
      country_code: string;
      delivery_mode: 'online' | 'support_centre' | 'hybrid';
    }>(
      sql`SELECT e.country_code, e.delivery_mode FROM admissions.catalog_entries e
           WHERE e.id = ${row.catalog_entry_id}::uuid`,
    );
    return { row, entry: entry.rows[0] };
  });
  if (facts.entry === undefined) throw new NotFoundException();
  const decision = await checkEnrollmentGate(
    db,
    { context, actor: { type: 'person', id: caller.personId } },
    catalogGateRequest({
      tenantId: body.toTenantId,
      programVersionId: facts.row.program_version_id,
      countryCode: facts.entry.country_code,
      deliveryMode: facts.entry.delivery_mode,
    }),
  );
  if (!decision.allowed) {
    throw new ConflictException({ code: 'admissions.reassign_target_refused' });
  }
}

/**
 * HQ moves an open application to another handling tenant (data model 2.6;
 * OPS-02): the new tenant must pass the enrollment gate for the program in
 * the application's market, then admissions.reassign_application() checks
 * the caller's HQ permission again, moves it and writes the timeline row;
 * the person links follow in a core transaction.
 */
export async function reassignApplication(
  db: Database,
  write: ReassignWrite,
  applicationId: string,
  body: ReassignApplicationRequest,
): Promise<{
  readonly outcome: IdempotentOutcome<string>;
  readonly application: StaffApplicationSummary;
}> {
  const { caller } = write;
  const context = staffContext(caller, HQ_TENANT_ID, true);
  // A replay is answered from its key, without a second gate check.
  const replay = await withTransactionContext(db, context, async (tx) => {
    const found = await tx.execute<{ replay: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM admissions.idempotency_keys k
                          WHERE k.tenant_id = ${HQ_TENANT_ID}::uuid
                            AND k.principal_id = ${caller.personId}::uuid
                            AND k.key = ${write.idempotency.key}) AS replay`,
    );
    return found.rows[0]?.replay === true;
  });
  if (!replay) await assertReassignable(db, context, caller, applicationId, body);
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        const moved = await tx.execute<{ from_tenant_id: string }>(
          sql`SELECT admissions.reassign_application(${applicationId}::uuid,
                ${body.toTenantId}::uuid, ${body.reasonCode},
                ${getCorrelationId() ?? null}::uuid)::text AS from_tenant_id`,
        );
        // Which franchise handled it before and after (history that
        // matters, AGENTS.md section 4): one event names each, IDs only.
        const fromTenantId = moved.rows[0]?.from_tenant_id;
        if (fromTenantId !== undefined) {
          await auditApplication(tx, {
            tenantId: HQ_TENANT_ID,
            personId: caller.personId,
            action: 'admissions.application.reassigned_from',
            applicationId,
            route: auditRoute(write.idempotency),
            reasonCode: body.reasonCode,
            targetTenantId: fromTenantId,
          });
        }
        await auditApplication(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action: 'admissions.application.reassigned',
          applicationId,
          route: auditRoute(write.idempotency),
          reasonCode: body.reasonCode,
          targetTenantId: body.toTenantId,
        });
        return {
          result: {
            statusCode: 200,
            resourceType: 'admissions.application',
            resourceId: applicationId,
          },
          value: applicationId,
        };
      },
      { keySchema: 'admissions' },
    ),
  );
  await linkApplicant(db, context, applicationId);
  const after = await withTransactionContext(db, context, (tx) =>
    applicationRow(tx, applicationId),
  );
  if (after === undefined) throw new NotFoundException();
  return { outcome, application: toStaffSummary(after) };
}

// ---------------------------------------------------------------------------
// Privacy: converted leads (D14; task 46 follow-ups)
// ---------------------------------------------------------------------------

/**
 * The erasure step of admissions (D14 "Erasure clears every keyed hash
 * too"): clears the blind indexes of every lead converted from the person,
 * in an admissions-only transaction (D9), through the definer that asks
 * privacy whether the approved erasure allows it. Each lead's own key is
 * then pending destruction; the worker's `admissions-converted-lead-shred`
 * task destroys it in its own transaction under the privacy holds lock
 * (durable: a failure is retried, never lost). Safe to repeat.
 */
export async function shredConvertedLeads(
  db: Database,
  context: TransactionContext,
  input: { readonly personId: string; readonly requestId: string },
): Promise<number> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ shredded: number }>(
      sql`SELECT admissions.shred_converted_leads(${input.personId}::uuid,
                                                  ${input.requestId}::uuid) AS shredded`,
    );
    return Number(result.rows[0]?.shredded ?? 0);
  });
}

/**
 * Whether any lead converted from the person still has its key pending
 * destruction (admissions.person_lead_keys_pending(); an admissions-only
 * transaction, D9). Privacy's erasure completes only once none has.
 */
export async function leadKeysPending(
  db: Database,
  context: TransactionContext,
  personId: string,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ pending: boolean }>(
      sql`SELECT admissions.person_lead_keys_pending(${personId}::uuid) AS pending`,
    );
    return result.rows[0]?.pending === true;
  });
}
