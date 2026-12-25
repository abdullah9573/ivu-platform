import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import type { CreateLeadRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { findActiveMembershipId } from '../../../identity/index.js';
import {
  TenantLifecycleRefusedError,
  assertTenantMayRecruit,
  readTenantCountry,
} from '../../../tenancy/index.js';
import {
  executeIdempotent,
  getCorrelationId,
  normalizeEmail,
  normalizePhone,
  personKeyId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import { auditRoute } from '../../shared/application/admissions-common.js';
import {
  LEAD_CONTACT_PURPOSE,
  auditLead,
  leadContext,
  type LeadOutcome,
  type LeadWrite,
} from './lead-access.js';
import { leadDailyCapRefusal, leadProblem, type LeadDailyCapRefusal } from './lead-errors.js';
import { readLeadAfter } from './lead-reads.js';
import { currentLeadNotice } from './lead-rows.js';

// Adding a lead with the person's consent (Milestone 1 tasks 23 and 23b;
// OPS-02, FMS-08, D14).

/** A new lead's contact data, sealed under its own key with lead blind indexes. */
export interface EncryptedLead {
  readonly dekId: string;
  readonly givenName: Buffer;
  readonly familyName: Buffer;
  readonly email: Buffer;
  readonly emailHmac: Buffer;
  readonly phone: Buffer | null;
  readonly phoneHmac: Buffer | null;
  readonly hmacKeyVersion: number;
}

/** What the recruitment gate read in core: the counsellor and the country. */
interface RecruitmentGate {
  readonly membershipId: string | null;
  readonly countryCode: string | null;
}

/** A lead create request with its body. */
type CreateLead = LeadWrite & { readonly body: CreateLeadRequest };

/** A lead's contact fields, from a counsellor's form or the website inquiry. */
export type LeadContact = Pick<CreateLeadRequest, 'givenName' | 'familyName' | 'email' | 'phone'>;

/**
 * Seals a new lead's contact data under its own new key, with lead blind
 * indexes (D14; tasks 23 and 33).
 */
export async function encryptLead(
  keyStore: PersonalDataKeyStore,
  body: LeadContact,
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
 * The recruitment gate and the counsellor's membership read only core, in
 * their own transaction (D9; task 15 assertTenantMayRecruit()).
 */
async function recruitmentGate(
  db: Database,
  context: TransactionContext,
  request: CreateLead,
): Promise<RecruitmentGate> {
  const { caller, tenantId } = request;
  try {
    return await withTransactionContext(db, context, async (tx) => {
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
}

/**
 * A lead names one of this franchise's entries published now (task 22):
 * the loose reference is checked in the lead's own transaction, under RLS,
 * in the same module (D9).
 */
async function assertEntryPublished(
  tx: ContextTransaction,
  tenantId: string,
  entryId: string,
): Promise<void> {
  const entry = await tx.execute<{ found: boolean }>(
    sql`SELECT EXISTS (SELECT 1 FROM admissions.catalog_entries e
                        WHERE e.tenant_id = ${tenantId}::uuid
                          AND e.id = ${entryId}::uuid
                          AND e.status = 'published'
                          AND e.published_from <= pg_catalog.now()
                          AND (e.published_to IS NULL OR e.published_to > pg_catalog.now()))
              AS found`,
  );
  if (entry.rows[0]?.found !== true) {
    throw new UnprocessableEntityException({ code: 'admissions.catalog_entry_unknown' });
  }
}

/** The lead row, its consent event and its audit event, in the caller's transaction. */
async function insertLead(
  tx: ContextTransaction,
  request: CreateLead,
  gate: RecruitmentGate,
  sealed: EncryptedLead,
): Promise<string> {
  const { caller, tenantId, body } = request;
  await assertEntryPublished(tx, tenantId, body.catalogEntryId);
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
  return leadId;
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

/**
 * Adds a lead with the person's consent (OPS-02): refused unless the
 * franchise may recruit now (FMS-08); one open lead per email per franchise.
 */
export async function createLead(
  db: Database,
  keyStore: PersonalDataKeyStore,
  request: CreateLead,
): Promise<LeadOutcome> {
  const { caller, tenantId, body } = request;
  const context = leadContext(caller, tenantId);
  const gate = await recruitmentGate(db, context, request);
  const sealed = await encryptLead(keyStore, body);
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      context,
      { ...request.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        const leadId = await insertLead(tx, request, gate, sealed);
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
