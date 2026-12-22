import type { ExportRedaction, ExportSectionSummary, PrivacyExportPackage } from '@ivu/contracts';

// The export package of an access request (Milestone 1 task 46; SRS SEC-08;
// GDPR Art. 15(4): the right of access must not adversely affect the rights
// of others). Collectors declare each field's class; this builder keeps the
// subject's own data and withholds everything else with a recorded legal
// exemption:
//
// - `third_party`: another person's data (a staff member who captured a
//   consent, an emergency contact) -> `third_party_rights`;
// - `reporter`: anything that could identify a safeguarding reporter
//   -> `safeguarding_reporter_protection`. A field whose NAME mentions a
//   reporter is treated as `reporter` whatever its declared class, so a
//   collector that forgets to declare it still never reveals one;
// - `withheld`: sensitive data held back under a named exemption.
//
// The redaction record names the category, the field, the exemption and a
// count, never a value: it is shown to the officer and the approver and
// kept with the package.

/** A plain JSON value inside an export item. */
export type ExportValue = string | number | boolean | null;

/** How a collected field is treated. */
export type ExportFieldClass = 'subject' | 'third_party' | 'reporter' | 'withheld';

/** A field a collector declares with its class. */
export interface ClassifiedField {
  readonly value: ExportValue;
  readonly class: ExportFieldClass;
  /** The legal exemption of a `withheld` field. */
  readonly exemption?: string;
}

/** One collected item: plain values are the subject's own data. */
export type CollectedItem = Readonly<Record<string, ExportValue | ClassifiedField>>;

/** One section of the export, one category of data. */
export interface CollectedSection {
  readonly category: string;
  readonly items: readonly CollectedItem[];
}

/** The built package with its summaries for the approver. */
export interface BuiltExport {
  readonly package: PrivacyExportPackage;
  readonly sections: ExportSectionSummary[];
  readonly redactions: ExportRedaction[];
}

/** The exemption codes the builder records. */
export const EXPORT_EXEMPTIONS = {
  thirdParty: 'third_party_rights',
  reporter: 'safeguarding_reporter_protection',
} as const;

const REPORTER_NAME = /report(?:er|ed_?by|ing_?person)/i;
const FIELD_NAME = /^[a-zA-Z][a-zA-Z0-9]{0,63}$/;
const CATEGORY = /^[a-z][a-z0-9_]{0,63}$/;
const EXEMPTION = /^[a-z][a-z0-9_]{0,63}$/;

/** Thrown for a malformed collector result (a programming error, never user input). */
export class ExportBuildError extends Error {
  override readonly name = 'ExportBuildError';
}

function isClassified(value: ExportValue | ClassifiedField): value is ClassifiedField {
  return typeof value === 'object' && value !== null;
}

/**
 * Builds the package: the subject's own values only, and a redaction record
 * for everything withheld.
 */
export function buildExportPackage(input: {
  readonly subjectPersonId: string;
  readonly generatedAt: Date;
  readonly sections: readonly CollectedSection[];
}): BuiltExport {
  const counts = new Map<string, ExportRedaction>();
  const withhold = (category: string, field: string, exemption: string): void => {
    const key = `${category}\u0000${field}\u0000${exemption}`;
    const current = counts.get(key);
    counts.set(key, {
      category,
      field,
      exemption,
      count: (current?.count ?? 0) + 1,
    });
  };

  const sections = input.sections.map((section) => {
    if (!CATEGORY.test(section.category)) throw new ExportBuildError('export.category_invalid');
    const items = section.items.map((item) => {
      const kept: Record<string, ExportValue> = {};
      for (const [field, raw] of Object.entries(item)) {
        if (!FIELD_NAME.test(field)) throw new ExportBuildError('export.field_invalid');
        // A reporter is never revealed, whatever the collector declared.
        if (REPORTER_NAME.test(field)) {
          withhold(section.category, field, EXPORT_EXEMPTIONS.reporter);
          continue;
        }
        if (!isClassified(raw)) {
          kept[field] = raw;
          continue;
        }
        switch (raw.class) {
          case 'subject':
            kept[field] = raw.value;
            break;
          case 'third_party':
            withhold(section.category, field, EXPORT_EXEMPTIONS.thirdParty);
            break;
          case 'reporter':
            withhold(section.category, field, EXPORT_EXEMPTIONS.reporter);
            break;
          case 'withheld':
            if (raw.exemption === undefined || !EXEMPTION.test(raw.exemption)) {
              throw new ExportBuildError('export.exemption_missing');
            }
            withhold(section.category, field, raw.exemption);
            break;
        }
      }
      return kept;
    });
    return { category: section.category, items };
  });

  const redactions = [...counts.values()].sort(
    (a, b) =>
      a.category.localeCompare(b.category) ||
      a.field.localeCompare(b.field) ||
      a.exemption.localeCompare(b.exemption),
  );
  return {
    package: {
      format: 'ivu.privacy-export.v1',
      generatedAt: input.generatedAt.toISOString(),
      subjectPersonId: input.subjectPersonId,
      sections,
      // The subject's copy never lists reporter-protection lines: even the
      // category and field would tell them a report about them exists
      // (security review of task 46). The officer's and approver's record
      // keeps them.
      redactions: redactions.filter(
        (redaction) => redaction.exemption !== EXPORT_EXEMPTIONS.reporter,
      ),
    },
    sections: sections.map((section) => ({
      category: section.category,
      count: section.items.length,
    })),
    redactions,
  };
}

/** The largest package in bytes (the database CHECK allows its envelope). */
export const MAX_EXPORT_BYTES = 1_048_576;
