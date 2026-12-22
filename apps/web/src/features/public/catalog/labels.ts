import type {
  CatalogClosedReason,
  CatalogDeliveryMode,
  CatalogFee,
  PublicCatalogEntry,
  PublicCatalogEntryDetail,
} from '@ivu/contracts';

/** Words for the programme levels of the catalog contract (task 22). */
export const LEVEL_LABEL: Record<PublicCatalogEntry['program']['level'], string> = {
  ug: 'Undergraduate',
  pg: 'Postgraduate',
  ce: 'Continuing education',
  micro: 'Short course',
};

/** How a programme is studied in a market (FMS-02 delivery modes). */
export const DELIVERY_LABEL: Record<CatalogDeliveryMode, string> = {
  online: 'Fully online',
  support_centre: 'Online with a support centre',
  hybrid: 'Online and at a centre',
};

/**
 * Why an entry the catalog shows is not open for applications. The page says so in words and
 * offers no Apply button (REG-02, Decisions 16).
 */
export const CLOSED_REASON: Record<CatalogClosedReason, string> = {
  deadline_passed: 'The application deadline for this intake has passed.',
  authorization_not_current:
    'This programme is not approved for new applications in this country at the moment.',
  program_version_retired: 'This version of the programme does not take new students.',
};

/** The key dates of an intake's session (CMS-SIS-03). */
export const DEADLINE_LABEL: Record<PublicCatalogEntryDetail['deadlines'][number]['kind'], string> =
  {
    registration_open: 'Course registration opens',
    registration_close: 'Course registration closes',
    add_deadline: 'Last day to add a course',
    drop_deadline: 'Last day to drop a course',
    census: 'Census date',
    withdraw_with_w: 'Last day to withdraw with a W',
    last_withdrawal: 'Last day to withdraw',
    grades_due: 'Grades due',
    grade_release: 'Grades released',
    conferral: 'Awards conferred',
  };

/** The kinds of entry requirement. */
export const CRITERION_LABEL: Record<
  PublicCatalogEntryDetail['entryCriteria'][number]['kind'],
  string
> = {
  academic: 'Qualifications',
  language: 'English',
  age: 'Age',
  experience: 'Experience',
  other: 'Other',
};

/**
 * True when the page may offer "Apply": the entry is open and the API sent the awarding body and
 * recognition notes of an approved authorization. Without them the API itself says the sale is
 * not allowed now (Decisions 16), so the page never offers Apply. The server checks again when the
 * application is sent; this only avoids offering a step that cannot succeed.
 */
export const canApply = (entry: PublicCatalogEntry): boolean =>
  entry.openForApplications && entry.recognition !== null;

/** A length in months as words: "4 years", "18 months", "1 year 6 months". */
export function formatDuration(months: number): string {
  const years = Math.floor(months / 12);
  const rest = months % 12;
  const y = years === 1 ? '1 year' : `${years} years`;
  const m = rest === 1 ? '1 month' : `${rest} months`;
  if (years === 0) return m;
  return rest === 0 ? y : `${y} ${m}`;
}

/** Credits sent as hundredths: 13000 credit_hours reads "130 credit hours". */
export function formatCredits(creditsX100: number, creditType: string): string {
  const whole = creditsX100 / 100;
  const amount = Number.isInteger(whole) ? String(whole) : whole.toFixed(2).replace(/0$/, '');
  return `${amount} ${creditType.replace(/_/g, ' ')}`;
}

const REGIONS = new Intl.DisplayNames(['en-GB'], { type: 'region' });

/** A country's English name from its ISO code; the code itself when the name is unknown. */
export function countryName(code: string): string {
  try {
    return REGIONS.of(code) ?? code;
  } catch {
    return code;
  }
}

/** The entry's tuition fee, the figure the list shows. */
export const tuitionOf = (entry: PublicCatalogEntry): CatalogFee | undefined =>
  entry.fees.find((f) => f.kind === 'tuition');
