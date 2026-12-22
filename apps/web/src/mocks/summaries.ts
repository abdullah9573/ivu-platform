/** Preview data for dashboards and public lookups. Shaped like docs/screen-data.md. */

/** Numbers of the staff home. */
export interface StaffSummary {
  openAppeals: number;
  appealsDueTomorrow: number;
  openTickets: number;
  averageReplyHours: number;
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
  // TODO(M1-43): switch to the contract when task 34 lands (network overview, 07-franchise-and-hq
  // page 02). The fields below are optional so an older answer still renders.
  /** Countries with an active centre. */
  countries?: number;
  /** Active learners across the network, and the change this month in basis points. */
  learners?: number;
  learnersChangeBp?: number;
  /** Every centre the caller may see, newest problems first. */
  centres?: HqCentre[];
  /** Later-phase figures (AI quality and royalties): shown in mock mode only (Decisions 23). */
  aiMatchBp?: number;
  aiTargetBp?: number;
  royaltiesCollected?: { amountMinor: string; currency: string };
  centresLate?: number;
  agents?: HqAgent[];
  agentAlert?: { title: string; detail: string };
}
/** One centre on the network overview. */
export interface HqCentre {
  id: string;
  name: string;
  country: string;
  mode: string;
  learners: number;
  compliance: string;
  status: 'Active' | 'New sales paused' | 'Onboarding' | 'Suspended';
}
/** One AI agent on the network overview (later-phase). */
export interface HqAgent {
  id: string;
  name: string;
  version: string;
  matchBp: number | null;
  health: 'healthy' | 'watch';
  note: string;
}
/** A learning centre in the public directory. */
export interface Centre {
  id: string;
  name: string;
  city: string;
  country: string;
  note: string;
}

/** Invented staff counts. */
export const staffSummary: StaffSummary = {
  openAppeals: 4,
  appealsDueTomorrow: 1,
  openTickets: 9,
  averageReplyHours: 2,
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
  countries: 3,
  learners: 1846,
  learnersChangeBp: 410,
  centres: [
    {
      id: 'c-dubai',
      name: 'IVU Dubai Centre',
      country: 'UAE',
      mode: 'hybrid',
      learners: 312,
      compliance: 'Audit evidence due 20 Dec',
      status: 'Active',
    },
    {
      id: 'c-lahore',
      name: 'IVU Lahore Centre',
      country: 'Pakistan',
      mode: 'physical centre',
      learners: 1046,
      compliance: 'All clear',
      status: 'Active',
    },
    {
      id: 'c-sharjah',
      name: 'IVU Sharjah Annex',
      country: 'UAE',
      mode: 'exam centre',
      learners: 188,
      compliance: 'Corrective action overdue',
      status: 'New sales paused',
    },
    {
      id: 'c-riyadh',
      name: 'IVU Riyadh Centre',
      country: 'Saudi Arabia',
      mode: 'hybrid',
      learners: 0,
      compliance: 'Country legal review open',
      status: 'Onboarding',
    },
  ],
  aiMatchBp: 9380,
  aiTargetBp: 9000,
  royaltiesCollected: { amountMinor: '120000000', currency: 'USD' },
  centresLate: 2,
  agents: [
    {
      id: 'ag-1',
      name: 'Prof. Aria · Data Structures',
      version: 'v3.2',
      matchBp: 9400,
      health: 'healthy',
      note: 'healthy',
    },
    {
      id: 'ag-2',
      name: 'Prof. Nova · Databases',
      version: 'v2.7',
      matchBp: null,
      health: 'watch',
      note: 'many hand-offs · watch',
    },
    {
      id: 'ag-3',
      name: 'Essay marker · Humanities',
      version: 'v1.9',
      matchBp: 9100,
      health: 'healthy',
      note: 'healthy',
    },
  ],
  agentAlert: {
    title: 'Prof. Nova (Databases) sends 3 times more questions to humans since yesterday',
    detail: 'Started after a course source update on 10 Dec · grading is not affected',
  },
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
