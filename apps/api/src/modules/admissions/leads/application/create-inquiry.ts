import {
  ConflictException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { CreateInquiryRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  TenantLifecycleRefusedError,
  assertTenantMayRecruit,
  readTenantCountry,
} from '../../../tenancy/index.js';
import {
  getCorrelationId,
  normalizeEmail,
  normalizePhone,
  personKeyId,
  withTransactionContext,
  writeAuditEvent,
  type Database,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import { currentLeadNotice } from './lead-rows.js';

// The public website's admissions inquiry (Milestone 1 task 33; SRS OPS-02,
// FMS-04; coordinator decision 2026-12-25, option A). POST /v1/inquiries,
// with no sign-in, behind the edge CAPTCHA and rate rule (task 12): it can
// only create one lead with the person's own web consent, and answers the
// same (202, no id) for a new lead and for an email that already has an
// open lead in that franchise, so it never tells whether someone enquired.
// 1. The handling tenant is the published catalog entry's own
//    (admissions.inquiry_entry_tenant(), the server's), never the request's.
// 2. The franchise may recruit (core, its own transaction, D9) and the
//    consent notice is the one the lead form shows for its country.
// 3. The contact data is sealed under a new lead key with lead blind
//    indexes (D14), then admissions.create_inquiry_lead() (owner
//    fn_admissions_inquiries) inserts the lead and its consent; the daily
//    lead limit and one-open-lead-per-email apply as to every lead.
// Retries are safe without an idempotency key: a repeat with the same
// email finds the open lead and changes nothing.

/** The campaign code of an inquiry whose page sent none. */
export const WEBSITE_CAMPAIGN = 'website';

/** No sign-in: a public context; the tenant scope only for the core reads. */
function publicContext(tenantId: string | null): TransactionContext {
  return { tenantIds: tenantId === null ? [] : [tenantId], personId: null, scopeAll: false };
}

async function entryTenant(db: Database, entryId: string): Promise<string> {
  const tenant = await withTransactionContext(db, publicContext(null), async (tx) => {
    const result = await tx.execute<{ tenant: string | null }>(
      sql`SELECT admissions.inquiry_entry_tenant(${entryId}::uuid)::text AS tenant`,
    );
    return result.rows[0]?.tenant ?? null;
  });
  if (tenant === null) throw new NotFoundException();
  return tenant;
}

/** The franchise may recruit and the consent notice is the current one for its country. */
async function checkGateAndNotice(
  db: Database,
  tenantId: string,
  noticeVersionId: string,
): Promise<void> {
  let country: string | null;
  try {
    country = await withTransactionContext(db, publicContext(tenantId), async (tx) => {
      await assertTenantMayRecruit(tx, tenantId);
      return readTenantCountry(tx, tenantId);
    });
  } catch (error) {
    if (error instanceof TenantLifecycleRefusedError) {
      throw new ConflictException({ code: 'admissions.recruitment_closed' });
    }
    throw error;
  }
  // The notice in its own transaction (core and privacy never share one, D9).
  const notice = await withTransactionContext(db, publicContext(tenantId), (tx) =>
    currentLeadNotice(tx, country),
  );
  if (notice === undefined || notice.id !== noticeVersionId) {
    throw new UnprocessableEntityException({ code: 'admissions.consent_notice_invalid' });
  }
}

interface SealedContact {
  readonly dekId: string;
  readonly givenName: Buffer;
  readonly familyName: Buffer;
  readonly email: Buffer;
  readonly emailHmac: Buffer;
  readonly phone: Buffer | null;
  readonly phoneHmac: Buffer | null;
  readonly keyVersion: number;
}

async function seal(
  keyStore: PersonalDataKeyStore,
  body: CreateInquiryRequest,
): Promise<SealedContact> {
  const email = normalizeEmail(body.email);
  const phone = body.phone === undefined ? undefined : normalizePhone(body.phone);
  const dekId = await keyStore.createDataKey();
  const keyId = personKeyId(dekId);
  const sealed = async (value: string): Promise<Buffer> =>
    Buffer.from((await keyStore.encrypt(keyId, Buffer.from(value, 'utf8'))).bytes);
  // Lead purposes, never a person's: a lead never matches a person (D14).
  const emailIndex = await keyStore.blindIndex('lead_email', email);
  const phoneIndex =
    phone === undefined ? undefined : await keyStore.blindIndex('lead_phone', phone);
  return {
    dekId,
    givenName: await sealed(body.givenName.normalize('NFC').trim()),
    familyName: await sealed(body.familyName.normalize('NFC').trim()),
    email: await sealed(email),
    emailHmac: emailIndex.hmac,
    phone: phone === undefined ? null : await sealed(phone),
    phoneHmac: phoneIndex?.hmac ?? null,
    keyVersion: emailIndex.keyVersion,
  };
}

function isDailyCap(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (/^admissions\.lead_daily_cap:/.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}

/** Records one public inquiry; resolves the same way for a new lead and a duplicate. */
export async function createInquiry(
  db: Database,
  keyStore: PersonalDataKeyStore,
  body: CreateInquiryRequest,
): Promise<void> {
  const tenantId = await entryTenant(db, body.catalogEntryId);
  await checkGateAndNotice(db, tenantId, body.consentNoticeVersionId);
  const contact = await seal(keyStore, body);
  try {
    await withTransactionContext(db, publicContext(tenantId), async (tx) => {
      const result = await tx.execute<{ lead_id: string | null }>(
        sql`SELECT c.lead_id::text AS lead_id
              FROM admissions.create_inquiry_lead(
                     ${body.catalogEntryId}::uuid, ${body.campaignSource ?? WEBSITE_CAMPAIGN},
                     ${contact.dekId}::uuid, ${contact.givenName}, ${contact.familyName},
                     ${contact.email}, ${contact.emailHmac}, ${contact.phone},
                     ${contact.phoneHmac}, ${contact.keyVersion},
                     ${body.consentNoticeVersionId}::uuid) c`,
      );
      const leadId = result.rows[0]?.lead_id ?? null;
      // A duplicate changes nothing and is not audited per attempt (no
      // record of who tried which address).
      if (leadId === null) return;
      const correlationId = getCorrelationId();
      await writeAuditEvent(tx, {
        tenantId,
        occurredAt: new Date(),
        category: 'api_activity',
        action: 'admissions.lead.created',
        outcome: 'success',
        severity: 'info',
        reasonCode: 'website_inquiry',
        actor: { type: 'system', id: null },
        target: { type: 'admissions.lead', id: leadId, tenantId },
        route: '/v1/inquiries',
        ...(correlationId === undefined ? {} : { correlationId }),
      });
    });
  } catch (error) {
    // The franchise's daily lead limit (task 23b): tried again later.
    if (isDailyCap(error)) {
      throw new HttpException({ code: 'admissions.inquiries_busy' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    throw error;
  }
}
