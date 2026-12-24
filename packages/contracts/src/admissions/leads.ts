import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// Franchise leads and the duplicate-lead check (Milestone 1 task 23; SRS
// OPS-02; data model 2.3 `consent_events`, 2.6 `leads`, `duplicate_checks`,
// `lead_disputes`; threat model PG-12). Routes, all under the franchise's
// own tenant (TEN-01), for holders of `admissions.lead.manage`:
//
// - GET  /v1/tenants/{tenantId}/leads: the franchise's leads, newest first;
// - GET  /v1/tenants/{tenantId}/leads/form: what the add-lead form offers
//   (the franchise's catalog entries and the consent notice to show);
// - POST /v1/tenants/{tenantId}/leads: a new lead with the person's consent;
// - GET  /v1/tenants/{tenantId}/leads/{leadId}: one lead;
// - POST /v1/tenants/{tenantId}/leads/{leadId}/{contacted|qualified|lost}:
//   a status step (`contacted` takes the first-contact evidence: method and
//   time);
// - POST /v1/tenants/{tenantId}/leads/{leadId}/consent-withdrawal: the
//   person withdrew their consent to be contacted (Milestone 1 task 46): the
//   withdrawal is recorded and an open lead is closed as lost, so nobody
//   contacts or checks it again;
// - POST /v1/tenants/{tenantId}/leads/{leadId}/check-duplicate: the check
//   against other franchises. It answers only "duplicate or not" and a
//   dispute id, never which franchise or what it holds (OPS-02, PG-12).
//
// And for HQ (`admissions.lead_dispute.decide`, the HQ admissions officer):
//
// - GET  /v1/lead-disputes: the HQ queue (IDs only, no contact data);
// - POST /v1/lead-disputes/{disputeId}/decision: which side keeps the
//   person, or both.
//
// And for HQ on a franchise (`franchise.lifecycle.activate`, the HQ
// franchise director; Milestone 1 task 23b):
//
// - GET  /v1/tenants/{tenantId}/lead-daily-cap: the franchise's daily lead
//   limit in force (500 until HQ sets one);
// - PUT  /v1/tenants/{tenantId}/lead-daily-cap: a new limit, naming the
//   version read (0 for the default); audited with the old and new limit.
//
// Request schemas are strict: a field that would set the tenant, the
// status, the counsellor, a time or who captured the consent is refused
// with 400 (API-1). Every POST needs an Idempotency-Key.

const UUID = z.uuid();

/**
 * A given or family name: no control or invisible format characters (except
 * the joiners some scripts need) and none of the characters Keycloak refuses
 * in names, as for staff (identity/staff.ts), so an applicant created from
 * the lead later passes the same rule.
 */
const LEAD_NAME = z
  .string()
  .min(1)
  .max(200)
  .regex(/^(?:[^\p{Cc}\p{Cf}]|[\u200C\u200D])+$/u)
  .regex(/^[^<>&"$%!#?\u00A7;*~/\\|^=[\]{}()]+$/u);

/** Lead status (data model 2.6 `admissions.leads.status`). */
export const LeadStatusSchema = z.enum(['new', 'contacted', 'qualified', 'converted', 'lost']);

/** A step a counsellor may take on a lead, or the duplicate check. */
export const LeadCommandSchema = z.enum(['contacted', 'qualified', 'lost', 'check-duplicate']);

/**
 * The last duplicate check of a lead. `not_checked` until the first check;
 * a refused check (rate limit, daily cap) is answered 429 and changes nothing.
 */
export const DuplicateCheckResultSchema = z.enum(['not_checked', 'none', 'duplicate']);

/** How a person gave consent (data model 2.3 `consent_events.method`). */
export const ConsentMethodSchema = z.enum(['web', 'paper', 'api', 'recorded_verbal']);

/** The current consent of a lead to be contacted (`privacy.current_consents`). */
export const LeadConsentStateSchema = z.enum([
  'given',
  'withdrawn',
  'renewed',
  'refused',
  'expired',
]);

/** A campaign code such as `spring_fair_2027`: never free text (no personal data). */
export const CampaignSourceSchema = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/);

/** A processing purpose code (data model 2.3 `purposes.code`). */
export const PurposeCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/**
 * The consent behind a new lead: the notice version the person was shown
 * (the current one the lead form offers) and how they agreed. The purpose
 * is fixed by the server (`recruitment_contact`), never sent by the client.
 * The server records it as a `privacy.consent_events` row (`subject_type =
 * 'lead'`, `action = 'given'`) and sets who captured it and when (OPS-02,
 * ISO/IEC TS 27560).
 */
export const LeadConsentRequestSchema = z.strictObject({
  noticeVersionId: UUID,
  method: ConsentMethodSchema,
});

/**
 * Body of POST /v1/tenants/{tenantId}/leads. The server sets the tenant (the
 * path), the status (`new`), the counsellor (the caller), the times and who
 * captured the consent. A lead without consent is refused.
 */
export const CreateLeadRequestSchema = z.strictObject({
  givenName: LEAD_NAME,
  familyName: LEAD_NAME,
  email: z.email().max(320),
  /** E.164, for example `+10000000000`. */
  phone: z
    .string()
    .regex(/^\+[1-9][0-9]{6,14}$/)
    .optional(),
  /**
   * What the franchise markets (data model 2.6 `catalog_entries`), never a
   * free-text title, so the program's enrollment gate applies later.
   */
  catalogEntryId: UUID,
  campaignSource: CampaignSourceSchema,
  consent: LeadConsentRequestSchema,
});

/**
 * Body of POST /v1/inquiries, the public website's admissions inquiry
 * (Milestone 1 task 33). Strict, with every field capped: anything else,
 * a tenant included, is refused (400); the handling tenant is the catalog
 * entry's own, read by the server. The consent is the person's own web
 * consent to the notice the form shows; the purpose and method are the
 * server's.
 */
export const CreateInquiryRequestSchema = z.strictObject({
  givenName: LEAD_NAME,
  familyName: LEAD_NAME,
  email: z.email().max(320),
  /** E.164, for example `+10000000000`. */
  phone: z
    .string()
    .regex(/^\+[1-9][0-9]{6,14}$/)
    .optional(),
  catalogEntryId: UUID,
  /** The page's campaign code, for lead attribution; `website` when none. */
  campaignSource: CampaignSourceSchema.optional(),
  /** The notice version the form showed; the person ticked consent to be contacted. */
  consentNoticeVersionId: UUID,
});

/** How the counsellor first contacted the person (the first-contact evidence, PG-12). */
export const ContactMethodSchema = z.enum(['phone', 'email', 'in_person', 'message']);

/**
 * Body of POST /v1/tenants/{tenantId}/leads/{leadId}/contacted: the
 * first-contact evidence, entered by the counsellor. The time may not be
 * before the lead was added or in the future; it gives no priority in a
 * dispute (owner decision 2026-12-22).
 */
export const RecordContactRequestSchema = z.strictObject({
  method: ContactMethodSchema,
  contactedAt: z.iso.datetime(),
});

/**
 * Body of POST /v1/tenants/{tenantId}/leads/{leadId}/consent-withdrawal: how
 * the person withdrew their consent to be contacted (Milestone 1 task 46,
 * OPS-02). Who recorded it and when come from the server.
 */
export const WithdrawLeadConsentRequestSchema = z.strictObject({
  method: ConsentMethodSchema,
});

/** Path of the routes on the tenant's leads. */
export const LeadTenantParamsSchema = z.strictObject({ tenantId: UUID });

/** Path of the routes on one lead. */
export const LeadParamsSchema = z.strictObject({ tenantId: UUID, leadId: UUID });

/** Query of GET /v1/tenants/{tenantId}/leads (newest first, keyset pages). */
export const ListLeadsQuerySchema = PageQuerySchema.extend({
  status: LeadStatusSchema.optional(),
});

/**
 * One lead of the caller's franchise. The name is decrypted for this tenant
 * only; the email is never returned and the phone only masked. Nothing about
 * another franchise appears, not even after a duplicate check.
 */
export const LeadSchema = z.strictObject({
  id: UUID,
  displayName: z.string().max(401),
  catalogEntryId: UUID,
  campaignSource: CampaignSourceSchema,
  /** The counsellor's staff membership in this franchise. */
  assignedMembershipId: UUID.nullable(),
  status: LeadStatusSchema,
  /** The current consent to be contacted; null when none is recorded. */
  consent: LeadConsentStateSchema.nullable(),
  duplicateCheck: DuplicateCheckResultSchema,
  /**
   * The HQ dispute this lead is in, whichever franchise's check found it:
   * an id only, the same for both franchises.
   */
  disputeId: UUID.nullable(),
  /** The phone number with all but its first three and last two characters hidden. */
  phoneMasked: z.string().max(32).nullable(),
  /** When and how first contact happened (needed before a duplicate check, PG-12). */
  firstContactAt: z.iso.datetime().nullable(),
  firstContactMethod: ContactMethodSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  /** What the caller may do now. The server decides; a screen only shows it. */
  allowedActions: z.array(LeadCommandSchema).max(4),
});

/** A page of leads. */
export const LeadPageSchema = pageSchema(LeadSchema);

/** What the add-lead form offers. */
export const LeadFormSchema = z.strictObject({
  /** The franchise's published catalog entries (task 22); empty until it lands. */
  catalogEntries: z.array(z.strictObject({ id: UUID, title: z.string().max(300) })).max(500),
  /**
   * The notice version to show before the person agrees; null when no
   * notice for contacting leads is published yet (then no lead can be added).
   */
  notice: z
    .strictObject({
      noticeVersionId: UUID,
      purposeCode: PurposeCodeSchema,
      title: z.string().max(300),
      versionNo: z.number().int().min(1),
      locale: z.string().max(35),
    })
    .nullable(),
});

/** HQ dispute status (data model 2.6 `lead_disputes.status`). */
/**
 * Dispute status: `queued` is a match held back by a queue cap (HQ sees it;
 * the franchises do not yet), `open` is visible to both franchises.
 */
export const LeadDisputeStatusSchema = z.enum(['queued', 'open', 'decided']);

/**
 * HQ's decision on a dispute: which franchise keeps the person (the other
 * one's lead is closed as lost if still open), or both keep it. Disputes are
 * symmetric: nothing changes on either lead until HQ decides.
 */
export const LeadDisputeDecisionSchema = z.enum([
  'lead_tenant_keeps',
  'other_tenant_keeps',
  'both_keep',
]);

/**
 * One dispute in the HQ queue: IDs and codes only, never contact data.
 * `lead` is the side whose check found the match; that gives it no priority.
 */
export const LeadDisputeSchema = z.strictObject({
  id: UUID,
  leadTenantId: UUID,
  leadId: UUID,
  otherTenantId: UUID,
  otherLeadId: UUID,
  status: LeadDisputeStatusSchema,
  /** When the dispute was opened to both franchises; null while queued. */
  openedAt: z.iso.datetime().nullable(),
  /** The franchise whose check opened it (the HQ tenant for a queued one HQ decided). */
  openedByTenantId: UUID.nullable(),
  decision: LeadDisputeDecisionSchema.nullable(),
  decidedBy: UUID.nullable(),
  decidedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});

/** A page of disputes. */
export const LeadDisputePageSchema = pageSchema(LeadDisputeSchema);

/** Query of GET /v1/lead-disputes (newest first, keyset pages). */
export const ListLeadDisputesQuerySchema = PageQuerySchema.extend({
  status: LeadDisputeStatusSchema.optional(),
});

/** Path of the routes on one dispute. */
export const LeadDisputeParamsSchema = z.strictObject({ disputeId: UUID });

/** Body of POST /v1/lead-disputes/{disputeId}/decision. */
export const DecideLeadDisputeRequestSchema = z.strictObject({
  decision: LeadDisputeDecisionSchema,
});

/**
 * The daily lead limit of a tenant without an HQ setting (owner decision
 * 2026-12-22, task 23); the database guard has the same default.
 */
export const DEFAULT_LEAD_DAILY_CAP = 500;
/** The highest daily lead limit HQ may set (task 23b; the database checks it too). */
export const MAX_LEAD_DAILY_CAP = 10_000;

const DAILY_CAP = z.number().int().min(1).max(MAX_LEAD_DAILY_CAP);

/** A tenant's daily lead limit in force (task 23b). */
export const LeadDailyCapSchema = z.strictObject({
  tenantId: UUID,
  /** New leads allowed in any rolling 24 hours. */
  dailyCap: DAILY_CAP,
  /** True while HQ has never set a limit (the default applies). */
  isDefault: z.boolean(),
  /** The setting's version; 0 for the default. Name it when changing the limit. */
  version: z.number().int().min(0),
  /** The HQ person who set the limit in force; null for the default. */
  setBy: UUID.nullable(),
  setAt: z.iso.datetime().nullable(),
});

/** Body of PUT /v1/tenants/{tenantId}/lead-daily-cap. */
export const SetLeadDailyCapRequestSchema = z.strictObject({
  dailyCap: DAILY_CAP,
  /** The version read (optimistic lock); a stale one answers 409. */
  version: z.number().int().min(0).max(2_147_483_647),
});

/** Lead status. */
export type LeadStatus = z.infer<typeof LeadStatusSchema>;
/** A step on a lead, or the duplicate check. */
export type LeadCommand = z.infer<typeof LeadCommandSchema>;
/** Result of the last duplicate check. */
export type DuplicateCheckResult = z.infer<typeof DuplicateCheckResultSchema>;
/** How a person gave consent. */
export type ConsentMethod = z.infer<typeof ConsentMethodSchema>;
/** How first contact happened. */
export type ContactMethod = z.infer<typeof ContactMethodSchema>;
/** Body of POST .../leads/{leadId}/contacted. */
export type RecordContactRequest = z.infer<typeof RecordContactRequestSchema>;
/** Body of POST .../leads/{leadId}/consent-withdrawal. */
export type WithdrawLeadConsentRequest = z.infer<typeof WithdrawLeadConsentRequestSchema>;
/** Body of POST /v1/tenants/{tenantId}/leads. */
export type CreateLeadRequest = z.infer<typeof CreateLeadRequestSchema>;
/** Body of POST /v1/inquiries (Milestone 1 task 33). */
export type CreateInquiryRequest = z.infer<typeof CreateInquiryRequestSchema>;
/** Query of GET /v1/tenants/{tenantId}/leads. */
export type ListLeadsQuery = z.infer<typeof ListLeadsQuerySchema>;
/** One lead. */
export type Lead = z.infer<typeof LeadSchema>;
/** A page of leads. */
export type LeadPage = z.infer<typeof LeadPageSchema>;
/** What the add-lead form offers. */
export type LeadForm = z.infer<typeof LeadFormSchema>;
/** One dispute in the HQ queue. */
export type LeadDispute = z.infer<typeof LeadDisputeSchema>;
/** A page of disputes. */
export type LeadDisputePage = z.infer<typeof LeadDisputePageSchema>;
/** HQ's decision on a dispute. */
export type LeadDisputeDecision = z.infer<typeof LeadDisputeDecisionSchema>;
/** Dispute status. */
export type LeadDisputeStatus = z.infer<typeof LeadDisputeStatusSchema>;
/** Query of GET /v1/lead-disputes. */
export type ListLeadDisputesQuery = z.infer<typeof ListLeadDisputesQuerySchema>;
/** Body of POST /v1/lead-disputes/{disputeId}/decision. */
export type DecideLeadDisputeRequest = z.infer<typeof DecideLeadDisputeRequestSchema>;
/** A tenant's daily lead limit in force. */
export type LeadDailyCap = z.infer<typeof LeadDailyCapSchema>;
/** Body of PUT /v1/tenants/{tenantId}/lead-daily-cap. */
export type SetLeadDailyCapRequest = z.infer<typeof SetLeadDailyCapRequestSchema>;
