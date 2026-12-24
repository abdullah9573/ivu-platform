import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type {
  CreateLeadRequest,
  DuplicateCheckResult,
  Lead,
  LeadForm,
  LeadPage,
  LeadStatus,
  RecordContactRequest,
  WithdrawLeadConsentRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { findActiveMembershipId } from '../../../identity/index.js';
import {
  TenantLifecycleRefusedError,
  assertTenantMayRecruit,
  readTenantCountry,
} from '../../../tenancy/index.js';
import {
  HQ_TENANT_ID,
  encodeIdCursor,
  executeIdempotent,
  getCorrelationId,
  normalizeEmail,
  normalizePhone,
  personKeyId,
  storedCiphertext,
  withTransactionContext,
  writeAuditEvent,
  type AlertSink,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import { allowedLeadActions, maskPhone, statusAfter, type LeadStep } from '../domain/lead-rules.js';
import {
  alertAfterCheck,
  alertCheckRefused,
  runDuplicateCheck,
  type CheckFacts,
} from './check-alerts.js';
import { readProgramVersionFacts } from '../../catalog/infrastructure/program-facts.js';
import {
  databaseRefusal,
  leadDailyCapRefusal,
  leadProblem,
  type LeadDailyCapRefusal,
} from './lead-errors.js';

// The franchise lead paths (Milestone 1 task 23; SRS OPS-02; database design
// D3, D9, D14; data model 2.3, 2.6, 3.2; threat model PG-12).
//
// - Create: first, in its own core transaction (D9), the franchise must be
//   allowed to recruit (FMS-08, task 15) and the caller's membership is
//   read (the assigned counsellor). The contact data is encrypted under a
//   new per-lead data key, with `lead_email` / `lead_phone` blind indexes
//   that never equal a person's. Then, in one transaction with the
//   module's idempotency key: the lead, its consent event
//   (privacy.consent_events, subject_type `lead`; a lead without consent is
//   never stored) and the audit event. The admissions-privacy transaction
//   is the D9 exception of decision log 2026-12-22.
//   A lead past the tenant's daily limit (HQ's setting, else 500; task
//   23b) is refused by the lead guard with 429 and audited in its own
//   transaction with the count and the limit only.
// - Steps: `contacted` (records the first-contact evidence), `qualified`,
//   `lost`; the database guard has the same table.
// - Duplicate check: admissions.check_duplicate_lead() takes only the
//   caller's own lead and answers `none` or `duplicate` plus a dispute id.
//   A refused check (rate limit, daily cap) is audited in its own
//   transaction and answered 429; a check soon after the lead's creation
//   raises the create-then-check alert (PG-12).
//
// The tenant is the path's, checked by the policy guard against OpenFGA;
// the transaction scope is that one tenant only (TEN-01). Another tenant's
// lead id answers 404 (API-2). Names are decrypted per request for the
// caller (metered per person); the email is never returned.

/** The consent purpose of a lead: being contacted about the programs they asked about. */
export const LEAD_CONTACT_PURPOSE = 'recruitment_contact';

/** The signed-in staff member and their server-side scope. */
export interface LeadCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What every lead write needs from the request, all from the server side. */
export interface LeadWrite {
  readonly caller: LeadCaller;
  /** The franchise the route names. */
  readonly tenantId: string;
  /** The idempotency key, route and request hash (the interceptor). */
  readonly idempotency: IdempotencyRequest;
}

/** A lead written or replayed, re-read in the caller's scope. */
export interface LeadOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly lead: Lead;
}

/** The transaction context of a lead route: the path's tenant only. */
export function leadContext(caller: LeadCaller, tenantId: string): TransactionContext {
  // The guard answered 404 outside the scope already; this keeps the rule
  // even if a route were wired without it.
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

function iso(value: unknown): string {
  return new Date(value as string | Date).toISOString();
}

function auditRoute(request: IdempotencyRequest): string {
  // The audit column takes the route template only, without the method.
  return request.route.replace(/^[A-Z]+ /, '');
}

async function auditLead(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly personId: string;
    readonly action: string;
    readonly outcome?: 'success' | 'denied';
    readonly reasonCode?: string;
    readonly severity?: 'info' | 'medium';
    readonly leadId: string;
    readonly route: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId: input.tenantId,
    occurredAt: new Date(),
    category: 'api_activity',
    action: input.action,
    outcome: input.outcome ?? 'success',
    severity: input.severity ?? 'info',
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    actor: { type: 'person', id: input.personId },
    target: { type: 'admissions.lead', id: input.leadId, tenantId: input.tenantId },
    route: input.route,
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

// ---------------------------------------------------------------------------
// Reading leads
// ---------------------------------------------------------------------------

interface LeadRow extends Record<string, unknown> {
  id: string;
  catalog_entry_id: string;
  campaign_source: string;
  assigned_membership_id: string | null;
  status: LeadStatus;
  dek_id: string;
  given_name_enc: Buffer | null;
  family_name_enc: Buffer | null;
  phone_enc: Buffer | null;
  first_contact_at: Date | string | null;
  first_contact_method: Lead['firstContactMethod'];
  created_at: Date | string;
  updated_at: Date | string;
  check_result: 'none' | 'duplicate' | null;
  dispute_id: string | null;
  shredded: boolean;
}

const LEAD_SELECT = sql`
  SELECT l.id::text AS id, l.catalog_entry_id::text AS catalog_entry_id, l.campaign_source,
         l.assigned_membership_id::text AS assigned_membership_id, l.status,
         l.dek_id::text AS dek_id, l.given_name_enc, l.family_name_enc, l.phone_enc,
         l.first_contact_at, l.first_contact_method, l.created_at, l.updated_at,
         c.result AS check_result, k.dispute_id::text AS dispute_id,
         l.pii_shredded_at IS NOT NULL AS shredded
    FROM admissions.leads l
    LEFT JOIN LATERAL (
      SELECT d.result FROM admissions.duplicate_checks d
       WHERE d.tenant_id = l.tenant_id AND d.lead_id = l.id
       ORDER BY d.checked_at DESC, d.id DESC
       LIMIT 1) c ON true
    -- The dispute reference, whichever franchise's check found it: both
    -- sides see the same reference and nothing else (symmetric disputes).
    LEFT JOIN LATERAL (
      SELECT x.dispute_id FROM admissions.lead_dispute_links x
       WHERE x.tenant_id = l.tenant_id AND x.lead_id = l.id
       ORDER BY x.id
       LIMIT 1) k ON true`;

/** A lead's current contact consent and when it was recorded. */
interface ConsentState {
  readonly action: NonNullable<Lead['consent']>;
  readonly at: Date | string;
}

async function currentConsents(
  tx: ContextTransaction,
  tenantId: string,
  leadIds: readonly string[],
): Promise<Map<string, ConsentState>> {
  if (leadIds.length === 0) return new Map();
  const result = await tx.execute<{
    subject_id: string;
    action: NonNullable<Lead['consent']>;
    occurred_at: Date | string;
  }>(
    sql`SELECT c.subject_id::text AS subject_id, c.action, c.occurred_at
          FROM privacy.current_consents c
         WHERE c.tenant_id = ${tenantId}::uuid AND c.subject_type = 'lead'
           AND c.purpose_code = ${LEAD_CONTACT_PURPOSE} AND c.subject_ref_type IS NULL
           AND c.subject_id = ANY (${`{${leadIds.join(',')}}`}::uuid[])`,
  );
  return new Map(
    result.rows.map((row) => [row.subject_id, { action: row.action, at: row.occurred_at }]),
  );
}

async function decryptText(
  keyStore: PersonalDataKeyStore,
  reader: string,
  dekId: string,
  bytes: Buffer | null,
): Promise<string | null> {
  if (bytes === null) return null;
  const plain = await keyStore.decrypt(
    { kind: 'person', id: reader },
    storedCiphertext(dekId, bytes),
  );
  return plain.toString('utf8');
}

async function toLead(
  keyStore: PersonalDataKeyStore,
  reader: string,
  row: LeadRow,
  consentState: ConsentState | undefined,
): Promise<Lead> {
  const consent = consentState?.action ?? null;
  // A shredded lead's key is destroyed (task 24): nothing is decrypted. A
  // converted lead whose person withdrew their consent reads the same,
  // shredded or not: its contact data is no longer the franchise's to use,
  // and a shred deferred by a legal hold must not show (SEC-08; commit
  // security review of task 24).
  const hidden = row.shredded || (row.status === 'converted' && consent === 'withdrawn');
  const given = hidden ? null : await decryptText(keyStore, reader, row.dek_id, row.given_name_enc);
  const family = hidden
    ? null
    : await decryptText(keyStore, reader, row.dek_id, row.family_name_enc);
  const phone = hidden ? null : await decryptText(keyStore, reader, row.dek_id, row.phone_enc);
  // A lead in a dispute is a duplicate for both franchises, whoever checked.
  const duplicateCheck: DuplicateCheckResult =
    row.dispute_id !== null ? 'duplicate' : (row.check_result ?? 'not_checked');
  return {
    id: row.id,
    // A shredded lead has no name any more (data model 3.2).
    displayName: [given, family].filter((part) => part !== null).join(' '),
    catalogEntryId: row.catalog_entry_id,
    campaignSource: row.campaign_source,
    assignedMembershipId: row.assigned_membership_id,
    status: row.status,
    consent,
    duplicateCheck,
    disputeId: row.dispute_id,
    phoneMasked: maskPhone(phone),
    firstContactAt: row.first_contact_at === null ? null : iso(row.first_contact_at),
    firstContactMethod: row.first_contact_method,
    createdAt: iso(row.created_at),
    // A hidden lead reports its consent withdrawal as its last change: the
    // row's own time would show whether a legal hold deferred its shred and
    // when the hold ended (SEC-08; security review of task 24).
    updatedAt: iso(
      hidden && consentState?.action === 'withdrawn' ? consentState.at : row.updated_at,
    ),
    allowedActions: allowedLeadActions(row.status),
  };
}

async function readLeadIn(
  tx: ContextTransaction,
  keyStore: PersonalDataKeyStore,
  reader: string,
  tenantId: string,
  leadId: string,
): Promise<Lead> {
  const result = await tx.execute<LeadRow>(
    sql`${LEAD_SELECT} WHERE l.tenant_id = ${tenantId}::uuid AND l.id = ${leadId}::uuid`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  const consents = await currentConsents(tx, tenantId, [row.id]);
  return toLead(keyStore, reader, row, consents.get(row.id));
}

/** One lead of the path's tenant; another tenant's id answers 404 (API-2). */
export async function readLead(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: LeadCaller,
  tenantId: string,
  leadId: string,
): Promise<Lead> {
  return withTransactionContext(db, leadContext(caller, tenantId), (tx) =>
    readLeadIn(tx, keyStore, caller.personId, tenantId, leadId),
  );
}

/** The tenant's leads, newest first, in keyset pages (D19). */
export async function listLeads(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: LeadCaller,
  tenantId: string,
  query: { readonly limit: number; readonly beforeId?: string; readonly status?: LeadStatus },
): Promise<LeadPage> {
  return withTransactionContext(db, leadContext(caller, tenantId), async (tx) => {
    const result = await tx.execute<LeadRow>(
      sql`${LEAD_SELECT}
           WHERE l.tenant_id = ${tenantId}::uuid
             ${query.status === undefined ? sql`` : sql`AND l.status = ${query.status}`}
             ${query.beforeId === undefined ? sql`` : sql`AND l.id < ${query.beforeId}::uuid`}
           ORDER BY l.id DESC
           LIMIT ${query.limit + 1}`,
    );
    const rows = result.rows.slice(0, query.limit);
    const consents = await currentConsents(
      tx,
      tenantId,
      rows.map((row) => row.id),
    );
    const items: Lead[] = [];
    for (const row of rows) {
      items.push(await toLead(keyStore, caller.personId, row, consents.get(row.id)));
    }
    const last = rows.at(-1);
    return {
      items,
      nextCursor:
        result.rows.length > query.limit && last !== undefined ? encodeIdCursor(last.id) : null,
    };
  });
}

interface NoticeRow extends Record<string, unknown> {
  id: string;
  title: string;
  version_no: number;
  locale: string;
}

/**
 * The current notice for contacting leads in the franchise's country: the
 * newest published version in effect that covers the lead purpose, a
 * country-specific one before one for all countries (data model 2.3), or
 * undefined when none is published. A new lead's consent must name exactly
 * this version (security review of task 23: no older or unrelated notice).
 */
async function currentLeadNotice(
  tx: ContextTransaction,
  countryCode: string | null,
): Promise<NoticeRow | undefined> {
  const result = await tx.execute<NoticeRow>(
    sql`SELECT v.id::text AS id, n.title, v.version_no, v.locale
          FROM privacy.notice_versions v
          JOIN privacy.notices n ON n.id = v.notice_id
          JOIN privacy.notice_version_purposes p ON p.notice_version_id = v.id
         WHERE p.purpose_code = ${LEAD_CONTACT_PURPOSE}
           AND v.status = 'published'
           AND v.effective_from <= current_date
           AND (v.country_code IS NULL OR v.country_code = ${countryCode})
         ORDER BY (v.country_code IS NOT NULL) DESC, v.effective_from DESC, v.version_no DESC,
                  v.id
         LIMIT 1`,
  );
  return result.rows[0];
}

/**
 * What the add-lead form offers: the franchise's catalog entries and the
 * notice version to show before the person agrees to be contacted. The
 * newest published notice in effect that covers the lead purpose is shown;
 * null when none is published (then no lead can be added).
 */
export async function leadForm(
  db: Database,
  caller: LeadCaller,
  tenantId: string,
): Promise<LeadForm> {
  const context = leadContext(caller, tenantId);
  // The country reads only core, in its own transaction (D9).
  const countryCode = await withTransactionContext(db, context, (tx) =>
    readTenantCountry(tx, tenantId),
  );
  // The franchise's entries published now (task 22), then their program
  // names from curriculum in a transaction of its own (D9).
  const entries = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ id: string; program_version_id: string }>(
      sql`SELECT e.id::text, e.program_version_id::text FROM admissions.catalog_entries e
           WHERE e.tenant_id = ${tenantId}::uuid AND e.status = 'published'
             AND e.published_from <= pg_catalog.now()
             AND (e.published_to IS NULL OR e.published_to > pg_catalog.now())
           ORDER BY e.id LIMIT 500`,
    );
    return result.rows;
  });
  const programs = await readProgramVersionFacts(db, context, [
    ...new Set(entries.map((entry) => entry.program_version_id)),
  ]);
  return withTransactionContext(db, context, async (tx) => {
    const notice = await currentLeadNotice(tx, countryCode);
    return {
      catalogEntries: entries.flatMap((entry) => {
        const program = programs.get(entry.program_version_id);
        return program === undefined ? [] : [{ id: entry.id, title: program.name }];
      }),
      notice:
        notice === undefined
          ? null
          : {
              noticeVersionId: notice.id,
              purposeCode: LEAD_CONTACT_PURPOSE,
              title: notice.title,
              versionNo: Number(notice.version_no),
              locale: notice.locale,
            },
    };
  });
}

// ---------------------------------------------------------------------------
// Creating a lead
// ---------------------------------------------------------------------------

interface EncryptedLead {
  readonly dekId: string;
  readonly givenName: Buffer;
  readonly familyName: Buffer;
  readonly email: Buffer;
  readonly emailHmac: Buffer;
  readonly phone: Buffer | null;
  readonly phoneHmac: Buffer | null;
  readonly hmacKeyVersion: number;
}

async function encryptLead(
  keyStore: PersonalDataKeyStore,
  body: CreateLeadRequest,
): Promise<EncryptedLead> {
  const email = normalizeEmail(body.email);
  const phone = body.phone === undefined ? undefined : normalizePhone(body.phone);
  const dekId = await keyStore.createDataKey();
  const keyId = personKeyId(dekId);
  const seal = async (value: string): Promise<Buffer> =>
    Buffer.from((await keyStore.encrypt(keyId, Buffer.from(value, 'utf8'))).bytes);
  // Lead purposes, never `email` / `phone`: a lead's blind index cannot be
  // matched with a person's (D14, OPS-02).
  const emailIndex = await keyStore.blindIndex('lead_email', email);
  const phoneIndex =
    phone === undefined ? undefined : await keyStore.blindIndex('lead_phone', phone);
  return {
    dekId,
    givenName: await seal(body.givenName.normalize('NFC').trim()),
    familyName: await seal(body.familyName.normalize('NFC').trim()),
    email: await seal(email),
    emailHmac: emailIndex.hmac,
    phone: phone === undefined ? null : await seal(phone),
    phoneHmac: phoneIndex?.hmac ?? null,
    hmacKeyVersion: emailIndex.keyVersion,
  };
}

/**
 * Adds a lead with the person's consent (OPS-02): refused unless the
 * franchise may recruit now (FMS-08); one open lead per email per franchise.
 */
export async function createLead(
  db: Database,
  keyStore: PersonalDataKeyStore,
  request: LeadWrite & { readonly body: CreateLeadRequest },
): Promise<LeadOutcome> {
  const { caller, tenantId, body } = request;
  const context = leadContext(caller, tenantId);
  // The recruitment gate and the counsellor's membership read only core,
  // in their own transaction (D9; task 15 assertTenantMayRecruit()).
  let gate: { readonly membershipId: string | null; readonly countryCode: string | null };
  try {
    gate = await withTransactionContext(db, context, async (tx) => {
      await assertTenantMayRecruit(tx, tenantId);
      return {
        membershipId: await findActiveMembershipId(tx, tenantId, caller.personId),
        countryCode: await readTenantCountry(tx, tenantId),
      };
    });
  } catch (error) {
    if (error instanceof TenantLifecycleRefusedError) {
      throw new ConflictException({ code: 'admissions.recruitment_closed' });
    }
    throw error;
  }
  const sealed = await encryptLead(keyStore, body);
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      context,
      { ...request.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        // A lead names one of this franchise's entries published now (task
        // 22): the loose reference is checked in the lead's own transaction,
        // under RLS, in the same module (D9).
        const entry = await tx.execute<{ found: boolean }>(
          sql`SELECT EXISTS (SELECT 1 FROM admissions.catalog_entries e
                              WHERE e.tenant_id = ${tenantId}::uuid
                                AND e.id = ${body.catalogEntryId}::uuid
                                AND e.status = 'published'
                                AND e.published_from <= pg_catalog.now()
                                AND (e.published_to IS NULL OR e.published_to > pg_catalog.now()))
                    AS found`,
        );
        if (entry.rows[0]?.found !== true) {
          throw new UnprocessableEntityException({ code: 'admissions.catalog_entry_unknown' });
        }
        const inserted = await tx.execute<{ id: string }>(
          sql`INSERT INTO admissions.leads (tenant_id, catalog_entry_id, campaign_source,
                                            assigned_membership_id, dek_id, given_name_enc,
                                            family_name_enc, email_enc, email_hmac, phone_enc,
                                            phone_hmac, hmac_key_version)
              VALUES (${tenantId}::uuid, ${body.catalogEntryId}::uuid, ${body.campaignSource},
                      ${gate.membershipId}::uuid, ${sealed.dekId}::uuid, ${sealed.givenName},
                      ${sealed.familyName}, ${sealed.email}, ${sealed.emailHmac}, ${sealed.phone},
                      ${sealed.phoneHmac}, ${sealed.hmacKeyVersion})
              RETURNING id::text AS id`,
        );
        const leadId = inserted.rows[0]!.id;
        // Only the current notice for contacting leads (the one the form
        // shows); the purpose is the server's, never the client's.
        const notice = await currentLeadNotice(tx, gate.countryCode);
        if (notice === undefined || notice.id !== body.consent.noticeVersionId) {
          throw new UnprocessableEntityException({ code: 'admissions.consent_notice_invalid' });
        }
        // The consent record commits with the lead (OPS-02); the insert guard
        // checks the notice and sets who captured it and when.
        await tx.execute(
          sql`INSERT INTO privacy.consent_events (tenant_id, subject_type, subject_id,
                                                  purpose_code, notice_version_id, action, method)
              VALUES (${tenantId}::uuid, 'lead', ${leadId}::uuid, ${LEAD_CONTACT_PURPOSE},
                      ${body.consent.noticeVersionId}::uuid, 'given', ${body.consent.method})`,
        );
        await auditLead(tx, {
          tenantId,
          personId: caller.personId,
          action: 'admissions.lead.created',
          reasonCode: body.consent.method,
          leadId,
          route: auditRoute(request.idempotency),
        });
        return {
          result: { statusCode: 201, resourceType: 'admissions.lead', resourceId: leadId },
          value: leadId,
        };
      },
      { keySchema: 'admissions' },
    );
  } catch (error) {
    const refused = leadDailyCapRefusal(error);
    if (refused !== undefined) {
      // A lead refused at the tenant's daily limit left nothing behind (the
      // transaction rolled back), so the refusal is audited on its own, on
      // the tenant's stream, with the count and the limit only: nothing
      // about the person (task 23b, SEC-08).
      await auditLeadCapRefusal(db, context, {
        tenantId,
        personId: caller.personId,
        route: auditRoute(request.idempotency),
        refused,
      });
    }
    throw leadProblem(error);
  }
  return { outcome, lead: await readLeadAfter(db, keyStore, caller, tenantId, outcome) };
}

async function auditLeadCapRefusal(
  db: Database,
  context: TransactionContext,
  input: {
    readonly tenantId: string;
    readonly personId: string;
    readonly route: string;
    readonly refused: LeadDailyCapRefusal;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  await withTransactionContext(db, context, (tx) =>
    writeAuditEvent(tx, {
      tenantId: input.tenantId,
      occurredAt: new Date(),
      category: 'api_activity',
      action: 'admissions.lead.create_refused',
      outcome: 'denied',
      reasonCode: 'lead_daily_cap',
      severity: 'medium',
      actor: { type: 'person', id: input.personId },
      target: { type: 'core.tenant', id: input.tenantId, tenantId: input.tenantId },
      route: input.route,
      ...(correlationId === undefined ? {} : { correlationId }),
      details: {
        kind: 'plain',
        schemaVersion: 1,
        values: {
          lead_count: input.refused.leadCount,
          daily_cap: input.refused.dailyCap,
        },
      },
    }),
  );
}

async function readLeadAfter(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: LeadCaller,
  tenantId: string,
  outcome: IdempotentOutcome<string>,
): Promise<Lead> {
  const leadId = outcome.result.resourceId;
  if (leadId === null) throw new Error('admissions.lead_result_invalid');
  return readLead(db, keyStore, caller, tenantId, leadId);
}

// ---------------------------------------------------------------------------
// Status steps
// ---------------------------------------------------------------------------

/** One status step on a lead: `contacted` records the first contact. */
export async function stepLead(
  db: Database,
  keyStore: PersonalDataKeyStore,
  alert: AlertSink,
  request: LeadWrite & {
    readonly leadId: string;
    readonly step: LeadStep;
    /** The first-contact evidence; required for `contacted` only. */
    readonly contact?: RecordContactRequest;
    /** The alert clock; defaults to the system clock. */
    readonly now?: () => Date;
  },
): Promise<LeadOutcome> {
  const { caller, tenantId, leadId, step, contact } = request;
  if ((step === 'contacted') !== (contact !== undefined)) {
    throw new UnprocessableEntityException({ code: 'admissions.contact_evidence_invalid' });
  }
  const now = request.now ?? (() => new Date());
  const refused: { reasonCode?: string } = {};
  const facts: { value?: CheckFacts } = {};
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      leadContext(caller, tenantId),
      { ...request.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        const found = await tx.execute<{ status: LeadStatus }>(
          sql`SELECT l.status FROM admissions.leads l
               WHERE l.tenant_id = ${tenantId}::uuid AND l.id = ${leadId}::uuid
                 FOR NO KEY UPDATE`,
        );
        const current = found.rows[0];
        if (current === undefined) throw new NotFoundException();
        const next = statusAfter(current.status, step);
        if (next === undefined) {
          throw new ConflictException({ code: 'admissions.lead_status_invalid' });
        }
        // The guard checks the evidence (method, a time between the lead's
        // creation and now), records who entered it and applies the
        // per-tenant limit on contacted steps.
        await tx.execute(
          contact === undefined
            ? sql`UPDATE admissions.leads SET status = ${next}
                   WHERE tenant_id = ${tenantId}::uuid AND id = ${leadId}::uuid`
            : sql`UPDATE admissions.leads
                     SET status = ${next}, first_contact_at = ${contact.contactedAt}::timestamptz,
                         first_contact_method = ${contact.method}
                   WHERE tenant_id = ${tenantId}::uuid AND id = ${leadId}::uuid`,
        );
        await auditLead(tx, {
          tenantId,
          personId: caller.personId,
          action: 'admissions.lead.status_changed',
          reasonCode: next,
          leadId,
          route: auditRoute(request.idempotency),
        });
        if (next === 'contacted') {
          // The duplicate check runs automatically with the first contact, in
          // the same request and within the check's own limits (owner
          // decision 2026-12-22, recommended solution). A refused check
          // (limit or cap) rolls back to its savepoint only: the contact is
          // still recorded, the refusal audited and alerted.
          try {
            facts.value = await tx.transaction((savepoint) =>
              runDuplicateCheck(savepoint, tenantId, leadId),
            );
          } catch (error) {
            const refusal = databaseRefusal(error);
            if (refusal?.sqlState !== '54000' || refusal.prefix === undefined) throw error;
            refused.reasonCode = refusal.prefix.slice('admissions.'.length);
            await auditLead(tx, {
              tenantId,
              personId: caller.personId,
              action: 'admissions.lead.duplicate_check_refused',
              outcome: 'denied',
              reasonCode: refused.reasonCode,
              severity: 'medium',
              leadId,
              route: auditRoute(request.idempotency),
            });
          }
        }
        return {
          result: { statusCode: 200, resourceType: 'admissions.lead', resourceId: leadId },
          value: leadId,
        };
      },
      { keySchema: 'admissions' },
    );
  } catch (error) {
    throw leadProblem(error);
  }
  if (!outcome.replayed) {
    // The same alerts as the manual check (one helper, security review of
    // PR #75), with the actor kind recorded.
    if (refused.reasonCode !== undefined) {
      alertCheckRefused(alert, {
        tenantId,
        leadId,
        actor: 'automatic',
        reasonCode: refused.reasonCode,
        now: now(),
      });
    }
    if (facts.value !== undefined) {
      alertAfterCheck(alert, {
        tenantId,
        leadId,
        actor: 'automatic',
        facts: facts.value,
        now: now(),
      });
    }
  }
  return { outcome, lead: await readLeadAfter(db, keyStore, caller, tenantId, outcome) };
}

// ---------------------------------------------------------------------------
// Consent withdrawal (Milestone 1 task 46 follow-up to task 23)
// ---------------------------------------------------------------------------

/**
 * The notice version a withdrawal names: the one the person last agreed
 * under when it is still valid for the purpose, otherwise the current lead
 * notice for the franchise's country (the insert guard checks it again).
 */
async function withdrawalNotice(
  tx: ContextTransaction,
  tenantId: string,
  leadId: string,
  countryCode: string | null,
): Promise<string | undefined> {
  const last = await tx.execute<{ id: string }>(
    sql`SELECT c.notice_version_id::text AS id
          FROM privacy.current_consents c
          JOIN privacy.notice_versions v ON v.id = c.notice_version_id
          JOIN privacy.notice_version_purposes p
            ON p.notice_version_id = v.id AND p.purpose_code = c.purpose_code
         WHERE c.tenant_id = ${tenantId}::uuid AND c.subject_type = 'lead'
           AND c.subject_id = ${leadId}::uuid AND c.purpose_code = ${LEAD_CONTACT_PURPOSE}
           AND c.subject_ref_type IS NULL
           AND v.status = 'published' AND v.effective_from <= current_date`,
  );
  return last.rows[0]?.id ?? (await currentLeadNotice(tx, countryCode))?.id;
}

/** Whether a legal hold covers a converted lead: its person or its tenant (privacy's answer). */
async function leadOnHold(
  tx: ContextTransaction,
  tenantId: string,
  leadId: string,
): Promise<boolean> {
  const result = await tx.execute<{ held: boolean }>(
    sql`SELECT privacy.lead_on_hold(${tenantId}::uuid, ${leadId}::uuid) AS held`,
  );
  return result.rows[0]?.held === true;
}

/**
 * The person withdrew their consent to be contacted (OPS-02; follow-up of
 * task 23, owner decision 2026-12-22): the withdrawal is a new consent event
 * (never an edit), and an open lead is closed as lost in the same
 * transaction. A lost lead takes no contact step (the lead guard) and is
 * neither checked nor matched by the duplicate check, so nobody contacts or
 * compares it again. A converted lead keeps its status and is shredded
 * (blind indexes cleared, its key destroyed), so the duplicate check never
 * matches it again (Milestone 1 task 24); while a legal hold covers it the
 * lead is only taken out of matching and the shred waits for the release
 * (the worker completes it and destroys the key).
 */
export async function withdrawLeadConsent(
  db: Database,
  keyStore: PersonalDataKeyStore,
  request: LeadWrite & {
    readonly leadId: string;
    readonly body: WithdrawLeadConsentRequest;
  },
): Promise<LeadOutcome> {
  const { caller, tenantId, leadId, body } = request;
  const context = leadContext(caller, tenantId);
  // The country reads only core, in its own transaction (D9).
  const countryCode = await withTransactionContext(db, context, (tx) =>
    readTenantCountry(tx, tenantId),
  );
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      context,
      { ...request.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        const found = await tx.execute<{ status: LeadStatus; shredded: boolean }>(
          sql`SELECT l.status, l.pii_shredded_at IS NOT NULL AS shredded
                FROM admissions.leads l
               WHERE l.tenant_id = ${tenantId}::uuid AND l.id = ${leadId}::uuid
                 FOR NO KEY UPDATE`,
        );
        const current = found.rows[0];
        if (current === undefined) throw new NotFoundException();
        const consents = await currentConsents(tx, tenantId, [leadId]);
        if (consents.get(leadId)?.action === 'withdrawn') {
          throw new ConflictException({ code: 'admissions.consent_already_withdrawn' });
        }
        const noticeVersionId = await withdrawalNotice(tx, tenantId, leadId, countryCode);
        if (noticeVersionId === undefined) {
          throw new ConflictException({ code: 'admissions.consent_notice_invalid' });
        }
        await tx.execute(
          sql`INSERT INTO privacy.consent_events (tenant_id, subject_type, subject_id,
                                                  purpose_code, notice_version_id, action, method)
              VALUES (${tenantId}::uuid, 'lead', ${leadId}::uuid, ${LEAD_CONTACT_PURPOSE},
                      ${noticeVersionId}::uuid, 'withdrawn', ${body.method})`,
        );
        if (statusAfter(current.status, 'lost') !== undefined) {
          await tx.execute(
            sql`UPDATE admissions.leads SET status = 'lost'
                 WHERE tenant_id = ${tenantId}::uuid AND id = ${leadId}::uuid`,
          );
        } else if (
          current.status === 'converted' &&
          !current.shredded &&
          (await leadOnHold(tx, tenantId, leadId))
        ) {
          // A legal hold covers the lead (its person or its tenant; SEC-08,
          // task 46): the withdrawal is recorded and the lead is taken out
          // of duplicate matching (random blind indexes), but nothing is
          // destroyed; the worker's deferred shred completes it after the
          // release (task 24). The hold is HQ's matter: the deferral is
          // audited on the HQ stream only, and the franchise sees the lead
          // as it sees a shredded one.
          await tx.execute(
            sql`UPDATE admissions.leads SET matching_disabled_at = now()
                 WHERE tenant_id = ${tenantId}::uuid AND id = ${leadId}::uuid`,
          );
          const correlationId = getCorrelationId();
          await writeAuditEvent(tx, {
            tenantId: HQ_TENANT_ID,
            occurredAt: new Date(),
            category: 'api_activity',
            action: 'admissions.lead.shred_deferred',
            outcome: 'success',
            severity: 'info',
            reasonCode: 'legal_hold',
            actor: { type: 'person', id: caller.personId },
            target: { type: 'admissions.lead', id: leadId, tenantId },
            route: auditRoute(request.idempotency),
            ...(correlationId === undefined ? {} : { correlationId }),
          });
        } else if (current.status === 'converted' && !current.shredded) {
          // A converted lead keeps its status, but its blind indexes are
          // cleared (the guard also sets matching_disabled_at), so the
          // duplicate check never matches it again (task 46 follow-up,
          // Milestone 1 task 24; D14). The person's data now lives in their
          // own record; the guard allows this only after the withdrawal
          // written just above. Its key is now pending destruction: the
          // worker destroys it in its own transaction under the holds lock.
          await tx.execute(
            sql`UPDATE admissions.leads
                   SET email_hmac = NULL, phone_hmac = NULL, pii_shredded_at = now()
                 WHERE tenant_id = ${tenantId}::uuid AND id = ${leadId}::uuid`,
          );
        }
        await auditLead(tx, {
          tenantId,
          personId: caller.personId,
          action: 'admissions.lead.consent_withdrawn',
          reasonCode: body.method,
          leadId,
          route: auditRoute(request.idempotency),
        });
        return {
          result: { statusCode: 200, resourceType: 'admissions.lead', resourceId: leadId },
          value: leadId,
        };
      },
      { keySchema: 'admissions' },
    );
  } catch (error) {
    throw leadProblem(error);
  }
  return { outcome, lead: await readLeadAfter(db, keyStore, caller, tenantId, outcome) };
}

// ---------------------------------------------------------------------------
// The duplicate check
// ---------------------------------------------------------------------------

/**
 * Checks the caller's own lead against other franchises (OPS-02, PG-12):
 * the answer is the lead with `duplicateCheck` and `disputeId` only.
 */
export async function checkDuplicateLead(
  db: Database,
  keyStore: PersonalDataKeyStore,
  alert: AlertSink,
  request: LeadWrite & { readonly leadId: string; readonly now?: () => Date },
): Promise<LeadOutcome> {
  const { caller, tenantId, leadId } = request;
  const now = request.now ?? (() => new Date());
  const context = leadContext(caller, tenantId);
  const facts: { value?: CheckFacts } = {};
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      context,
      { ...request.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        facts.value = await runDuplicateCheck(tx, tenantId, leadId);
        if (facts.value === undefined) throw new NotFoundException();
        return {
          result: { statusCode: 200, resourceType: 'admissions.lead', resourceId: leadId },
          value: leadId,
        };
      },
      { keySchema: 'admissions' },
    );
  } catch (error) {
    const refusal = databaseRefusal(error);
    if (refusal?.sqlState === '54000' && refusal.prefix !== undefined) {
      const reasonCode = refusal.prefix.slice('admissions.'.length);
      // A refused check changes nothing, so it is audited on its own, and
      // someone is told: hitting a limit is the probing pattern (PG-12).
      await withTransactionContext(db, context, (tx) =>
        auditLead(tx, {
          tenantId,
          personId: caller.personId,
          action: 'admissions.lead.duplicate_check_refused',
          outcome: 'denied',
          reasonCode,
          severity: 'medium',
          leadId,
          route: auditRoute(request.idempotency),
        }),
      );
      alertCheckRefused(alert, { tenantId, leadId, actor: 'counsellor', reasonCode, now: now() });
    }
    throw leadProblem(error);
  }
  if (!outcome.replayed && facts.value !== undefined) {
    alertAfterCheck(alert, {
      tenantId,
      leadId,
      actor: 'counsellor',
      facts: facts.value,
      now: now(),
    });
  }
  return { outcome, lead: await readLeadAfter(db, keyStore, caller, tenantId, outcome) };
}
