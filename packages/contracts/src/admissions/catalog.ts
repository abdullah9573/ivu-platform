import * as z from 'zod';
import { CursorSchema, PageQuerySchema, pageSchema } from '../common/pagination.js';
import { CurrencyCodeSchema, MinorUnitsSchema } from '../common/money.js';

// The program catalog (Milestone 1 task 22; CMS-ADM-01, HEF-03, REG-02;
// milestone Decisions 16; data model 2.6).
//
// Staff routes, on the tenant in the path: counsellors draft a catalog entry
// for one of HQ's intakes and one market (country and delivery mode) under
// `admissions.lead.manage`; the franchise admin reviews, publishes it once
// the enrollment gate allows the sale, and withdraws it under
// `admissions.catalog_entry.publish` (OPS-10); the person who drafted an
// entry never publishes it (maker-checker, 403
// `admissions.catalog_entry_self_publish`); a published entry never changes.
//
// Public routes (no sign-in): the entries published now, with what the
// catalog must show: entry criteria, fees, duration, learning outcomes,
// deadlines, the catalog version and its effective date, and the awarding
// body and recognition notes of the authorization the gate allows, word for
// word and nothing else about recognition (HEF-03). An entry whose sale the
// gate no longer allows in its market is hidden; one that is closed for now
// is shown, marked not open for applications.

const UUID = z.uuid();
const COUNTRY_CODE = z.string().regex(/^[A-Z]{2}$/);
const INSTANT = z.iso.datetime({ offset: true });
const CIVIL_DATE = z.iso.date();

/** How a program is delivered in a market (compliance.program_authorizations.delivery_mode). */
export const CatalogDeliveryModeSchema = z.enum(['online', 'support_centre', 'hybrid']);

/** Where a catalog entry stands. */
export const CatalogEntryStatusSchema = z.enum(['draft', 'published', 'withdrawn']);

/** Why an entry was withdrawn (a fixed code; it reaches the timeline and the audit log). */
export const CatalogWithdrawalReasonSchema = z.enum([
  'replaced',
  'intake_closed',
  'no_longer_offered',
  'error',
  'other',
]);

// ---------------------------------------------------------------------------
// Staff routes
// ---------------------------------------------------------------------------

/** Body of POST /v1/tenants/{tenantId}/catalog-entries. */
export const CreateCatalogEntryRequestSchema = z
  .strictObject({
    /** One of HQ's intakes; the program version comes from it. */
    intakeId: UUID,
    /** The market: for a franchise, its own country. */
    countryCode: COUNTRY_CODE,
    deliveryMode: CatalogDeliveryModeSchema,
    publishedFrom: INSTANT,
    publishedTo: INSTANT.optional(),
  })
  .refine((body) => body.publishedTo === undefined || body.publishedTo > body.publishedFrom, {
    message: 'the window ends after it starts',
    path: ['publishedTo'],
  });

/** Body of POST .../catalog-entries/{entryId}/publish. */
export const PublishCatalogEntryRequestSchema = z.strictObject({
  rowVersion: z.number().int().min(1).max(2147483647),
});

/** Body of POST .../catalog-entries/{entryId}/withdraw. */
export const WithdrawCatalogEntryRequestSchema = z.strictObject({
  rowVersion: z.number().int().min(1).max(2147483647),
  reasonCode: CatalogWithdrawalReasonSchema,
});

/** A catalog entry as its tenant's staff see it. */
export const CatalogEntrySchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  programVersionId: UUID,
  intakeId: UUID,
  countryCode: COUNTRY_CODE,
  deliveryMode: CatalogDeliveryModeSchema,
  publishedFrom: INSTANT,
  publishedTo: INSTANT.nullable(),
  status: CatalogEntryStatusSchema,
  /** The authorization the enrollment gate allowed at publication. */
  programAuthorizationId: UUID.nullable(),
  publishedAt: INSTANT.nullable(),
  withdrawnAt: INSTANT.nullable(),
  withdrawalReasonCode: CatalogWithdrawalReasonSchema.nullable(),
  rowVersion: z.number().int().min(1),
  createdAt: INSTANT,
});

/** An intake a tenant may market: still open for applications. */
export const MarketableIntakeSchema = z.strictObject({
  intakeId: UUID,
  programVersionId: UUID,
  programCode: z.string(),
  programName: z.string(),
  versionNo: z.number().int().min(1),
  sessionName: z.string(),
  startsOn: CIVIL_DATE,
  applicationDeadline: INSTANT,
});

/** Path of the tenant's catalog routes. */
export const CatalogTenantParamsSchema = z.strictObject({ tenantId: UUID });
/** Path of one of the tenant's entries. */
export const CatalogEntryParamsSchema = z.strictObject({ tenantId: UUID, entryId: UUID });

/** Query of GET /v1/tenants/{tenantId}/catalog-entries. */
export const ListCatalogEntriesQuerySchema = PageQuerySchema.extend({
  status: CatalogEntryStatusSchema.optional(),
});

/** A page of the tenant's entries. */
export const CatalogEntryPageSchema = pageSchema(CatalogEntrySchema);
/** A page of marketable intakes. */
export const MarketableIntakePageSchema = pageSchema(MarketableIntakeSchema);

// ---------------------------------------------------------------------------
// Public routes
// ---------------------------------------------------------------------------

/** The largest public catalog page (each item is checked against the gate). */
export const MAX_PUBLIC_CATALOG_PAGE_SIZE = 20;
/** Items per public page when the client sends no `limit`. */
export const DEFAULT_PUBLIC_CATALOG_PAGE_SIZE = 10;

/** A program level, as the catalog shows it. */
export const CatalogProgramLevelSchema = z.enum(['ug', 'pg', 'ce', 'micro']);

/** A subject code of the HQ curriculum (curriculum.subjects). */
export const CatalogSubjectCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);

/** The most subjects one public catalog query may name. */
export const MAX_PUBLIC_CATALOG_SUBJECTS = 20;
/** The longest public catalog text search. */
export const MAX_PUBLIC_CATALOG_SEARCH_LENGTH = 100;

/** The subject code pattern, one code (curriculum.subjects). */
const SUBJECT_CODE = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * A comma-separated list (task 22b): `ug,pg`. Every part must pass `allowed`
 * and the list holds 1 to `max` parts; an empty part (`ug,,pg`, `ug,`) is
 * refused. Checked by splitting, with a length bound first, never by a
 * pattern built at run time (no dynamic RegExp, Semgrep
 * detect-non-literal-regexp); repeats are harmless.
 */
function commaList(
  allowed: (part: string) => boolean,
  max: number,
  maxLength: number,
  description: string,
) {
  return z
    .string()
    .max(maxLength)
    .describe(description)
    .refine(
      (value) => {
        const parts = value.split(',');
        return parts.length <= max && parts.every(allowed);
      },
      { message: 'a comma-separated list of allowed values' },
    );
}

/** One of the fixed values of an enum schema. */
const oneOf = (values: readonly string[]) => (part: string) => values.includes(part);

/**
 * Query of GET /v1/public/catalog. A `limit` above the cap is refused with
 * 400, never cut. The filters (task 22b; design "2. Public site and
 * sign-in" page 04) run in the database before paging, so a page never
 * hides a match: values within a filter are OR-ed, the filters AND-ed.
 * Every value is allow-listed (levels and modes are fixed lists, subjects
 * are codes, the text search letters and digits with spaces and simple
 * punctuation), so a filter cannot carry SQL or tsquery syntax.
 */
export const PublicCatalogQuerySchema = z.strictObject({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_PUBLIC_CATALOG_PAGE_SIZE)
    .default(DEFAULT_PUBLIC_CATALOG_PAGE_SIZE),
  cursor: CursorSchema.optional(),
  /** Only entries for students in this country. */
  country: COUNTRY_CODE.optional(),
  /** Program levels, comma-separated: `ug,pg`. */
  level: commaList(
    oneOf(CatalogProgramLevelSchema.options),
    CatalogProgramLevelSchema.options.length,
    40,
    `Comma-separated levels, each one of: ${CatalogProgramLevelSchema.options.join(', ')}`,
  ).optional(),
  /** Subject codes, comma-separated, at most 20. */
  subject: commaList(
    (part) => SUBJECT_CODE.test(part),
    MAX_PUBLIC_CATALOG_SUBJECTS,
    MAX_PUBLIC_CATALOG_SUBJECTS * 41,
    `Comma-separated subject codes (^[a-z][a-z0-9_]{0,39}$), at most ${MAX_PUBLIC_CATALOG_SUBJECTS}`,
  ).optional(),
  /** Delivery modes ("How you study"), comma-separated: `online,hybrid`. */
  mode: commaList(
    oneOf(CatalogDeliveryModeSchema.options),
    CatalogDeliveryModeSchema.options.length,
    60,
    `Comma-separated delivery modes, each one of: ${CatalogDeliveryModeSchema.options.join(', ')}`,
  ).optional(),
  /**
   * Words of the program name; each word matches the start of a word
   * (`comp` finds "Computer Science"), and every word must match.
   */
  q: z
    .string()
    .max(MAX_PUBLIC_CATALOG_SEARCH_LENGTH)
    .regex(/^[\p{L}\p{N}][\p{L}\p{N} '&.,-]*$/u)
    .optional(),
});

/** Splits an allow-listed comma list of the public catalog query. */
export function splitCatalogList<T extends string>(value: string | undefined): T[] | undefined {
  return value === undefined ? undefined : ([...new Set(value.split(','))] as T[]);
}

/**
 * The words of a public catalog text search: runs of letters and digits,
 * lower-cased, without repeats (task 22b). Punctuation only separates.
 */
export function catalogSearchWords(q: string): string[] {
  return [
    ...new Set(
      q
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word !== ''),
    ),
  ];
}

/** Path of one public entry. */
export const PublicCatalogEntryParamsSchema = z.strictObject({ entryId: UUID });

/** Why a shown entry is not open for applications now. */
export const CatalogClosedReasonSchema = z.enum([
  'deadline_passed',
  'authorization_not_current',
  'program_version_retired',
]);

/** A student-facing price of the approved fee version in force (CMS-FIN-01). */
export const CatalogFeeSchema = z.strictObject({
  kind: z.enum(['tuition', 'application', 'service']),
  code: z.string(),
  description: z.string(),
  amountMinor: MinorUnitsSchema,
  currency: CurrencyCodeSchema,
});

/**
 * The awarding body and recognition notes of the program authorization the
 * gate allows, word for word (HEF-03, Decisions 16); null when the gate
 * does not allow the sale now.
 */
export const CatalogRecognitionSchema = z.strictObject({
  awardingBody: z.string(),
  recognitionNotes: z.string(),
});

/** One public catalog entry, as the program list shows it. */
export const PublicCatalogEntrySchema = z.strictObject({
  id: UUID,
  /** The tenant that markets the entry. */
  tenantId: UUID,
  /** The HQ-approved program name (a tenant publishes no text of its own, Decisions 18). */
  title: z.string(),
  program: z.strictObject({
    programVersionId: UUID,
    code: z.string(),
    name: z.string(),
    level: CatalogProgramLevelSchema,
    /** The HQ subject the program belongs to, or null when HQ has not set one. */
    subject: z.strictObject({ code: CatalogSubjectCodeSchema, name: z.string() }).nullable(),
  }),
  /** The catalog version: the approved program version this entry sells (CMS-ADM-01). */
  catalogVersion: z.number().int().min(1),
  /** The day that version took effect (CMS-ADM-01). */
  effectiveFrom: CIVIL_DATE,
  publishedFrom: INSTANT,
  publishedTo: INSTANT.nullable(),
  countryCode: COUNTRY_CODE,
  deliveryMode: CatalogDeliveryModeSchema,
  durationMonths: z.number().int().min(1),
  totalCreditsX100: z.number().int().min(0),
  creditType: z.string(),
  intake: z.strictObject({
    intakeId: UUID,
    sessionName: z.string(),
    startsOn: CIVIL_DATE,
    endsOn: CIVIL_DATE,
    applicationDeadline: INSTANT,
  }),
  openForApplications: z.boolean(),
  closedReason: CatalogClosedReasonSchema.nullable(),
  recognition: CatalogRecognitionSchema.nullable(),
  fees: z.array(CatalogFeeSchema).max(50),
});

/** One public catalog entry with everything the program page shows. */
export const PublicCatalogEntryDetailSchema = PublicCatalogEntrySchema.extend({
  entryCriteria: z
    .array(
      z.strictObject({
        position: z.number().int().min(1),
        kind: z.enum(['academic', 'language', 'age', 'experience', 'other']),
        description: z.string(),
      }),
    )
    .max(50),
  outcomes: z.array(z.strictObject({ code: z.string(), description: z.string() })).max(50),
  courses: z
    .array(
      z.strictObject({
        code: z.string(),
        title: z.string(),
        kind: z.enum(['core', 'elective']),
        recommendedSessionNo: z.number().int().min(1).nullable(),
        creditsX100: z.number().int().min(0),
      }),
    )
    .max(200),
  /** The key dates of the intake's session (CMS-SIS-03), in time order. */
  deadlines: z
    .array(
      z.strictObject({
        kind: z.enum([
          'registration_open',
          'registration_close',
          'add_deadline',
          'drop_deadline',
          'census',
          'withdraw_with_w',
          'last_withdrawal',
          'grades_due',
          'grade_release',
          'conferral',
        ]),
        at: INSTANT,
      }),
    )
    .max(10),
});

/** A page of the public catalog. */
export const PublicCatalogPageSchema = z.strictObject({
  items: z.array(PublicCatalogEntrySchema).max(MAX_PUBLIC_CATALOG_PAGE_SIZE),
  nextCursor: CursorSchema.nullable(),
});

/**
 * GET /v1/public/catalog/filters (task 22b): what the catalogue's filters
 * offer. `countries` are the markets with at least one entry the public
 * list shows now (published, and allowed or only paused by the enrollment
 * gate), so the "Studying from" filter never names a market IVU has not
 * opened (SRS section 30); `subjects` are HQ's subjects with such an entry,
 * so the filter never offers a subject IVU does not sell now.
 */
export const PublicCatalogFiltersSchema = z.strictObject({
  countries: z.array(COUNTRY_CODE).max(300),
  subjects: z.array(z.strictObject({ code: CatalogSubjectCodeSchema, name: z.string() })).max(200),
});

/** Body of POST /v1/tenants/{tenantId}/catalog-entries. */
export type CreateCatalogEntryRequest = z.infer<typeof CreateCatalogEntryRequestSchema>;
/** Body of POST .../publish. */
export type PublishCatalogEntryRequest = z.infer<typeof PublishCatalogEntryRequestSchema>;
/** Body of POST .../withdraw. */
export type WithdrawCatalogEntryRequest = z.infer<typeof WithdrawCatalogEntryRequestSchema>;
/** A catalog entry. */
export type CatalogEntry = z.infer<typeof CatalogEntrySchema>;
/** A delivery mode of a market. */
export type CatalogDeliveryMode = z.infer<typeof CatalogDeliveryModeSchema>;
/** A catalog entry status. */
export type CatalogEntryStatus = z.infer<typeof CatalogEntryStatusSchema>;
/** A withdrawal reason. */
export type CatalogWithdrawalReason = z.infer<typeof CatalogWithdrawalReasonSchema>;
/** A marketable intake. */
export type MarketableIntake = z.infer<typeof MarketableIntakeSchema>;
/** Query of the tenant's entry list. */
export type ListCatalogEntriesQuery = z.infer<typeof ListCatalogEntriesQuerySchema>;
/** A page of the tenant's entries. */
export type CatalogEntryPage = z.infer<typeof CatalogEntryPageSchema>;
/** A page of marketable intakes. */
export type MarketableIntakePage = z.infer<typeof MarketableIntakePageSchema>;
/** Query of the public catalog. */
export type PublicCatalogQuery = z.infer<typeof PublicCatalogQuerySchema>;
/** Why a shown entry is closed. */
export type CatalogClosedReason = z.infer<typeof CatalogClosedReasonSchema>;
/** A catalog price. */
export type CatalogFee = z.infer<typeof CatalogFeeSchema>;
/** Recognition text from the authorization. */
export type CatalogRecognition = z.infer<typeof CatalogRecognitionSchema>;
/** One public entry. */
export type PublicCatalogEntry = z.infer<typeof PublicCatalogEntrySchema>;
/** One public entry with its program page details. */
export type PublicCatalogEntryDetail = z.infer<typeof PublicCatalogEntryDetailSchema>;
/** A page of the public catalog. */
export type PublicCatalogPage = z.infer<typeof PublicCatalogPageSchema>;
/** A program level. */
export type CatalogProgramLevel = z.infer<typeof CatalogProgramLevelSchema>;
/** What the public catalogue's filters offer. */
export type PublicCatalogFilters = z.infer<typeof PublicCatalogFiltersSchema>;
