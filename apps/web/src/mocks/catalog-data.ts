/**
 * The preview public catalog (task 39), in the exact shapes of the task 22 contracts
 * (`PublicCatalogEntryDetail`, `PublicCatalogPage`; `catalog.test.tsx` parses every entry with the
 * contract schemas). Every programme, date, fee and note here is invented for the preview. The
 * recognition notes say so in their own words: the real text comes only from the signed programme
 * authorization, through the catalog API (HEF-03, Decisions 16). Never part of a production build
 * (`scripts/check-no-mocks.mjs`).
 */
import type { CatalogFee, PublicCatalogEntryDetail } from '@ivu/contracts';

/** The tenant that markets the preview entries (a fake id). */
const TENANT = '00000000-0000-4000-8000-0000000000a1';

/** Ids the tests and the applicant preview use. Clearly fake UUIDs. */
export const CATALOG_IDS = {
  bscCs: '00000000-0000-4000-8000-00000000c001',
  mscDs: '00000000-0000-4000-8000-00000000c002',
  certAi: '00000000-0000-4000-8000-00000000c003',
  bba: '00000000-0000-4000-8000-00000000c004',
  bscCsUae: '00000000-0000-4000-8000-00000000c005',
  /**
   * Open in the catalog, but the applicant preview refuses it at submission as no longer
   * authorised: the catalog may be up to five minutes old (task 22 cache), so the server's answer
   * when the application is sent is the one that counts (REG-02).
   */
  lapsed: '00000000-0000-4000-8000-00000000c011',
} as const;

/** Intake ids of the preview entries; the applicant preview's seeded applications use them. */
export const INTAKE_IDS = {
  bscCs: '00000000-0000-4000-8000-00000000d001',
  mscDs: '00000000-0000-4000-8000-00000000d002',
  certAi: '00000000-0000-4000-8000-00000000d003',
} as const;

/** The preview subjects (task 22b), as HQ's curriculum names them. */
export const PREVIEW_SUBJECTS = {
  computing: { code: 'computing', name: 'Computer Science' },
  data_ai: { code: 'data_ai', name: 'Data Science and AI' },
  business: { code: 'business', name: 'Business and Management' },
  education: { code: 'education', name: 'Education' },
} as const;

/** The subject of each preview programme, by programme code. */
const SUBJECT_OF: Record<string, (typeof PREVIEW_SUBJECTS)[keyof typeof PREVIEW_SUBJECTS]> = {
  'BSC-CS': PREVIEW_SUBJECTS.computing,
  'BSC-SE': PREVIEW_SUBJECTS.computing,
  'BSC-CYB': PREVIEW_SUBJECTS.computing,
  'FY-COMP': PREVIEW_SUBJECTS.computing,
  'MSC-DS': PREVIEW_SUBJECTS.data_ai,
  'BSC-DSAI': PREVIEW_SUBJECTS.data_ai,
  'CERT-AAI': PREVIEW_SUBJECTS.data_ai,
  'SC-PYDA': PREVIEW_SUBJECTS.data_ai,
  BBA: PREVIEW_SUBJECTS.business,
  MBA: PREVIEW_SUBJECTS.business,
  'PGCERT-ED': PREVIEW_SUBJECTS.education,
};

/** Clearly preview text, so nobody reads it as a real recognition claim. */
const RECOGNITION = {
  awardingBody: 'Imperial Virtual University (preview awarding body)',
  recognitionNotes:
    'Preview text only. On the live site this note is copied word for word from the signed programme authorisation for this country.',
};

const fee = (
  kind: CatalogFee['kind'],
  code: string,
  description: string,
  amountMinor: string,
  currency = 'PKR',
): CatalogFee => ({ kind, code, description, amountMinor, currency });

/** The key dates of an intake's session, in time order. */
const deadlines = (year: number): PublicCatalogEntryDetail['deadlines'] => [
  { kind: 'registration_open', at: `${year}-01-04T09:00:00Z` },
  { kind: 'registration_close', at: `${year}-02-12T17:00:00Z` },
  { kind: 'add_deadline', at: `${year}-02-26T17:00:00Z` },
  { kind: 'drop_deadline', at: `${year}-03-12T17:00:00Z` },
  { kind: 'last_withdrawal', at: `${year}-05-07T17:00:00Z` },
];

const COMPUTING_COURSES: PublicCatalogEntryDetail['courses'] = [
  {
    code: 'CS-101',
    title: 'Programming fundamentals',
    kind: 'core',
    recommendedSessionNo: 1,
    creditsX100: 300,
  },
  {
    code: 'CS-102',
    title: 'Discrete mathematics',
    kind: 'core',
    recommendedSessionNo: 1,
    creditsX100: 300,
  },
  {
    code: 'CS-103',
    title: 'Study skills and ethics',
    kind: 'core',
    recommendedSessionNo: 1,
    creditsX100: 200,
  },
  {
    code: 'CS-201',
    title: 'Data structures and algorithms',
    kind: 'core',
    recommendedSessionNo: 2,
    creditsX100: 300,
  },
  {
    code: 'CS-202',
    title: 'Databases',
    kind: 'core',
    recommendedSessionNo: 2,
    creditsX100: 300,
  },
  {
    code: 'CS-301',
    title: 'Software engineering',
    kind: 'core',
    recommendedSessionNo: 3,
    creditsX100: 300,
  },
  {
    code: 'CS-350',
    title: 'Machine learning',
    kind: 'elective',
    recommendedSessionNo: 3,
    creditsX100: 300,
  },
  {
    code: 'CS-499',
    title: 'Final project',
    kind: 'core',
    recommendedSessionNo: null,
    creditsX100: 600,
  },
];

const DATA_COURSES: PublicCatalogEntryDetail['courses'] = [
  {
    code: 'DS-501',
    title: 'Statistical learning',
    kind: 'core',
    recommendedSessionNo: 1,
    creditsX100: 300,
  },
  {
    code: 'DS-502',
    title: 'Data pipelines',
    kind: 'core',
    recommendedSessionNo: 1,
    creditsX100: 300,
  },
  {
    code: 'DS-610',
    title: 'Responsible AI',
    kind: 'elective',
    recommendedSessionNo: 2,
    creditsX100: 300,
  },
  {
    code: 'DS-699',
    title: 'Dissertation',
    kind: 'core',
    recommendedSessionNo: 2,
    creditsX100: 900,
  },
];

const UG_CRITERIA: PublicCatalogEntryDetail['entryCriteria'] = [
  {
    position: 1,
    kind: 'academic',
    description: 'Higher secondary certificate (or equivalent) with at least 60% overall.',
  },
  {
    position: 2,
    kind: 'language',
    description: 'English at upper-intermediate level, shown by your school results or a test.',
  },
  { position: 3, kind: 'age', description: 'You are 18 or older when the programme starts.' },
];

const PG_CRITERIA: PublicCatalogEntryDetail['entryCriteria'] = [
  {
    position: 1,
    kind: 'academic',
    description: 'A bachelor degree in a numerate subject (or equivalent).',
  },
  {
    position: 2,
    kind: 'language',
    description: 'English at advanced level, shown by your degree or a test.',
  },
];

type Base = Omit<PublicCatalogEntryDetail, 'id' | 'tenantId' | 'title' | 'program' | 'intake'>;

function entry(
  id: string,
  code: string,
  name: string,
  level: PublicCatalogEntryDetail['program']['level'],
  intake: {
    intakeId: string;
    sessionName: string;
    startsOn: string;
    endsOn: string;
    deadline: string;
  },
  rest: Base,
): PublicCatalogEntryDetail {
  return {
    id,
    tenantId: TENANT,
    title: name,
    program: {
      programVersionId: `00000000-0000-4000-8000-0000000e${id.slice(-4)}`,
      code,
      name,
      level,
      subject: SUBJECT_OF[code] ? { ...SUBJECT_OF[code] } : null,
    },
    intake: {
      intakeId: intake.intakeId,
      sessionName: intake.sessionName,
      startsOn: intake.startsOn,
      endsOn: intake.endsOn,
      applicationDeadline: intake.deadline,
    },
    ...rest,
  };
}

const common = {
  catalogVersion: 1,
  effectiveFrom: '2026-09-01',
  publishedFrom: '2026-10-01T00:00:00Z',
  publishedTo: null,
  openForApplications: true,
  closedReason: null,
  recognition: RECOGNITION,
} as const;

const ug = (tuition: string, currency = 'PKR') => ({
  durationMonths: 48,
  totalCreditsX100: 13000,
  creditType: 'credit_hours',
  fees: [
    fee('tuition', 'TUITION-YEAR', 'Tuition for one year', tuition, currency),
    fee('application', 'APPLICATION', 'Application fee', '0', currency),
  ],
  entryCriteria: UG_CRITERIA,
  outcomes: [
    { code: 'LO1', description: 'Design and analyse algorithms and data structures.' },
    { code: 'LO2', description: 'Build, test and maintain software in a team.' },
    { code: 'LO3', description: 'Work with data and databases safely and lawfully.' },
  ],
  courses: COMPUTING_COURSES,
  deadlines: deadlines(2027),
});

const pg = (tuition: string, currency = 'PKR') => ({
  durationMonths: 24,
  totalCreditsX100: 3600,
  creditType: 'credit_hours',
  fees: [
    fee('tuition', 'TUITION-YEAR', 'Tuition for one year', tuition, currency),
    fee('application', 'APPLICATION', 'Application fee', '0', currency),
  ],
  entryCriteria: PG_CRITERIA,
  outcomes: [
    { code: 'LO1', description: 'Apply statistical learning to real problems.' },
    { code: 'LO2', description: 'Build and run reliable data pipelines.' },
    { code: 'LO3', description: 'Explain findings clearly to people who decide.' },
  ],
  courses: DATA_COURSES,
  deadlines: deadlines(2027),
});

const spring = (intakeId: string, deadline = '2027-01-31T23:59:00Z') => ({
  intakeId,
  sessionName: 'Spring 2027',
  startsOn: '2027-02-15',
  endsOn: '2027-06-30',
  deadline,
});

const autumn = (intakeId: string) => ({
  intakeId,
  sessionName: 'Autumn 2027',
  startsOn: '2027-09-13',
  endsOn: '2028-01-21',
  deadline: '2027-07-31T23:59:00Z',
});

/** Invented catalog entries, in entry id order (the API's keyset order). */
export const catalogEntries: PublicCatalogEntryDetail[] = [
  entry(
    CATALOG_IDS.bscCs,
    'BSC-CS',
    'BSc (Hons) Computer Science',
    'ug',
    spring(INTAKE_IDS.bscCs),
    { ...common, countryCode: 'PK', deliveryMode: 'online', ...ug('34000000') },
  ),
  entry(
    CATALOG_IDS.mscDs,
    'MSC-DS',
    'MSc Data Science',
    'pg',
    spring(INTAKE_IDS.mscDs, '2027-02-05T23:59:00Z'),
    {
      ...common,
      countryCode: 'PK',
      deliveryMode: 'online',
      ...pg('52000000'),
    },
  ),
  // Shown but not open: the authorization is not current, so the API sends no recognition text
  // and the page offers no Apply (REG-02, Decisions 16).
  entry(
    CATALOG_IDS.certAi,
    'CERT-AAI',
    'Certificate in Applied AI',
    'micro',
    spring(INTAKE_IDS.certAi, '2027-01-10T23:59:00Z'),
    {
      ...common,
      countryCode: 'PK',
      deliveryMode: 'online',
      openForApplications: false,
      closedReason: 'authorization_not_current',
      recognition: null,
      durationMonths: 3,
      totalCreditsX100: 600,
      creditType: 'credit_hours',
      fees: [fee('tuition', 'TUITION-COURSE', 'Tuition for the whole course', '6000000')],
      entryCriteria: [
        {
          position: 1,
          kind: 'experience',
          description: 'Some experience of using a computer for work or study.',
        },
      ],
      outcomes: [
        { code: 'LO1', description: 'Use AI tools responsibly.' },
        { code: 'LO2', description: 'Check what an AI model produces.' },
      ],
      courses: [
        {
          code: 'AI-101',
          title: 'Applied AI',
          kind: 'core',
          recommendedSessionNo: 1,
          creditsX100: 600,
        },
      ],
      deadlines: deadlines(2027),
    },
  ),
  // Shown but not open: its deadline has passed. The sale is still allowed, so the recognition
  // text stays.
  entry(
    CATALOG_IDS.bba,
    'BBA',
    'Bachelor of Business Administration',
    'ug',
    {
      intakeId: '00000000-0000-4000-8000-00000000d004',
      sessionName: 'Spring 2027',
      startsOn: '2027-02-15',
      endsOn: '2027-06-30',
      deadline: '2026-12-01T23:59:00Z',
    },
    {
      ...common,
      countryCode: 'PK',
      deliveryMode: 'hybrid',
      openForApplications: false,
      closedReason: 'deadline_passed',
      ...ug('29000000'),
      outcomes: [
        { code: 'LO1', description: 'Read and use financial statements.' },
        { code: 'LO2', description: 'Plan and lead a small team.' },
      ],
      courses: [
        {
          code: 'BA-101',
          title: 'Principles of management',
          kind: 'core',
          recommendedSessionNo: 1,
          creditsX100: 300,
        },
        {
          code: 'BA-102',
          title: 'Accounting basics',
          kind: 'core',
          recommendedSessionNo: 1,
          creditsX100: 300,
        },
        {
          code: 'BA-201',
          title: 'Marketing',
          kind: 'core',
          recommendedSessionNo: 2,
          creditsX100: 300,
        },
      ],
    },
  ),
  entry(
    CATALOG_IDS.bscCsUae,
    'BSC-CS',
    'BSc (Hons) Computer Science',
    'ug',
    autumn('00000000-0000-4000-8000-00000000d005'),
    { ...common, countryCode: 'AE', deliveryMode: 'support_centre', ...ug('3150000', 'AED') },
  ),
  entry(
    '00000000-0000-4000-8000-00000000c006',
    'BSC-SE',
    'BSc (Hons) Software Engineering',
    'ug',
    autumn('00000000-0000-4000-8000-00000000d006'),
    { ...common, countryCode: 'PK', deliveryMode: 'online', ...ug('34000000') },
  ),
  entry(
    '00000000-0000-4000-8000-00000000c007',
    'BSC-DSAI',
    'BSc (Hons) Data Science and Artificial Intelligence',
    'ug',
    autumn('00000000-0000-4000-8000-00000000d007'),
    { ...common, countryCode: 'PK', deliveryMode: 'online', ...ug('36000000') },
  ),
  entry(
    '00000000-0000-4000-8000-00000000c008',
    'MBA',
    'Master of Business Administration',
    'pg',
    autumn('00000000-0000-4000-8000-00000000d008'),
    { ...common, countryCode: 'AE', deliveryMode: 'online', ...pg('4200000', 'AED') },
  ),
  entry(
    '00000000-0000-4000-8000-00000000c009',
    'FY-COMP',
    'Foundation Year in Computing',
    'ce',
    spring('00000000-0000-4000-8000-00000000d009'),
    {
      ...common,
      countryCode: 'PK',
      deliveryMode: 'online',
      ...ug('12000000'),
      durationMonths: 12,
      totalCreditsX100: 3000,
    },
  ),
  entry(
    '00000000-0000-4000-8000-00000000c010',
    'BSC-CYB',
    'BSc (Hons) Cyber Security',
    'ug',
    autumn('00000000-0000-4000-8000-00000000d010'),
    { ...common, countryCode: 'AE', deliveryMode: 'hybrid', ...ug('3300000', 'AED') },
  ),
  entry(
    CATALOG_IDS.lapsed,
    'SC-PYDA',
    'Python for Data Analysis',
    'micro',
    spring('00000000-0000-4000-8000-00000000d011'),
    {
      ...common,
      countryCode: 'PK',
      deliveryMode: 'online',
      durationMonths: 2,
      totalCreditsX100: 300,
      creditType: 'credit_hours',
      fees: [fee('tuition', 'TUITION-COURSE', 'Tuition for the whole course', '2500000')],
      entryCriteria: [{ position: 1, kind: 'other', description: 'No formal entry requirement.' }],
      outcomes: [{ code: 'LO1', description: 'Clean, explore and chart a data set in Python.' }],
      courses: [
        {
          code: 'PY-101',
          title: 'Python for data',
          kind: 'core',
          recommendedSessionNo: 1,
          creditsX100: 300,
        },
      ],
      deadlines: deadlines(2027),
    },
  ),
  // Shown but not open: its programme version is retired.
  entry(
    '00000000-0000-4000-8000-00000000c012',
    'PGCERT-ED',
    'Postgraduate Certificate in Digital Teaching',
    'pg',
    spring('00000000-0000-4000-8000-00000000d012'),
    {
      ...common,
      countryCode: 'GB',
      deliveryMode: 'online',
      openForApplications: false,
      closedReason: 'program_version_retired',
      recognition: null,
      ...pg('450000', 'GBP'),
      durationMonths: 12,
    },
  ),
];
