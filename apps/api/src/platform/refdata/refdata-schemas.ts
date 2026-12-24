import * as z from 'zod';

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

/** A lowercase canonical UUID, as PostgreSQL prints it (fixed ids, D23). */
const id = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'lowercase UUID');
/** A short lowercase code: role codes, reasons, purposes. */
const code = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'lowercase code');
/** An upper-case catalog code: programs, courses, schemes. */
const catalogCode = z.string().regex(/^[A-Z0-9][A-Z0-9_-]{0,39}$/, 'upper-case code');
/** A grade code of a grade scheme (A, B+, P, F). */
const gradeCode = z.string().regex(/^[A-Z][A-Z0-9+-]{0,7}$/, 'grade code');
const countryCode = z.string().regex(/^[A-Z]{2}$/, 'ISO 3166-1 alpha-2 code');
/** A subject code (curriculum.subjects, task 22b). */
const subjectCode = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'lower-case subject code');
/** Visible text: no control characters (they hide content in reviews). */
const label = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    // eslint-disable-next-line no-control-regex -- the check is for control characters
    .regex(/^[^\u0000-\u001f\u007f]*$/, 'no control characters');
const description = z.string().max(2000);
const positive = z.int().min(1);
const date = z.iso.date();
const instant = z.iso.datetime({ offset: true });
/** A JSON object read whole by its module (progression rules, AI rules). */
const jsonObject = z.record(z.string(), z.json());

/**
 * One approver record of a sensitive file (owner decision 2026-12-19). The
 * last record's `dataSha256` must equal the hash of the file's data, so a
 * change without a new record fails CI (refdata-parse.ts).
 */
export const approvalSchema = z.strictObject({
  /** Change id, referenced by the rows the change approved. */
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'change id'),
  summary: label(500),
  /** Who prepared the change (an agent or a person's role), never the approver. */
  preparedBy: code,
  /**
   * Sensitive reference data is approved by the owner only (decision log
   * 2026-12-19); `test_fixture` marks the fake rows of fixtures/, which only
   * development and test databases get. Each set accepts only its own value.
   */
  approver: z.enum(['owner', 'test_fixture']),
  /** The pull request on which the approver approves the change. */
  pullRequest: positive,
  /** SHA-256 (hex) of the canonical JSON of the file without `approvals`. */
  dataSha256: z.string().regex(/^[0-9a-f]{64}$/, 'SHA-256 hex'),
});

/** An approver record of a sensitive file. */
export type Approval = z.infer<typeof approvalSchema>;

const approvals = z.array(approvalSchema).min(1);
/** The approval (change id) a versioned row belongs to. */
const approvalRef = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'change id');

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
// curriculum.json (sensitive)
// ---------------------------------------------------------------------------

const versionStatus = z.enum(['approved', 'retired']);
/** A reference to one version of a coded catalog item. */
const versionRef = z.strictObject({ code: catalogCode, version: positive });

/** apps/api/refdata/curriculum.json */
export const curriculumFileSchema = z.strictObject({
  approvals,
  creditTypes: z.array(
    z.strictObject({
      code: z.string().regex(/^(?:[a-z][a-z0-9_]{0,31}|ext:[a-z0-9_.-]{1,60})$/),
      label: label(200),
      sourceStandard: z.string().max(200),
    }),
  ),
  /**
   * Subjects that group programs for catalog search (task 22b). Optional so
   * a file written before them stays valid (and keeps its approval hash).
   */
  subjects: z.array(z.strictObject({ code: subjectCode, name: label(200) })).optional(),
  gradeSchemes: z.array(
    z.strictObject({
      id,
      code: catalogCode,
      name: label(200),
      versions: z.array(
        z.strictObject({
          id,
          versionNo: positive,
          status: versionStatus,
          approval: approvalRef,
          /** In order: position = index + 1. */
          bands: z
            .array(
              z.strictObject({
                code: gradeCode,
                minPercentBp: z.int().min(0).max(10_000),
                gradePointsX100: z.int().min(0).max(1_000),
                isPassing: z.boolean(),
                countsInGpa: z.boolean(),
                countsAsAttempted: z.boolean(),
              }),
            )
            .min(1),
        }),
      ),
    }),
  ),
  academicRules: z.array(
    z.strictObject({
      id,
      code: catalogCode,
      versionNo: positive,
      gpaMethod: z.enum(['credit_weighted', 'unweighted']),
      repeatPolicy: z.enum(['best', 'latest', 'average']),
      probationBelowGpaX100: z.int().min(0).max(1_000).nullable(),
      maxCourseAttempts: z.int().min(1).max(10),
      progressionRules: jsonObject,
      status: versionStatus,
      approval: approvalRef,
    }),
  ),
  courses: z.array(
    z.strictObject({
      id,
      code: catalogCode,
      title: label(300),
      versions: z.array(
        z.strictObject({
          id,
          versionNo: positive,
          creditsX100: z.int().min(0).max(100_000),
          creditType: z.string(),
          /** Optional override of the program's grade scheme. */
          gradeScheme: versionRef.nullable(),
          status: versionStatus,
          approval: approvalRef,
          prerequisites: z.array(
            z.strictObject({
              id,
              groupNo: positive,
              kind: z.enum(['prerequisite', 'corequisite', 'antirequisite']),
              courses: z
                .array(z.strictObject({ course: catalogCode, minGradeCode: gradeCode.nullable() }))
                .min(1),
            }),
          ),
        }),
      ),
    }),
  ),
  programs: z.array(
    z.strictObject({
      id,
      code: catalogCode,
      name: label(300),
      level: z.enum(['ug', 'pg', 'ce', 'micro']),
      /** The program's subject (task 22b); set once, never changed. */
      subject: subjectCode.optional(),
      awardingBody: label(300),
      versions: z.array(
        z.strictObject({
          id,
          versionNo: positive,
          status: versionStatus,
          totalCreditsX100: z.int().min(0).max(1_000_000),
          creditType: z.string(),
          durationMonths: z.int().min(1).max(120),
          gradeScheme: versionRef,
          academicRules: versionRef,
          effectiveFrom: date,
          approval: approvalRef,
          courses: z.array(
            z.strictObject({
              course: versionRef,
              kind: z.enum(['core', 'elective']),
              recommendedSessionNo: z.int().min(1).max(40).nullable(),
            }),
          ),
          requirements: z.array(
            z.strictObject({
              id,
              parentId: id.nullable(),
              kind: z.enum(['all_of', 'n_of', 'min_credits', 'course_list']),
              minCount: z.int().min(1).max(100).nullable(),
              minCreditsX100: z.int().min(0).max(1_000_000).nullable(),
              minGradeCode: gradeCode.nullable(),
              position: positive,
              /** Course codes the requirement counts. */
              courses: z.array(catalogCode),
            }),
          ),
          /**
           * Entry criteria published in the catalog (CMS-ADM-01; task 22).
           * Optional, so files written before task 22 keep their data hash.
           */
          entryCriteria: z
            .array(
              z.strictObject({
                position: z.int().min(1).max(50),
                kind: z.enum(['academic', 'language', 'age', 'experience', 'other']),
                description: label(1000),
              }),
            )
            .max(50)
            .default([]),
          /** Learning outcomes published in the catalog (CMS-ADM-01; task 22). */
          outcomes: z
            .array(
              z.strictObject({
                code: z.string().regex(/^[A-Z0-9][A-Z0-9_.-]{0,19}$/, 'outcome code'),
                position: z.int().min(1).max(50),
                description: label(1000),
              }),
            )
            .max(50)
            .default([]),
        }),
      ),
    }),
  ),
  /**
   * Eligibility rules per program version (Milestone 1 task 26, CMS-ADM-03):
   * versioned on their own, so a new rule version may follow a program
   * version that already exists. Optional so a file written before them
   * stays valid (and keeps its approval hash).
   */
  eligibilityRules: z
    .array(
      z.strictObject({
        id,
        /** The program version the rule is for. */
        programVersion: versionRef,
        versionNo: positive,
        status: versionStatus,
        effectiveFrom: date,
        approval: approvalRef,
        /** The checks an applicant must pass; the counsellor verifies each. */
        checks: z
          .array(
            z.strictObject({
              code: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'check code'),
              kind: z.enum(['academic', 'language', 'experience', 'other']),
              /** The document kind that evidences it when verified from an upload. */
              evidence: z.enum(['transcript', 'english_test', 'other']),
            }),
          )
          .min(1)
          .max(20),
      }),
    )
    .optional(),
  /**
   * Versioned credit frameworks (Milestone 1 task 56, HEF-02): the workload
   * one credit stands for and the credits of a full-time year, per version
   * of a credit type. Optional so a file written before them stays valid.
   */
  creditFrameworks: z
    .array(
      z.strictObject({
        id,
        creditType: z.string().regex(/^(?:[a-z][a-z0-9_]{0,31}|ext:[a-z0-9_.-]{1,60})$/),
        versionNo: positive,
        status: versionStatus,
        effectiveFrom: date,
        /** Hundredths of an hour (ECTS: 25 to 30 hours, so 2500 to 3000). */
        learningHoursPerCreditX100: z.int().min(1).max(1_000_000),
        /** Hundredths of a credit (ECTS: 60, so 6000). */
        fullTimeYearCreditsX100: z.int().min(1).max(1_000_000),
        approval: approvalRef,
      }),
    )
    .optional(),
  /**
   * Approved equivalence mappings (Milestone 1 task 56, CMS-ADM-06, HEF-02):
   * a course of another institution, counted in a framework version with at
   * least the minimum credits, is equivalent to one IVU course. A transfer
   * between two frameworks is approved only through such a row; a human
   * approver still decides every request.
   */
  equivalenceMappings: z
    .array(
      z.strictObject({
        id,
        /** One canonical spelling (NFKC, single spaces, trimmed), as the table checks. */
        sourceInstitution: label(200).refine(
          (value) =>
            value === value.normalize('NFKC') &&
            !/[\t\n\v\f\r\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\u2800\ufff9-\ufffb]|\p{Default_Ignorable_Code_Point}/u.test(
              value,
            ) &&
            !value.includes('  ') &&
            value === value.trim(),
          'one canonical spelling: NFKC, single spaces, nothing to trim',
        ),
        sourceCourseCode: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$/, 'course code'),
        /** The framework version the source credits are counted in. */
        sourceFramework: z.strictObject({
          creditType: z.string().regex(/^(?:[a-z][a-z0-9_]{0,31}|ext:[a-z0-9_.-]{1,60})$/),
          version: positive,
        }),
        minSourceCreditsX100: z.int().min(1).max(100_000),
        /** The IVU course (its code) the course is equivalent to. */
        targetCourse: catalogCode,
        status: versionStatus,
        validFrom: date,
        validTo: date.nullable(),
        approval: approvalRef,
      }),
    )
    .optional(),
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
          /** The notice text (core.files, task 6); required once published. */
          fileId: id.nullable(),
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
