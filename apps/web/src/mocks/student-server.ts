/**
 * The preview backend for student self-service (Milestone 1 task 44). Like the rest of the mock
 * server it applies the rules the real API must apply, so the screens never decide them: the
 * student comes only from the viewer (the token in the real API), another person's record answers
 * 404, deadlines, prerequisites, seats and holds decide course changes, and an invoice's paid state
 * comes from allocations made when the payment posts. Never part of a production build.
 */
import type { Api, Viewer } from '@/lib/api';
import type {
  CheckoutSession,
  CourseEnrolment,
  CourseOffering,
  EnrolmentView,
  InvoiceState,
  PaymentPlan,
  StudentInvoice,
  StudentRecord,
} from '@/lib/contracts/student';
import { ApiError, FRIENDLY } from '@/lib/errors';
import {
  freshStudents,
  offerings,
  sessions,
  type StoredEnrolment,
  type StoredInvoice,
  type StudentState,
} from './student-data';

const delay = <T>(v: T, ms = 120) =>
  new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), ms));

let students = freshStudents();
let offeringSeats = new Map(offerings.map((o) => [o.id, o.taken]));
let receiptCounter = 0;
let clock: () => number = () => Date.now();

/** Tests call this so one test's changes do not leak into the next. */
export const resetStudentStore = () => {
  students = freshStudents();
  offeringSeats = new Map(offerings.map((o) => [o.id, o.taken]));
  receiptCounter = 0;
};

/** Tests set the preview server's clock, so deadlines never depend on the real date. */
export const setStudentClock = (now: () => number) => {
  clock = now;
};

/** Needed to add, drop or withdraw; reading one's own record alone is not enough. */
const CHANGE_OWN = 'sis.enrolment.change_own';
/** The student's own-data permission; it also covers changing their own profile. */
const OWN_RECORD = 'sis.record.read_own';
const mayChange = (viewer: Viewer) => viewer.permissions.includes(CHANGE_OWN);
const forbidden = () => new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');

/**
 * The earlier answer to the same key, or undefined for a new key. The same key with a different
 * request is refused, as the real API does with its stored request hash.
 */
const replayOf = <T>(s: StudentState, key: string, request: unknown): T | undefined => {
  const hit = s.replays.get(key);
  if (!hit) return undefined;
  if (hit.request !== JSON.stringify(request))
    throw new ApiError(422, 'This request does not match an earlier one. Refresh and try again.');
  return structuredClone(hit.answer) as T;
};
const remember = (s: StudentState, key: string, request: unknown, answer: unknown) => {
  s.replays.set(key, { request: JSON.stringify(request), answer: structuredClone(answer) });
};

const notFound = () => new ApiError(404, 'We could not find this.');
const refuse = (message: string) => new ApiError(422, message);

/** The caller's own record. Anyone who is not a student gets 404, never someone else's data. */
const own = (viewer: Viewer): StudentState => {
  const s = students[viewer.personId];
  if (!s) throw notFound();
  return s;
};

const sessionOf = (id: string) => {
  const s = sessions.find((x) => x.id === id);
  if (!s) throw notFound();
  return s;
};
const before = (iso: string) => clock() <= Date.parse(iso);

/** Total of an invoice's lines with their tax, in exact integers. */
const totalOf = (inv: StoredInvoice): bigint =>
  inv.lines.reduce((sum, l) => sum + BigInt(l.amountMinor) + BigInt(l.taxMinor ?? '0'), 0n);

const stateOf = (inv: StoredInvoice): InvoiceState => {
  const balance = totalOf(inv) - BigInt(inv.allocatedMinor);
  if (balance <= 0n) return 'paid';
  // Due at the end of the due day, in UTC.
  if (clock() > Date.parse(`${inv.dueOn}T23:59:59Z`)) return 'overdue';
  return BigInt(inv.allocatedMinor) > 0n ? 'part-paid' : 'unpaid';
};

const showInvoice = (_s: StudentState, inv: StoredInvoice): StudentInvoice => {
  const total = totalOf(inv);
  const balance = total - BigInt(inv.allocatedMinor);
  return {
    id: inv.id,
    invoiceNumber: inv.invoiceNumber,
    description: inv.description,
    currency: inv.currency,
    issuedOn: inv.issuedOn,
    dueOn: inv.dueOn,
    lines: inv.lines,
    totalMinor: total.toString(),
    paidMinor: inv.allocatedMinor,
    balanceMinor: balance.toString(),
    state: stateOf(inv),
    // An issued invoice can always be paid: the award text recorded at issue is shown before
    // payment, and the authorization gate applies to new enrolments and new invoices only (owner
    // decision 2026-12-21; FINF-07, REG-06, Decisions 16).
    payable: balance > 0n,
    notPayableReason: null,
  };
};

const invoiceOf = (s: StudentState, id: string) => {
  const inv = s.invoices.find((i) => i.id === id);
  if (!inv) throw notFound();
  return inv;
};

const blocksRegistration = (s: StudentState) => s.holds.some((h) => h.blocks.registration);
const active = (s: StudentState, offeringId: string) =>
  s.enrolments.find((e) => e.offeringId === offeringId && e.status === 'enrolled');

const enrolmentActions = (
  e: StoredEnrolment,
  canChange = true,
): CourseEnrolment['allowedActions'] => {
  if (e.status !== 'enrolled' || !canChange) return [];
  const ses = sessionOf(e.sessionId);
  if (before(ses.dropUntil)) return ['drop'];
  if (before(ses.withdrawUntil)) return ['withdraw'];
  return [];
};

const showEnrolment = (e: StoredEnrolment, canChange = true): CourseEnrolment => {
  const o = offerings.find((x) => x.id === e.offeringId);
  if (!o) throw notFound();
  return {
    id: e.id,
    sessionId: e.sessionId,
    courseCode: o.courseCode,
    courseTitle: o.courseTitle,
    credits: o.credits,
    section: e.section,
    status: e.status,
    allowedActions: enrolmentActions(e, canChange),
    offeringId: o.id,
    kind: o.kind,
    schedule: o.schedule,
    delivery: o.delivery,
    liveClassesPerWeek: o.liveClassesPerWeek,
  };
};

/** Why the student cannot add the offering now, or null when they can (CMS-SIS-03). */
const whyNot = (s: StudentState, offeringId: string): string | null => {
  const o = offerings.find((x) => x.id === offeringId);
  if (!o) return 'This course is not open.';
  if (blocksRegistration(s))
    return 'A hold on your account stops new course choices. See your holds to clear it.';
  if (!before(sessionOf(o.sessionId).addUntil))
    return 'The add deadline for this course has passed.';
  const missing = o.prerequisites.filter((p) => !s.passed.includes(p));
  if (missing.length > 0)
    return `You need to pass ${missing.join(' and ')} first. Ask your programme adviser if you think an exception applies.`;
  if ((offeringSeats.get(o.id) ?? 0) >= o.capacity) return 'This course is full.';
  return null;
};

const showOffering = (s: StudentState, id: string, canChange: boolean): CourseOffering => {
  const o = offerings.find((x) => x.id === id);
  if (!o) throw notFound();
  const reason = whyNot(s, id);
  return {
    id: o.id,
    sessionId: o.sessionId,
    courseCode: o.courseCode,
    courseTitle: o.courseTitle,
    credits: o.credits,
    schedule: o.schedule,
    seatsLeft: Math.max(0, o.capacity - (offeringSeats.get(o.id) ?? 0)),
    prerequisites: o.prerequisites,
    allowedActions: reason || !canChange ? [] : ['add'],
    notOpenReason: reason,
    kind: o.kind,
    delivery: o.delivery,
    liveClassesPerWeek: o.liveClassesPerWeek,
    adviserNote: o.adviserNote,
  };
};

const showCheckout = (s: StudentState, sessionId: string): CheckoutSession => {
  const c = s.checkouts.find((x) => x.sessionId === sessionId);
  if (!c) throw notFound();
  const inv = invoiceOf(s, c.invoiceId);
  return {
    sessionId: c.sessionId,
    status: c.status,
    invoiceId: inv.id,
    invoiceNumber: inv.invoiceNumber,
    amountMinor: c.amountMinor,
    currency: inv.currency,
    receiptNumber: c.receiptNumber,
    postedAt: c.postedAt,
    balanceMinor:
      c.status === 'posted' ? (totalOf(inv) - BigInt(inv.allocatedMinor)).toString() : null,
  };
};

type StudentApi = Pick<
  Api,
  | 'myRecord'
  | 'saveEmergencyContact'
  | 'myPrograms'
  | 'myEnrolment'
  | 'addCourse'
  | 'changeCourse'
  | 'myHolds'
  | 'invoices'
  | 'invoice'
  | 'checkoutDisclosure'
  | 'startCheckout'
  | 'checkoutSession'
  | 'myPaymentPlan'
  | 'myPayments'
>;

/** The plan with each instalment's state worked out from its invoice (CMS-FIN-01). */
const showPlan = (s: StudentState): PaymentPlan | null => {
  const plan = s.plan;
  if (!plan) return null;
  return {
    title: plan.title,
    currency: plan.currency,
    totalLabel: plan.totalLabel,
    awards: plan.awards,
    totalMinor: plan.instalments.reduce((sum, i) => sum + BigInt(i.amountMinor), 0n).toString(),
    instalments: plan.instalments.map((i) => {
      const inv = i.invoiceId ? s.invoices.find((x) => x.id === i.invoiceId) : undefined;
      const st = inv ? stateOf(inv) : null;
      return {
        dueOn: i.dueOn,
        amountMinor: i.amountMinor,
        state: !st ? 'later' : st === 'paid' ? 'paid' : st === 'overdue' ? 'overdue' : 'due',
      };
    }),
  };
};

/** Student self-service calls of the preview server. */
export const studentMockApi: StudentApi = {
  myPaymentPlan: async (viewer) => delay(showPlan(own(viewer))),
  myPayments: async (viewer) => delay(own(viewer).payments),
  myRecord: async (viewer) => delay(own(viewer).record),
  saveEmergencyContact: async (body, viewer, key) => {
    const s = own(viewer);
    // No separate permission: the student's own-record permission covers their own profile
    // (owner decision 2026-12-21).
    if (!viewer.permissions.includes(OWN_RECORD)) throw forbidden();
    // A retried save returns the first answer, not a 409 for its now old row version.
    const replay = replayOf<StudentRecord>(s, key, body);
    if (replay) return delay(replay);
    if (body.rowVersion !== s.record.rowVersion)
      throw new ApiError(409, FRIENDLY[409] ?? 'This changed. Refresh and try again.');
    const name = body.name.trim();
    const relationship = body.relationship.trim();
    const phone = body.phone.trim();
    if (!name || name.length > 100) throw refuse('Enter the name of your emergency contact.');
    if (!relationship || relationship.length > 50)
      throw refuse('Enter how this person is related to you.');
    if (!/^\+[0-9][0-9 ]{6,19}$/.test(phone))
      throw refuse('Enter the phone number with its country code, like +10000000000.');
    s.record = {
      ...s.record,
      emergencyContact: { name, relationship, phone },
      rowVersion: s.record.rowVersion + 1,
    };
    remember(s, key, body, s.record);
    return delay(s.record);
  },
  myPrograms: async (viewer) => delay(own(viewer).programs),

  myEnrolment: async (viewer) => {
    const s = own(viewer);
    const canChange = mayChange(viewer);
    const view: EnrolmentView = {
      sessions: sessions.map((x) => ({ ...x, addOpen: before(x.addUntil) })),
      programCredits: s.programCredits,
      // A dropped course leaves no record (CMS-SIS-03); a withdrawal stays and shows W.
      enrolled: s.enrolments
        .filter((e) => e.status !== 'dropped')
        .map((e) => showEnrolment(e, canChange)),
      offerings: offerings
        // Only courses still open for adding, and none the student took, withdrew from or passed.
        .filter((o) => before(sessionOf(o.sessionId).addUntil))
        .filter((o) => !s.enrolments.some((e) => e.offeringId === o.id && e.status !== 'dropped'))
        .map((o) => showOffering(s, o.id, canChange)),
    };
    return delay(view);
  },
  addCourse: async (offeringId, viewer, key) => {
    const s = own(viewer);
    if (!mayChange(viewer)) throw forbidden();
    // A retried click with the same key returns the same enrollment (CMS-FIN-02 style replay).
    const replay = s.enrolments.find((e) => e.key === key);
    if (replay) return delay(showEnrolment(replay));
    // No second active enrollment in one offering (OPS-06).
    if (active(s, offeringId)) throw new ApiError(409, 'You are already taking this course.');
    const reason = whyNot(s, offeringId);
    if (reason) throw refuse(reason);
    const o = offerings.find((x) => x.id === offeringId);
    if (!o) throw notFound();
    const created: StoredEnrolment = {
      id: `ce-${s.enrolments.length + 1}-${o.courseCode.toLowerCase()}`,
      sessionId: o.sessionId,
      offeringId,
      status: 'enrolled',
      section: 'A',
      key,
    };
    s.enrolments.push(created);
    offeringSeats.set(o.id, (offeringSeats.get(o.id) ?? 0) + 1);
    return delay(showEnrolment(created));
  },
  changeCourse: async (enrolmentId, action, viewer, key) => {
    const s = own(viewer);
    if (!mayChange(viewer)) throw forbidden();
    // A retried drop or withdrawal returns the first answer instead of a deadline error.
    const replay = replayOf<CourseEnrolment>(s, key, { enrolmentId, action });
    if (replay) return delay(replay);
    const e = s.enrolments.find((x) => x.id === enrolmentId);
    if (!e) throw notFound();
    if (!enrolmentActions(e).includes(action))
      throw refuse(
        action === 'drop'
          ? 'The drop deadline has passed. You can still withdraw until the withdrawal deadline.'
          : 'You cannot withdraw from this course now.',
      );
    e.status = action === 'drop' ? 'dropped' : 'withdrawn';
    if (action === 'drop')
      offeringSeats.set(e.offeringId, (offeringSeats.get(e.offeringId) ?? 1) - 1);
    const shown = showEnrolment(e);
    remember(s, key, { enrolmentId, action }, shown);
    return delay(shown);
  },
  myHolds: async (viewer) => delay(own(viewer).holds),

  invoices: async (viewer) => {
    const s = own(viewer);
    return delay(s.invoices.map((i) => showInvoice(s, i)));
  },
  invoice: async (id, viewer) => {
    const s = own(viewer);
    return delay(showInvoice(s, invoiceOf(s, id)));
  },
  checkoutDisclosure: async (invoiceId, viewer) => {
    const s = own(viewer);
    const inv = invoiceOf(s, invoiceId);
    const shown = showInvoice(s, inv);
    if (shown.balanceMinor === '0') throw new ApiError(409, 'This invoice is already paid.');
    return delay({
      invoiceId: inv.id,
      invoiceNumber: inv.invoiceNumber,
      amountMinor: shown.balanceMinor,
      currency: inv.currency,
      programName: inv.programName,
      // The text recorded on the invoice when it was issued, not today's authorization.
      award: inv.award,
    });
  },
  startCheckout: async (invoiceId, { amountMinor, disclosureId }, viewer, key) => {
    const s = own(viewer);
    // The student confirmed this exact award text; another version is refused (HEF-03).
    if (disclosureId !== invoiceOf(s, invoiceId).award.disclosureId)
      throw new ApiError(409, 'The award details changed. Refresh the page and read them again.');
    // The same key, or a session still open for the same invoice and amount, is returned again:
    // a second key never opens a second checkout for one balance (CMS-FIN-02, FINF-04).
    const balance = showInvoice(s, invoiceOf(s, invoiceId)).balanceMinor;
    const replay = s.checkouts.find(
      (c) =>
        c.invoiceId === invoiceId &&
        (c.key === key ||
          ((c.status === 'open' || c.status === 'processing') && c.amountMinor === balance)),
    );
    const shown = showInvoice(s, invoiceOf(s, invoiceId));
    if (!replay && !shown.payable) throw new ApiError(409, 'This invoice cannot be paid now.');
    // The student pays the amount they were shown, or nothing (CMS-FIN-01).
    if (amountMinor !== (replay?.amountMinor ?? shown.balanceMinor))
      throw new ApiError(409, 'The amount left to pay has changed. Refresh the page and check it.');
    const c = replay ?? {
      sessionId: `cs_${s.checkouts.length + 1}${key.slice(0, 6)}`.replace(/[^A-Za-z0-9_-]/g, ''),
      invoiceId,
      amountMinor: shown.balanceMinor,
      status: 'open' as const,
      key,
      receiptNumber: null,
      postedAt: null,
      disclosureId,
    };
    if (!replay) s.checkouts.push(c);
    // The preview provider "takes the payment" at once and sends the student straight back.
    return delay({
      sessionId: c.sessionId,
      checkoutUrl: `/app/fees/return?session=${c.sessionId}`,
    });
  },
  checkoutSession: async (sessionId, viewer) => {
    const s = own(viewer);
    const c = s.checkouts.find((x) => x.sessionId === sessionId);
    if (!c) throw notFound();
    // First read after the return: the webhook has not arrived. The next read: it has, once.
    if (c.status === 'open') c.status = 'processing';
    else if (c.status === 'processing') {
      const inv = invoiceOf(s, c.invoiceId);
      // Never allocate past the invoice total; any extra would sit in the student's credit account
      // (task 31), so the balance never goes below zero.
      const left = totalOf(inv) - BigInt(inv.allocatedMinor);
      const take = BigInt(c.amountMinor) < left ? BigInt(c.amountMinor) : left;
      inv.allocatedMinor = (BigInt(inv.allocatedMinor) + take).toString();
      receiptCounter += 1;
      c.status = 'posted';
      c.receiptNumber = `RCPT-2026-${String(receiptCounter).padStart(5, '0')}`;
      c.postedAt = new Date(clock()).toISOString();
      s.payments.unshift({
        id: `pay-${c.sessionId}`,
        receivedOn: c.postedAt.slice(0, 10),
        description: `${inv.description} · Card`,
        amountMinor: take.toString(),
        currency: inv.currency,
        state: 'paid',
      });
    }
    return delay(showCheckout(s, sessionId));
  },
};
