import { NotFoundException } from '@nestjs/common';
import type { DuplicateCheckResult, Lead, LeadStatus } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  storedCiphertext,
  type ContextTransaction,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { iso } from '../../shared/application/admissions-common.js';
import { allowedLeadActions, maskPhone } from '../domain/lead-rules.js';
import { LEAD_CONTACT_PURPOSE } from './lead-access.js';

// The lead rows, their consents and notices, and the API view of a lead
// (Milestone 1 task 23; data model 2.3, 3.2).

/** One lead as the API reads it, with its latest check and dispute. */
export interface LeadRow extends Record<string, unknown> {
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

/** The select of a LeadRow (table alias `l`); callers add the WHERE clause. */
export const LEAD_SELECT = sql`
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
export interface ConsentState {
  readonly action: NonNullable<Lead['consent']>;
  readonly at: Date | string;
}

/** The current contact consent of each lead, by lead id. */
export async function currentConsents(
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

/** The API view of a lead, its names decrypted for `reader` unless hidden. */
export async function toLead(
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

/** One lead of the tenant inside the caller's transaction, or 404. */
export async function readLeadIn(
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

/** A notice version for contacting leads. */
export interface NoticeRow extends Record<string, unknown> {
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
export async function currentLeadNotice(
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
