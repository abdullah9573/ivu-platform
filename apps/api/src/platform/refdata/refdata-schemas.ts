import * as z from 'zod';
import {
  id,
  code,
  countryCode,
  description,
  label,
  positive,
  date,
  instant,
  jsonObject,
  approvals,
  approvalRef,
  approvalSchema,
} from './refdata-schema-parts.js';
import { curriculumFileSchema, versionRef } from './refdata-curriculum-schema.js';

// Zod schemas of the reviewed reference-data files in apps/api/refdata/
// (Milestone 1 task 1; database design D2, D23; decision log 2026-12-19,
// Q-13). The files stand in for the control plane until it exists: a
// change is a pull request, CI validates the files against these schemas,
// and the sync tool writes them to the kind R tables as app_refdata_sync.
//
// Sensitive files (owner decision 2026-12-19: compliance, curriculum and
// the role catalog) carry an `approvals` list; every change adds an entry
// naming who must approve it and the SHA-256 of the data it covers. See
// refdata-parse.ts for the check.

export { approvalSchema, curriculumFileSchema };
export type { Approval } from './refdata-schema-parts.js';

// ---------------------------------------------------------------------------
// ref.json: currencies, countries, languages, accommodation types (not sensitive)
// ---------------------------------------------------------------------------

/** apps/api/refdata/ref.json */
export const refFileSchema = z.strictObject({
  currencies: z.array(
    z.strictObject({
      code: z.string().regex(/^[A-Z]{3}$/, 'ISO 4217 code'),
      name: label(200),
      minorUnitExponent: z.int().min(0).max(4),
    }),
  ),
  countries: z.array(
    z.strictObject({
      code: countryCode,
      name: label(200),
      defaultCurrency: z.string().regex(/^[A-Z]{3}$/),
      defaultTimezone: label(64),
    }),
  ),
  languages: z.array(
    z.strictObject({
      code: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, 'BCP 47 tag'),
      name: label(200),
      direction: z.enum(['ltr', 'rtl']),
    }),
  ),
  /**
   * Accommodation types (Milestone 1 task 67, Decisions 46): instructions
   * for the people who apply them, never reasons. Optional: the production
   * file holds none until the owner supplies the accommodations policy.
   */
  accommodationTypes: z
    .array(
      z.strictObject({
        code: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'lower-case code'),
        label: label(200),
        /** Extra time in timed assessments, basis points of the set time; null for none. */
        extraTimeBp: z.int().min(1).max(20000).nullable(),
        status: z.enum(['active', 'retired']),
      }),
    )
    .optional(),
});

// ---------------------------------------------------------------------------
// role-catalog.json (sensitive: permissions, grantability, removability,
// conflicts; owner decision 2026-12-19)
// ---------------------------------------------------------------------------

const permissionCode = z
  .string()
  .regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/, 'module.resource.action');

/** apps/api/refdata/role-catalog.json */
export const roleCatalogFileSchema = z.strictObject({
  approvals,
  permissions: z.array(
    z.strictObject({ code: permissionCode, description, isSensitive: z.boolean() }),
  ),
  roles: z.array(
    z.strictObject({
      id,
      code,
      name: label(200),
      description,
      scopeLevel: z.enum(['hq', 'region', 'country', 'franchise', 'centre', 'self']),
      objectScopeType: z
        .enum(['course_offering', 'section', 'assessment_delivery', 'exam_sitting'])
        .nullable(),
      inheritsDown: z.boolean(),
      allowsGlobalScope: z.boolean(),
      requiresMfa: z.boolean(),
      isPrivileged: z.boolean(),
      requiresApproval: z.boolean(),
      grantNeedsSecondApprover: z.boolean(),
      maxGrantDays: z.int().min(1).max(3660).nullable(),
      status: z.enum(['active', 'retired']),
      /** Permission codes the role holds. */
      permissions: z.array(permissionCode),
      /** Role codes this role may grant (core.role_grantability). */
      grants: z.array(code),
      /** Role codes whose holders this role may remove (core.role_removability). */
      removes: z.array(code),
    }),
  ),
  conflicts: z.array(z.strictObject({ roles: z.tuple([code, code]), reason: code })),
});

// ---------------------------------------------------------------------------
// compliance.json (sensitive; REG-01, REG-02, HEF-01)
// ---------------------------------------------------------------------------

/**
 * The five roles of the authorization matrix (SRS §30, milestone Decisions
 * 20): five different named people sign each country policy and program
 * authorization row, one per role.
 */
export const SIGNATORY_ROLES = [
  'academic_board',
  'registrar',
  'legal_counsel',
  'security_officer',
  'franchise_director',
] as const;

/** A role of the authorization matrix. */
export type SignatoryRole = (typeof SIGNATORY_ROLES)[number];

/**
 * The REG-01 legal-review areas: franchise disclosure, registration,
 * education licensing, consumer protection, tax, privacy, employment and
 * AI delivery restrictions (decision log 2026-12-20).
 */
export const LEGAL_REVIEW_AREAS = [
  'franchise_disclosure',
  'registration',
  'education_licensing',
  'consumer_protection',
  'tax',
  'privacy',
  'employment',
  'ai_delivery',
] as const;

/** A REG-01 legal-review area. */
export type LegalReviewArea = (typeof LEGAL_REVIEW_AREAS)[number];

/**
 * The prefix every fixture signatory carries, and no production signatory
 * may: fake sign-offs can never pass as real ones (Decisions 25, Q-29).
 */
export const FIXTURE_SIGNATORY_PREFIX = 'fixture_';

/**
 * Sign-offs of one row: at most one per role. A signatory is a stable
 * handle, never a name (no personal data in the repository); the owner
 * keeps the register of who holds each handle (Q-29). Completeness and
 * distinct people are checked in policy-references.ts and by the database
 * (migration 20261222100000).
 */
const signoffs = z
  .array(
    z.strictObject({
      role: z.enum(SIGNATORY_ROLES),
      signatory: code,
      signedOn: date,
    }),
  )
  .max(SIGNATORY_ROLES.length);

/** apps/api/refdata/compliance.json */
export const complianceFileSchema = z.strictObject({
  approvals,
  countryPolicies: z.array(
    z.strictObject({
      id,
      countryCode,
      versionNo: positive,
      launchStatus: z.enum(['blocked', 'approved']),
      residencyRule: z.enum(['none', 'in_country', 'in_region']),
      aiRules: jsonObject,
      guardianConsentAge: z.int().min(1).max(25).nullable(),
      effectiveFrom: date,
      approval: approvalRef,
      /** REG-01: one entry per area; an approved country needs all, cleared. */
      legalReview: z
        .array(
          z.strictObject({
            area: z.enum(LEGAL_REVIEW_AREAS),
            outcome: z.enum(['cleared', 'not_cleared']),
            /** Where the evidence is kept (a document reference, never its text). */
            evidenceRef: z.string().regex(/^[a-z0-9][a-z0-9_.:/#-]{0,127}$/, 'evidence reference'),
            reviewedOn: date,
          }),
        )
        .max(LEGAL_REVIEW_AREAS.length),
      signoffs,
    }),
  ),
  programAuthorizations: z.array(
    z.strictObject({
      id,
      program: versionRef,
      countryCode,
      deliveryMode: z.enum(['online', 'support_centre', 'hybrid']),
      awardingBody: label(300),
      qualificationLevel: z.enum(['ug', 'pg', 'ce', 'micro']),
      accreditationScope: description,
      assessmentRules: description,
      recognitionNotes: description,
      validFrom: instant,
      validTo: instant.nullable(),
      approval: approvalRef,
      /** Every authorization needs all five (Decisions 20). */
      signoffs,
      locations: z
        .array(
          z.strictObject({
            type: z.enum(['online', 'country', 'territory', 'centre']),
            ref: z.string().regex(/^[A-Za-z0-9*][A-Za-z0-9_.:-]{0,63}$/),
          }),
        )
        .min(1),
    }),
  ),
});

// ---------------------------------------------------------------------------
// privacy.json, finance-tax.json, territories.json (not sensitive)
// ---------------------------------------------------------------------------

/** apps/api/refdata/privacy.json */
export const privacyFileSchema = z.strictObject({
  purposes: z.array(
    z.strictObject({
      code,
      description: label(2000),
      legalBasis: z.enum([
        'consent',
        'contract',
        'legal_obligation',
        'legitimate_interest',
        'vital_interest',
        'public_task',
      ]),
      requiresConsent: z.boolean(),
    }),
  ),
  notices: z.array(
    z.strictObject({
      id,
      code,
      title: label(300),
      versions: z.array(
        z.strictObject({
          id,
          versionNo: positive,
          locale: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/),
          countryCode: countryCode.nullable(),
          /** The notice text, `refdata/files/<fileId>.txt` (fixtures: `refdata/fixtures/files/`); required once published. */
          fileId: id.nullable(),
          /**
           * SHA-256 of the text file `files/<fileId>.txt`, so the reviewed JSON pins the exact
           * text an applicant reads; required once published (click-through pass 2026-12-26).
           * Optional in the schema, so files written before it keep their data hash.
           */
          textSha256: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .nullable()
            .optional(),
          effectiveFrom: date,
          status: z.enum(['published', 'retired']),
          purposes: z.array(code).min(1),
        }),
      ),
    }),
  ),
  /**
   * Retention per data category (Milestone 1 task 46; SEC-08, TEN-06;
   * Decisions 38). A published rule never changes: a confirmed or corrected
   * period is a new version. `legalReview` stays `pending` until legal
   * confirms the period for the country (Q-33).
   */
  retentionRules: z.array(
    z.strictObject({
      id,
      dataCategory: code,
      countryCode: countryCode.nullable(),
      versionNo: positive,
      legalBasis: z.enum([
        'consent',
        'contract',
        'legal_obligation',
        'legitimate_interest',
        'vital_interest',
        'public_task',
      ]),
      /** Months kept after the trigger event; null: kept permanently. */
      keepForMonths: z.int().min(1).max(1200).nullable(),
      triggerEvent: z.enum([
        'created',
        'course_end',
        'graduation',
        'withdrawal',
        'last_activity',
        'contract_end',
        'conversion',
        'closed',
      ]),
      action: z.enum(['delete', 'anonymise', 'shred', 'archive', 'keep']),
      legalReview: z.enum(['pending', 'confirmed']),
      validFrom: date,
      status: z.enum(['published', 'retired']),
    }),
  ),
});

/** apps/api/refdata/finance-tax.json */
export const financeTaxFileSchema = z.strictObject({
  taxCodes: z.array(
    z.strictObject({
      id,
      jurisdiction: z.string().regex(/^[A-Z]{2}(-[A-Z0-9]{1,3})?$/),
      code,
      description: label(2000),
      rates: z.array(
        z.strictObject({
          id,
          rateBp: z.int().min(0).max(10_000),
          roundingScope: z.enum(['line', 'invoice']),
          roundingMode: z.enum(['half_up', 'half_even']),
          validFrom: date,
          validTo: date.nullable(),
        }),
      ),
    }),
  ),
});

/** apps/api/refdata/territories.json */
export const territoriesFileSchema = z.strictObject({
  territories: z.array(
    z.strictObject({
      id,
      countryCode,
      /** The parent's area code in the same country; null for the country itself. */
      parent: z
        .string()
        .regex(/^[A-Z0-9][A-Z0-9-]{0,15}$/)
        .nullable(),
      areaCode: z.string().regex(/^[A-Z0-9][A-Z0-9-]{0,15}$/),
      level: z.enum(['country', 'region', 'district', 'city']),
      name: label(200),
    }),
  ),
});

/** Every reference-data file, by file name, with its schema and sensitivity. */
export const REFDATA_FILES = {
  'ref.json': { schema: refFileSchema, sensitive: false },
  'role-catalog.json': { schema: roleCatalogFileSchema, sensitive: true },
  'curriculum.json': { schema: curriculumFileSchema, sensitive: true },
  'compliance.json': { schema: complianceFileSchema, sensitive: true },
  'privacy.json': { schema: privacyFileSchema, sensitive: false },
  'finance-tax.json': { schema: financeTaxFileSchema, sensitive: false },
  'territories.json': { schema: territoriesFileSchema, sensitive: false },
} as const;

/** A reference-data file name. */
export type RefdataFileName = keyof typeof REFDATA_FILES;

/** The parsed content of every file. */
export interface RefdataSet {
  readonly ref: z.infer<typeof refFileSchema>;
  readonly roleCatalog: z.infer<typeof roleCatalogFileSchema>;
  readonly curriculum: z.infer<typeof curriculumFileSchema>;
  readonly compliance: z.infer<typeof complianceFileSchema>;
  readonly privacy: z.infer<typeof privacyFileSchema>;
  readonly financeTax: z.infer<typeof financeTaxFileSchema>;
  readonly territories: z.infer<typeof territoriesFileSchema>;
}
