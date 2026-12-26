/**
 * The preview backend of a person's own requests: help tickets, a safeguarding report, a letter's
 * download link and the student's own course changes, with clearly fake data. Like the real API it
 * keeps each person's records apart (another person's answers 404), checks the codes of the
 * course changes, and decides every status and date rule itself. Never part of a production build.
 */
import type {
  CourseEnrollment,
  MyTicketDetail,
  SafeguardingReportReceipt,
  SelfPrivacyRequest,
  StudentRegistration,
} from '@ivu/contracts';
import type { Api, Viewer } from '@/lib/api';
import { ApiError, FRIENDLY } from '@/lib/errors';

const delay = <T>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const notFound = () => new ApiError(404, 'We could not find this.');
const at = '2026-12-01T09:00:00.000Z';
const id = (n: number) => `00000000-0000-4000-8000-0000000008${String(n).padStart(2, '0')}`;
const TENANT = '00000000-0000-4000-8000-0000000000a3';
const HQ = '00000000-0000-4000-8000-0000000000a0';
const PROGRAM = '00000000-0000-4000-8000-000000000880';

const seedCourse = (): CourseEnrollment => ({
  id: id(70),
  programEnrollmentId: PROGRAM,
  courseOfferingId: id(71),
  courseId: id(72),
  courseCode: 'EX101',
  courseTitle: 'Example Course One',
  courseVersionId: id(73),
  sessionId: id(74),
  sessionName: 'Example Autumn',
  sectionId: null,
  attemptNo: 1,
  repeatCode: 'first',
  gradingBasis: 'graded',
  status: 'enrolled',
  enrolledAt: at,
  endedAt: null,
  deferredToId: null,
  requisitesOverrideId: null,
  lateAddOverrideId: null,
});

interface PersonStore {
  tickets: MyTicketDetail[];
  courses: CourseEnrollment[];
  privacy: SelfPrivacyRequest[];
}

/** The drop deadline of the seeded session; withdrawal runs after it until the withdraw one. */
const DROP_UNTIL = Date.parse('2027-02-15T00:00:00Z');
const WITHDRAW_UNTIL = Date.parse('2027-04-15T00:00:00Z');
const CHANGE_OWN = 'sis.enrolment.change_own';

let stores = new Map<string, PersonStore>();
let next = 1;
let clock: () => number = () => Date.parse('2027-02-01T09:00:00Z');

/** Tests call this so one test's changes do not leak into the next. */
export const resetSelfServicesStore = () => {
  stores = new Map();
  next = 1;
  clock = () => Date.parse('2027-02-01T09:00:00Z');
};

/** Tests set the clock, so the drop and withdraw rules never depend on the real date. */
export const setSelfServicesClock = (now: () => number) => {
  clock = now;
};

const storeOf = (viewer: Viewer): PersonStore => {
  let s = stores.get(viewer.personId);
  if (!s) {
    s = { tickets: [], courses: [seedCourse()], privacy: [] };
    stores.set(viewer.personId, s);
  }
  return s;
};

const findTicket = (viewer: Viewer, ticketId: string) => {
  const t = storeOf(viewer).tickets.find((x) => x.id === ticketId);
  if (!t) throw notFound();
  return t;
};

const registrationOf = (viewer: Viewer): StudentRegistration => ({
  studentId: id(90),
  studentNumber: 'S000000890',
  courseEnrollments: structuredClone(storeOf(viewer).courses),
  waitlistEntries: [],
  overrides: [],
  externalCredits: [],
  holds: [],
});

const unprocessable = (code: string, message: string) => new ApiError(422, message, code);

/** The self-service calls of the preview server. */
export const selfServicesMockApi: Pick<
  Api,
  | 'myTickets'
  | 'myTicket'
  | 'openTicket'
  | 'addTicketMessage'
  | 'withdrawTicket'
  | 'reportConcern'
  | 'letterLink'
  | 'myRegistration'
  | 'changeMyCourse'
  | 'myPrivacyRequests'
  | 'askPrivacy'
  | 'exportLink'
> = {
  myPrivacyRequests: async (viewer) =>
    delay({ items: structuredClone(storeOf(viewer).privacy), nextCursor: null }),
  askPrivacy: async (viewer, body) => {
    const own = storeOf(viewer).privacy;
    const r: SelfPrivacyRequest = {
      id: id(next++),
      kind: body.kind,
      rectifyFields: body.rectifyFields ?? null,
      receivedAt: new Date(clock()).toISOString(),
      dueAt: new Date(clock() + 30 * 86_400_000).toISOString(),
      status: 'received',
      outcome: null,
      refusalBasis: null,
      completedAt: null,
      exportAvailable: false,
    };
    own.unshift(r);
    return delay(structuredClone(r));
  },
  // The preview releases no export.
  exportLink: async () => {
    throw notFound();
  },
  myTickets: async (viewer) =>
    delay({ items: structuredClone(storeOf(viewer).tickets), nextCursor: null }),
  myTicket: async (viewer, ticketId) => delay(structuredClone(findTicket(viewer, ticketId))),
  openTicket: async (viewer, body) => {
    const t: MyTicketDetail = {
      id: id(next++),
      // A complaint about the person's own centre goes to HQ (REG-06).
      tenantId: body.aboutMyFranchise ? HQ : TENANT,
      kind: body.kind,
      topic: body.topic,
      priority: body.priority,
      status: 'open',
      sensitive: body.kind === 'accessibility' || body.kind === 'counselling_referral',
      outcome: null,
      createdAt: new Date(clock()).toISOString(),
      closedAt: null,
      rowVersion: 1,
      firstResponseDueAt: at,
      resolutionDueAt: at,
      firstRespondedAt: null,
      appealOfTicketId: null,
      messages: [{ id: id(next++), from: 'requester', text: body.description, createdAt: at }],
    };
    storeOf(viewer).tickets.unshift(t);
    return delay(structuredClone(t));
  },
  addTicketMessage: async (viewer, ticketId, text) => {
    const t = findTicket(viewer, ticketId);
    if (t.status === 'closed') throw new ApiError(409, 'This request is closed.');
    const m = { id: id(next++), from: 'requester' as const, text, createdAt: at };
    t.messages.push(m);
    return delay({ id: m.id, ticketId });
  },
  withdrawTicket: async (viewer, ticketId, rowVersion) => {
    const t = findTicket(viewer, ticketId);
    if (t.rowVersion !== rowVersion) throw new ApiError(409, 'This changed. Try again.');
    Object.assign(t, { status: 'closed', outcome: 'withdrawn', rowVersion: t.rowVersion + 1 });
    return delay(structuredClone(t));
  },
  reportConcern: async (_viewer, body) => {
    const r: SafeguardingReportReceipt = {
      id: id(next++),
      tenantId: TENANT,
      priority: body.priority,
      status: 'open',
      createdAt: new Date(clock()).toISOString(),
    };
    return delay(r);
  },
  letterLink: async () => {
    throw notFound();
  },
  myRegistration: async (viewer) => delay(registrationOf(viewer)),
  changeMyCourse: async (viewer, courseId, step) => {
    if (!viewer.permissions.includes(CHANGE_OWN))
      throw new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
    const c = storeOf(viewer).courses.find((x) => x.id === courseId);
    if (!c) throw notFound();
    if (c.status !== 'enrolled') throw new ApiError(409, 'This course has already changed.');
    const now = clock();
    if (step === 'drop' && now > DROP_UNTIL)
      throw unprocessable(
        'sis.drop_deadline_passed',
        'The drop deadline has passed. Withdraw instead.',
      );
    if (step === 'withdrawal' && now <= DROP_UNTIL)
      throw unprocessable('sis.withdrawal_not_open', 'You can still drop this course.');
    if (step === 'withdrawal' && now > WITHDRAW_UNTIL)
      throw unprocessable('sis.withdrawal_deadline_passed', 'The withdrawal deadline has passed.');
    Object.assign(c, { status: step === 'drop' ? 'dropped' : 'withdrawn', endedAt: at });
    return delay(registrationOf(viewer));
  },
};
