/**
 * The preview backend of the screens laid out by the owner's screen designs (task 43): royalty
 * settlements, the country launch, the finance office, result release and the student record.
 * The later-phase answers reuse the static sample content (`features/later-phase/samples.ts`), so
 * mock mode and a real deployment show the same invented records. Mock mode only.
 */
import type * as st from '@/features/staff/model';
import {
  SAMPLE_FINANCE,
  SAMPLE_LAUNCH,
  SAMPLE_REFUND_DETAILS,
  SAMPLE_RESULT_SETS,
  SAMPLE_ROYALTIES,
} from '@/features/later-phase/samples';
import type { Api, Viewer } from '@/lib/api';
import { ApiError, FRIENDLY } from '@/lib/errors';

const delay = <T>(v: T, ms = 100) =>
  new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), ms));
const notFound = () => new ApiError(404, 'We could not find this.');
const forbidden = () => new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
const allow = (viewer: Viewer, ...codes: string[]) => {
  if (!codes.some((c) => viewer.permissions.includes(c))) throw forbidden();
};

/** Invented student records, one per row of the preview records list (portal-data `records`). */
const RECORDS: Record<string, st.StudentRecord> = {
  st1: {
    id: 'st1',
    name: 'Example Student A',
    number: 'STU-00-0001',
    programme: 'BSc Computer Science',
    cohort: 'Cohort 2024',
    curriculum: 'Curriculum 2024.1',
    centre: 'IVU Dubai Centre',
    standing: 'Good standing',
    adjustments: true,
    gpaX100: 342,
    creditsEarned: 64,
    creditsTotal: 132,
    fees: 'Up to date',
    expectedGraduation: 'June 2028',
    semester: 'Semester 3',
    courses: [
      { code: 'CS-210', title: 'Data Structures', credits: 3, status: 'Enrolled' },
      { code: 'MA-201', title: 'Statistics I', credits: 3, status: 'Enrolled' },
      { code: 'CS-230', title: 'Databases', credits: 3, status: 'Enrolled' },
      { code: 'HU-105', title: 'Professional Practice', credits: 2, status: 'Enrolled' },
    ],
  },
};

let sets: st.ResultSet[] = structuredClone([...SAMPLE_RESULT_SETS]);
/** Tests call this so one test's changes do not leak into the next. */
export const resetScreensMockStore = () => {
  sets = structuredClone([...SAMPLE_RESULT_SETS]);
};

/** The calls of the screens laid out by the screen designs. */
export const screensMockApi: Pick<
  Api,
  | 'royaltyOverview'
  | 'countryLaunch'
  | 'financeOverview'
  | 'refundDetail'
  | 'resultSets'
  | 'releaseResultSet'
  | 'studentRecord'
> = {
  royaltyOverview: async (viewer) => {
    allow(viewer, 'finance.settlement.read', 'finance.settlement.approve');
    return delay(SAMPLE_ROYALTIES);
  },
  countryLaunch: async (viewer) => {
    allow(viewer, 'compliance.authorization.read');
    return delay(SAMPLE_LAUNCH);
  },
  financeOverview: async (viewer) => {
    allow(viewer, 'finance.refund.request', 'finance.refund.approve');
    return delay(SAMPLE_FINANCE);
  },
  refundDetail: async (viewer, refundId) => {
    allow(viewer, 'finance.refund.request', 'finance.refund.approve');
    const detail = SAMPLE_REFUND_DETAILS[refundId] ?? {
      reason: 'Withdrew within 14 days',
      policy: 'Refund policy v4, clause 2.1',
      paidTo: 'Original card',
      firstApproval: 'Requested by the finance office',
    };
    return delay(detail);
  },
  resultSets: async (viewer) => {
    allow(viewer, 'assessment.grade.release');
    return delay(sets);
  },
  // LMS-EXAM-06, HEF-09: only a moderated set, never by the person who moderated it.
  releaseResultSet: async (viewer, id) => {
    allow(viewer, 'assessment.grade.release');
    const set = sets.find((s) => s.id === id);
    if (!set) throw notFound();
    if (set.moderatedById === viewer.personId || set.deciderIds.includes(viewer.personId))
      throw new ApiError(
        403,
        'You moderated or decided marks in these results, so another authorised person releases them.',
      );
    if (set.moderation !== 'Passed' || set.release !== 'ready')
      throw new ApiError(409, FRIENDLY[409] ?? 'This changed. Try again.');
    Object.assign(set, { release: 'released', releasedOn: new Date().toISOString().slice(0, 10) });
    return delay(set);
  },
  studentRecord: async (viewer, id) => {
    allow(viewer, 'sis.record.manage');
    const record = RECORDS[id];
    if (!record) throw notFound();
    return delay(record);
  },
};
