// The demo people: clearly fake names and example.com addresses, one shared
// local password. Local demo only; docs/runbooks/local-demo.md lists them.

/** The password of every demo account: local stack only, never anywhere else. */
export const DEMO_PASSWORD = 'Demo-Local-Only-2027';

/**
 * @typedef {object} DemoPerson
 * @property {string} key Short name used in the seed.
 * @property {string} email Username and email.
 * @property {string} givenName Given name.
 * @property {string} familyName Family name.
 * @property {'none' | 'otp' | 'key'} factor Second factor: none, one-time code, security key.
 */

/**
 * @param {string} key
 * @param {string} email
 * @param {string} familyName
 * @param {'none' | 'otp' | 'key'} factor
 * @returns {DemoPerson}
 */
const person = (key, email, familyName, factor) => ({
  key,
  email,
  givenName: 'Example',
  familyName,
  factor,
});

/**
 * The two people who carry out the HQ bootstrap runbook
 * (docs/runbooks/hq-bootstrap-grants.md); they hold no role themselves.
 */
export const OPERATORS = [
  person('operatorA', 'operator.a@example.com', 'Operator A', 'none'),
  person('operatorB', 'operator.b@example.com', 'Operator B', 'none'),
];

/**
 * First holders of HQ privileged roles, set up by the runbook. They sign in
 * with a security key (phishing-resistant level for HQ privileged roles).
 * `second` names the second approver a two-person role needs.
 * @type {(DemoPerson & { roles: string[], second?: string })[]}
 */
export const HQ_BOOTSTRAP = [
  {
    ...person('privacy', 'privacy@example.com', 'Privacy Officer', 'key'),
    roles: ['privacy_officer'],
  },
  { ...person('hqAdmin', 'hq.admin@example.com', 'HQ Admin', 'key'), roles: ['hq_staff_admin'] },
  {
    ...person('hqAdmin2', 'hq.admin2@example.com', 'HQ Admin Two', 'key'),
    roles: ['hq_staff_admin'],
  },
  { ...person('registrar', 'registrar@example.com', 'Registrar', 'key'), roles: ['registrar'] },
  {
    ...person('directorA', 'director.a@example.com', 'Director A', 'key'),
    roles: ['franchise_director'],
    second: 'privacy',
  },
  {
    ...person('directorB', 'director.b@example.com', 'Director B', 'key'),
    roles: ['franchise_director'],
    second: 'privacy',
  },
  {
    ...person('hqFinanceApprover', 'hq.finance.approver@example.com', 'HQ Finance Approver', 'key'),
    roles: ['hq_finance_approver'],
  },
];

/**
 * Staff created through the API (POST /v1/tenants/{t}/staff) by an HQ staff
 * admin, then granted their role. `tenant` is a key of the demo tenants.
 * @type {(DemoPerson & { tenant: string, role: string })[]}
 */
export const PROVISIONED_STAFF = [
  {
    ...person('admissions', 'admissions@example.com', 'Admissions Officer', 'otp'),
    tenant: 'hq',
    role: 'admissions_officer',
  },
  {
    ...person('hqFinance', 'hq.finance@example.com', 'HQ Finance Officer', 'otp'),
    tenant: 'hq',
    role: 'hq_finance_officer',
  },
  {
    ...person('franchiseAdmin', 'franchise.admin@example.com', 'Franchise Admin', 'otp'),
    tenant: 'north',
    role: 'franchise_admin',
  },
  {
    ...person('counsellor', 'counsellor@example.com', 'Counsellor', 'otp'),
    tenant: 'north',
    role: 'counsellor',
  },
  {
    ...person('finance', 'finance@example.com', 'Finance Officer', 'otp'),
    tenant: 'north',
    role: 'finance_officer',
  },
  {
    ...person('centreManager', 'centre.manager@example.com', 'Centre Manager', 'otp'),
    tenant: 'centre',
    role: 'centre_manager',
  },
  {
    ...person('southAdmin', 'south.admin@example.com', 'South Franchise Admin', 'otp'),
    tenant: 'south',
    role: 'franchise_admin',
  },
];

/**
 * Applicants who register themselves (applicant client). `stage` is how far
 * the seed takes their application.
 * @type {(DemoPerson & { stage: 'registered' | 'draft' | 'submitted' | 'offer' | 'student' })[]}
 */
export const APPLICANTS = [
  {
    ...person('newApplicant', 'applicant.new@example.com', 'New Applicant', 'none'),
    stage: 'registered',
  },
  {
    ...person('draftApplicant', 'applicant.draft@example.com', 'Draft Applicant', 'none'),
    stage: 'draft',
  },
  {
    ...person(
      'submittedApplicant',
      'applicant.submitted@example.com',
      'Submitted Applicant',
      'none',
    ),
    stage: 'submitted',
  },
  {
    ...person('offerApplicant', 'applicant.offer@example.com', 'Offer Applicant', 'none'),
    stage: 'offer',
  },
  { ...person('student', 'student@example.com', 'Student', 'none'), stage: 'student' },
];

/** Every demo person, by key. */
export const PEOPLE = Object.fromEntries(
  [...OPERATORS, ...HQ_BOOTSTRAP, ...PROVISIONED_STAFF, ...APPLICANTS].map((p) => [p.key, p]),
);
