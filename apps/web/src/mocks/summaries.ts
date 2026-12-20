/** Preview data for dashboards and public lookups. Shaped like docs/screen-data.md. */

/** Numbers of the staff home. */
export interface StaffSummary {
  openAppeals: number;
  appealsDueTomorrow: number;
  openTickets: number;
  averageReplyHours: number;
}
/** Numbers of the franchise dashboard. */
export interface FranchiseSummary {
  activeLearners: number;
  learnersChange: number;
  newLeads: number;
  royaltyDueMinor: string;
  currency: string;
  royaltyDueAt: string;
  contractStatus: string;
  contractRenewsAt: string;
}
/** Numbers of the headquarters overview. */
export interface HqSummary {
  applicationsReady: number;
  activeFranchises: number;
  onboarding: number;
  countriesApproved: number;
  countriesInReview: number;
  openFindings: number;
  overdueFindings: number;
}
/** A learning centre in the public directory. */
export interface Centre {
  id: string;
  name: string;
  city: string;
  country: string;
  note: string;
}
/** One stage of an application. */
export interface ApplicationStage {
  title: string;
  state: 'done' | 'now' | 'next';
}
/** Where an application is. */
export interface ApplicationStatus {
  reference: string;
  headline: string;
  stages: ApplicationStage[];
}
/** An admission offer. */
export interface Offer {
  reference: string;
  programmeTitle: string;
  intake: string;
  replyBy: string;
}

/** Invented staff counts. */
export const staffSummary: StaffSummary = {
  openAppeals: 4,
  appealsDueTomorrow: 1,
  openTickets: 9,
  averageReplyHours: 2,
};

/** Invented franchise numbers. */
export const franchiseSummary: FranchiseSummary = {
  activeLearners: 184,
  learnersChange: 12,
  newLeads: 3,
  royaltyDueMinor: '4120000',
  currency: 'AED',
  royaltyDueAt: '2027-01-05T00:00:00Z',
  contractStatus: 'Active',
  contractRenewsAt: '2027-08-31T00:00:00Z',
};

/** Invented headquarters numbers. */
export const hqSummary: HqSummary = {
  applicationsReady: 2,
  activeFranchises: 18,
  onboarding: 2,
  countriesApproved: 3,
  countriesInReview: 1,
  openFindings: 5,
  overdueFindings: 1,
};

/** Invented learning centres. */
export const centres: Centre[] = [
  {
    id: 'ct1',
    name: 'IVU Dubai Centre',
    city: 'Dubai',
    country: 'United Arab Emirates',
    note: 'Approved for classes and exams',
  },
  {
    id: 'ct3',
    name: 'IVU Lahore Centre',
    city: 'Lahore',
    country: 'Pakistan',
    note: 'Approved for classes and exams',
  },
];

/** Invented application status. */
export const applicationStatus = (reference: string): ApplicationStatus => ({
  reference,
  headline: 'We are reviewing your application.',
  stages: [
    { title: 'Received', state: 'done' },
    { title: 'Documents checked', state: 'done' },
    { title: 'Under review', state: 'now' },
    { title: 'Decision', state: 'next' },
  ],
});

/** Invented offer. */
export const offer = (reference: string): Offer => ({
  reference,
  programmeTitle: 'BSc Computer Science',
  intake: 'Fall 2026',
  replyBy: '2026-12-31T17:00:00Z',
});
