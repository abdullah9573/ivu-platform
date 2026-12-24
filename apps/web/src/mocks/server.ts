/**
 * The preview backend. It applies the rules the real API must apply (who may act, two-person
 * checks, the next status), so screens never decide them. Never part of a production build:
 * `scripts/check-no-mocks.mjs` fails the build if its text reaches the build output.
 */
import type {
  FranchiseApplication,
  InAppNotification,
  NotificationPreferences,
} from '@ivu/contracts';
import type { Api, Viewer } from '@/lib/api';
import { ApiError, FRIENDLY } from '@/lib/errors';
import { applicantMock } from './applicant';
import { catalogMockApi, resetCatalogMockStore } from './catalog-server';
import * as fx from './fixtures';
import { franchiseMockApi, resetFranchiseStore } from './franchise-server';
import * as md from './more-data';
import * as pd from './portal-data';
import * as sm from './summaries';
import { hqMockApi, resetHqMockStore } from './hq-server';
import { hqFranchiseMockApi } from './hq-franchise-server';
import { hqServicesMockApi } from './hq-services-server';
import { resetScreensMockStore, screensMockApi } from './screens-server';
import { resetStudentStore, studentMockApi } from './student-server';

const delay = <T>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const copy = <T>(v: T, ms?: number) => delay(structuredClone(v), ms);
const conflict = () => new ApiError(409, FRIENDLY[409] ?? 'This changed. Try again.');

const forbidden = () => new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
const allow = (viewer: Viewer, permission: string) => {
  if (!viewer.permissions.includes(permission)) throw forbidden();
};

/** API paths that share one list in the preview data. */
const STORE: Record<string, string> = {
  'finance/refunds': 'finance',
  'support/tickets': 'support',
  'franchise/centres': 'centres',
  'franchise/settlements': 'settlements',
  'franchise/transfers': 'transfers',
  'franchise/audit-findings': 'quality',
  'hq/audit-findings': 'quality',
  'franchise/brand-assets': 'brand-assets',
  'franchise/safeguarding': 'safeguarding',
  'franchise-applications': 'applications',
  'hq/contracts': 'contracts',
  'hq/authorizations': 'authorizations',
  'hq/settlements': 'hq-settlements',
  'me/appeals': 'my-appeals',
  'me/documents': 'my-documents',
  'me/tickets': 'my-tickets',
};

interface Command {
  from: string[];
  to: string;
  needs: string;
  /** The person who asked for it cannot also approve it. */
  notOwn?: boolean;
  needsReason?: boolean;
  /** Only the tenant named in this field of the record may run it. */
  onlyTenant?: string;
}

const COMMANDS: Record<string, Record<string, Command>> = {
  'finance/refunds': {
    approve: {
      from: ['Waiting for approval'],
      to: 'Approved',
      needs: 'finance.refund.approve',
      notOwn: true,
    },
    decline: {
      from: ['Waiting for approval'],
      to: 'Rejected',
      needs: 'finance.refund.approve',
      notOwn: true,
      needsReason: true,
    },
  },
  'support/tickets': {
    resolve: {
      from: ['Open', 'Waiting for student'],
      to: 'Resolved',
      needs: 'services.ticket.manage',
    },
  },
  'franchise/audit-findings': {
    'send-fix': {
      from: ['Open', 'Overdue'],
      to: 'Fix sent',
      needs: 'franchise.audit.respond',
      needsReason: true,
    },
  },
  'hq/audit-findings': {
    close: { from: ['Fix sent'], to: 'Closed', needs: 'franchise.audit.close' },
  },
  'franchise-applications': {
    approve: {
      from: ['Ready for decision'],
      to: 'Approved',
      needs: 'franchise.application.decide',
    },
    decline: {
      from: ['Ready for decision'],
      to: 'Rejected',
      needs: 'franchise.application.decide',
      needsReason: true,
    },
  },
  'franchise/transfers': {
    accept: {
      from: ['Waiting for receiving centre'],
      to: 'Waiting for headquarters',
      needs: 'sis.transfer.accept',
      notOwn: true,
      onlyTenant: 'toTenantId',
    },
  },
  'hq/settlements': {
    approve: {
      from: ['Waiting for approval'],
      to: 'Approved',
      needs: 'finance.settlement.approve',
      notOwn: true,
    },
  },
};

/** What the server adds to a new record, so the browser never chooses it. */
const NEW_RECORD: Record<
  string,
  { needs: string; fields: Record<string, string>; stamp?: string }
> = {
  'franchise/safeguarding': {
    needs: 'franchise.audit.respond',
    fields: { status: 'New' },
    stamp: 'opened',
  },
  discussions: {
    needs: 'classroom.discussion.post_own',
    fields: { status: 'Open', replies: '0' },
    stamp: 'updated',
  },
  'me/appeals': {
    needs: 'assessment.appeal.submit_own',
    fields: { status: 'New' },
    stamp: 'filed',
  },
  'me/documents': {
    needs: 'sis.letter.request',
    fields: { status: 'Preparing' },
    stamp: 'requested',
  },
  'me/tickets': { needs: 'services.ticket.create', fields: { status: 'Open' }, stamp: 'opened' },
};

const OPTIONS: Record<string, () => string[]> = {
  'me/course-codes': () => fx.courses.map((c) => c.code),
  'franchise/centre-names': () => (rows.centres ?? []).map((r) => String(r.name)),
};

let moderation: fx.ModItem[] = structuredClone(fx.modItems);
let rows: Record<string, pd.Row[]> = structuredClone(pd.resources);
/** Tests call this so one test's changes do not leak into the next. */
let territoryTree = structuredClone(pd.territories);
let territoryDone = new Map<string, boolean>();
let inAppNotices: InAppNotification[] = [
  {
    id: '00000000-0000-4000-8000-00000000n001',
    tenantId: 't-hq',
    templateCode: 'identity.role_granted',
    topic: 'account_security',
    mandatory: true,
    title: 'Account security notice',
    text: 'Your portal access is active.',
    subjectType: 'identity.membership',
    subjectId: '00000000-0000-4000-8000-00000000m001',
    createdAt: '2026-12-20T09:00:00Z',
    readAt: null,
    emailStatus: 'sent',
  },
  {
    id: '00000000-0000-4000-8000-00000000n002',
    tenantId: 't-hq',
    templateCode: 'finance.invoice_issued',
    topic: 'fees_and_payments',
    mandatory: false,
    title: 'Invoice issued',
    text: 'A new invoice is ready in Fees and payments.',
    subjectType: 'finance.invoice',
    subjectId: '00000000-0000-4000-8000-00000000i001',
    createdAt: '2026-12-19T14:00:00Z',
    readAt: '2026-12-19T16:00:00Z',
    emailStatus: 'sent',
  },
];
let noticePrefs: NotificationPreferences = {
  topics: [
    { topic: 'account_security', mandatory: true, channels: { email: true, in_app: true } },
    { topic: 'classes_and_exams', mandatory: false, channels: { email: true, in_app: true } },
    { topic: 'fees_and_payments', mandatory: false, channels: { email: true, in_app: true } },
  ],
};
let myFranchiseApps: FranchiseApplication[] = [];

export const resetMockStore = () => {
  moderation = structuredClone(fx.modItems);
  rows = structuredClone(pd.resources);
  territoryTree = structuredClone(pd.territories);
  territoryDone = new Map();
  inAppNotices = [
    {
      id: '00000000-0000-4000-8000-00000000n001',
      tenantId: 't-hq',
      templateCode: 'identity.role_granted',
      topic: 'account_security',
      mandatory: true,
      title: 'Account security notice',
      text: 'Your portal access is active.',
      subjectType: 'identity.membership',
      subjectId: '00000000-0000-4000-8000-00000000m001',
      createdAt: '2026-12-20T09:00:00Z',
      readAt: null,
      emailStatus: 'sent',
    },
    {
      id: '00000000-0000-4000-8000-00000000n002',
      tenantId: 't-hq',
      templateCode: 'finance.invoice_issued',
      topic: 'fees_and_payments',
      mandatory: false,
      title: 'Invoice issued',
      text: 'A new invoice is ready in Fees and payments.',
      subjectType: 'finance.invoice',
      subjectId: '00000000-0000-4000-8000-00000000i001',
      createdAt: '2026-12-19T14:00:00Z',
      readAt: '2026-12-19T16:00:00Z',
      emailStatus: 'sent',
    },
  ];
  noticePrefs = {
    topics: [
      { topic: 'account_security', mandatory: true, channels: { email: true, in_app: true } },
      { topic: 'classes_and_exams', mandatory: false, channels: { email: true, in_app: true } },
      { topic: 'fees_and_payments', mandatory: false, channels: { email: true, in_app: true } },
    ],
  };
  myFranchiseApps = [];
  resetHqMockStore();
  resetScreensMockStore();
  resetStudentStore();
  resetFranchiseStore();
  resetCatalogMockStore();
};

/**
 * Franchise lists whose feature is later-phase (Decisions 22): they are read-only. Their commands
 * are refused here as the real API will refuse them, whatever the screen shows.
 */
const LOCKED_RESOURCES = new Set([
  'franchise/settlements',
  'franchise/audit-findings',
  'franchise/centres',
  'franchise/brand-assets',
]);
const locked = () =>
  new ApiError(403, 'This feature is coming. Its actions are locked until it is built.');

const listRow = (resource: string, row: pd.Row, viewer: Viewer): pd.ListRow => ({
  ...structuredClone(row),
  allowedActions: Object.entries(COMMANDS[resource] ?? {})
    .filter(
      ([, c]) =>
        c.from.includes(String(row.status)) &&
        viewer.permissions.includes(c.needs) &&
        !(c.notOwn && row.requestedById === viewer.personId) &&
        (!c.onlyTenant || row[c.onlyTenant] === viewer.tenantId),
    )
    .map(([name]) => name),
});

const storeOf = (resource: string) => (rows[STORE[resource] ?? resource] ??= []);

const findAppeal = (id: string) => {
  const row = storeOf('appeals').find((r) => r.id === id);
  const detail = pd.appealDetails[id];
  if (!row || !detail)
    throw new ApiError(404, 'We could not find this appeal. Go back to the list.');
  return { row, detail };
};

/** Where the preview keeps an exam's end time, so a reload does not restart the clock. */
const endKey = (id: string) => `ivu-mock-exam-end-${id}`;

/** Stands in for the API in development: it decides permissions and statuses. */
export const mockApi: Api = {
  login: async (email, password) => {
    await delay(null);
    const account = fx.accounts.find((a) => a.email === email.trim().toLowerCase());
    if (!account || password.length < 8)
      return {
        status: 'error',
        message:
          'That email and password do not match. Check them and try again, or reset your password.',
      };
    return { status: account.mfa ? 'mfa' : 'ok', personId: account.me.personId };
  },
  verifyMfa: async (code) => {
    await delay(null);
    return /^\d{6}$/.test(code)
      ? { ok: true }
      : {
          ok: false,
          message: 'The code has 6 numbers. Check your authenticator app and try again.',
        };
  },
  previewEmails: () => delay(fx.accounts.map((a) => a.email)),
  // A fake GET /v1/me per preview role, in the contract's shape, so screens are built on it.
  me: async (personId) => {
    const account = fx.accounts.find((a) => a.me.personId === personId);
    if (!account) throw new ApiError(401, FRIENDLY[401] ?? 'Sign in again.');
    return copy(account.me);
  },
  tenantLabel: async (tenantId) => copy(fx.previewTenants[tenantId]),

  studentProfile: () => copy(fx.student),
  ...studentMockApi,
  upNext: () => copy(fx.upNext),
  courses: () => copy(fx.courses),
  grades: () => copy(fx.grades),
  course: (id) => copy(fx.courseDetail(id)),
  lessonContent: (id) => copy(fx.lessonContentFor(id)),
  notifications: () => copy(fx.notifications),
  events: () => copy(fx.events),
  submitAssignment: async (courseId, assignmentId, _files, key) => {
    await delay(null, 200);
    const a = fx.courseDetails[courseId]?.assignments.find((x) => x.id === assignmentId);
    if (a) a.status = 'submitted';
    return { receipt: 'RCPT-' + key.slice(0, 6).toUpperCase() };
  },

  ...catalogMockApi,
  centres: () => copy(sm.centres),
  checkCertificate: async (code) => {
    await delay(null);
    const hit = pd.certificates[code.trim().toUpperCase()];
    return hit
      ? { state: hit.status, holder: hit.holder, award: hit.award, issued: hit.issued }
      : { state: 'unknown' };
  },
  ...applicantMock,

  moderationQueue: () => copy(moderation),
  moderationItem: (id) => copy(moderation.find((m) => m.id === id)),
  /** A decision does not release the grade (SRS LMS-EXAM-06, HEF-09). */
  decide: async (id, body, viewer) => {
    await delay(null, 150);
    allow(viewer, 'assessment.moderation.resolve');
    const m = moderation.find((x) => x.id === id);
    if (!m) throw new ApiError(404, 'We could not find this item. Go back to the queue.');
    // A held item stays open for a different person.
    if (m.decision && !(m.status === 'held' && m.decision.byPersonId !== viewer.personId))
      throw conflict();
    const total = m.criteria.reduce((sum, c) => sum + (body.scores[c.id] ?? c.aiScore), 0);
    const max = m.criteria.reduce((sum, c) => sum + c.max, 0);
    m.decision = {
      kind: body.kind,
      reason: body.reason,
      by: viewer.displayName,
      byPersonId: viewer.personId,
      at: new Date().toISOString(),
      scores: body.scores,
      totalX100: total * 100,
      maxX100: max * 100,
    };
    m.status = body.kind === 'hold' ? 'held' : 'ready';
    return structuredClone(m);
  },
  release: async (id, viewer) => {
    await delay(null, 150);
    allow(viewer, 'assessment.grade.release');
    const m = moderation.find((x) => x.id === id);
    if (!m || m.status !== 'ready') throw conflict();
    if (m.decision?.byPersonId === viewer.personId)
      throw new ApiError(
        403,
        'You made this decision, so another authorised person must release it.',
      );
    m.status = 'released';
    m.releasedBy = viewer.displayName;
    return structuredClone(m);
  },
  appeal: async (id) => {
    await delay(null);
    return structuredClone(findAppeal(id));
  },
  decideAppeal: async (id, body, viewer) => {
    await delay(null, 150);
    allow(viewer, 'assessment.appeal.decide');
    const { row, detail } = findAppeal(id);
    if (detail.markedByPersonId === viewer.personId)
      throw new ApiError(403, 'You marked this work, so another reviewer must decide the appeal.');
    if (row.status === 'Decided') throw conflict();
    Object.assign(row, { status: 'Decided', outcome: body.outcome, reason: body.reason });
    return structuredClone(row);
  },

  rows: (resource, viewer) => delay(storeOf(resource).map((r) => listRow(resource, r, viewer))),
  runAction: async (resource, id, action, body, viewer) => {
    await delay(null, 150);
    if (LOCKED_RESOURCES.has(resource)) throw locked();
    const row = storeOf(resource).find((r) => r.id === id);
    if (!row) throw new ApiError(404, 'We could not find this item. Go back to the list.');
    const command = COMMANDS[resource]?.[action];
    if (!command) throw forbidden();
    allow(viewer, command.needs);
    if (command.onlyTenant && row[command.onlyTenant] !== viewer.tenantId) throw forbidden();
    if (command.notOwn && row.requestedById === viewer.personId)
      throw new ApiError(403, 'You requested this, so another authorised person must approve it.');
    if (!command.from.includes(String(row.status))) throw conflict();
    if (command.needsReason && !body.reason?.trim())
      throw new ApiError(422, 'Write the reason for this decision, then try again.');
    Object.assign(row, { status: command.to }, body.reason ? { note: body.reason } : {});
    return listRow(resource, row, viewer);
  },
  create: async (resource, fields, viewer, key) => {
    await delay(null, 150);
    if (LOCKED_RESOURCES.has(resource)) throw locked();
    const extra = NEW_RECORD[resource];
    if (!extra) throw forbidden();
    allow(viewer, extra.needs);
    const list = storeOf(resource);
    const existing = list.find((r) => r.key === key);
    if (existing) return listRow(resource, existing, viewer);
    const created: pd.Row = {
      ...fields,
      ...extra.fields,
      ...(extra.stamp ? { [extra.stamp]: new Date().toISOString() } : {}),
      id: `${STORE[resource] ?? resource}-${list.length + 1}`,
      requestedById: viewer.personId,
      key,
    };
    list.push(created);
    return listRow(resource, created, viewer);
  },
  options: (source) => delay(OPTIONS[source]?.() ?? []),

  staffSummary: () => copy(sm.staffSummary),
  hqSummary: () => copy(sm.hqSummary),
  liveClass: async (courseId) => {
    await delay(null);
    if (courseId !== fx.liveClass.courseId)
      throw new ApiError(404, 'We could not find this class.');
    return structuredClone(fx.liveClass);
  },
  askInClass: (_classId, _text, key) => delay({ id: key }),
  exam: async (id) => {
    await delay(null);
    if (id !== fx.exam.id) throw new ApiError(404, 'We could not find this exam.');
    return structuredClone(fx.exam);
  },
  startAttempt: async (id) => {
    const saved = window.sessionStorage.getItem(endKey(id));
    const endsAt = saved ?? new Date(Date.now() + fx.exam.minutes * 60_000).toISOString();
    window.sessionStorage.setItem(endKey(id), endsAt);
    const secondsLeft = Math.max(0, Math.ceil((Date.parse(endsAt) - Date.now()) / 1000));
    return delay({ endsAt, secondsLeft });
  },
  submitExam: async (id, _answers, key) => {
    await delay(null, 150);
    window.sessionStorage.removeItem(endKey(id));
    return { receipt: 'RCPT-' + key.slice(0, 6).toUpperCase() };
  },
  detail: async (kind, id) => {
    await delay(null);
    const found = (kind === 'application' ? md.applicationDetails : md.contractDetails)[id];
    if (!found) throw new ApiError(404, 'We could not find this record.');
    return structuredClone(found);
  },
  territories: () => copy(territoryTree),
  createTerritory: (viewer, body, key) => {
    if (!viewer.permissions.includes('franchise.territory.read')) throw forbidden();
    if (territoryDone.has(key)) return copy(territoryTree);
    const name = body.name.trim();
    const kind = body.kind.trim();
    if (!name || !kind) throw new ApiError(422, 'Enter the territory name and kind.');
    const insert = (nodes: pd.TerritoryNode[]): boolean => {
      for (const n of nodes) {
        if (n.name === body.parentName) {
          n.children = [
            ...(n.children ?? []),
            { name, kind, status: 'Onboarding', note: body.note?.trim() || undefined },
          ];
          return true;
        }
        if (n.children && insert(n.children)) return true;
      }
      return false;
    };
    if (!insert(territoryTree)) throw new ApiError(404, 'Parent territory not found.');
    territoryDone.set(key, true);
    return copy(territoryTree);
  },
  ...hqMockApi,
  ...hqFranchiseMockApi,
  ...hqServicesMockApi,
  ...screensMockApi,
  ...franchiseMockApi,
  inAppNotifications: async () => copy({ items: inAppNotices, nextCursor: null }),
  unreadNotificationCount: async () =>
    copy({ unreadCount: inAppNotices.filter((n) => n.readAt === null).length }),
  markNotificationRead: async (id) => {
    const n = inAppNotices.find((x) => x.id === id);
    if (n && !n.readAt) n.readAt = new Date().toISOString();
    return copy({ unreadCount: inAppNotices.filter((x) => x.readAt === null).length });
  },
  markAllNotificationsRead: async (body) => {
    const ts = new Date().toISOString();
    let mark = false;
    for (const n of inAppNotices) {
      if (n.id === body.upToId) mark = true;
      if (mark && !n.readAt) n.readAt = ts;
    }
    return copy({ unreadCount: inAppNotices.filter((x) => x.readAt === null).length });
  },
  notificationPreferences: async () => copy(noticePrefs),
  updateNotificationPreferences: async (body) => {
    for (const c of body.changes) {
      const t = noticePrefs.topics.find((x) => x.topic === c.topic);
      if (!t) throw new ApiError(422, 'Unknown notification topic.');
      if (t.mandatory && !c.enabled)
        throw new ApiError(422, 'Mandatory security notices cannot be switched off.');
      t.channels[c.channel] = c.enabled;
    }
    return copy(noticePrefs);
  },
  myFranchiseApplications: async () => copy(myFranchiseApps),
  createFranchiseApplication: async (body) => {
    if (body.franchiseModel === 'master')
      throw new ApiError(422, 'Country master partner applications open in a later phase.');
    const now = new Date().toISOString();
    const created: FranchiseApplication = {
      id: `00000000-0000-4000-8000-${String(950 + myFranchiseApps.length + 1).padStart(12, '0')}`,
      status: 'draft',
      franchiseModel: body.franchiseModel,
      legalEntityName: body.legalEntityName,
      registrationNumber: body.registrationNumber ?? null,
      countryCode: body.countryCode,
      city: body.city ?? null,
      owners: [],
      documents: [],
      submittedAt: null,
      decidedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    myFranchiseApps.unshift(created);
    return copy(created);
  },
  updateFranchiseApplication: async (id, body) => {
    const app = myFranchiseApps.find((a) => a.id === id);
    if (!app) throw new ApiError(404, 'Application not found.');
    if (body.legalEntityName !== undefined) app.legalEntityName = body.legalEntityName;
    if (body.registrationNumber !== undefined) app.registrationNumber = body.registrationNumber;
    if (body.countryCode !== undefined) app.countryCode = body.countryCode;
    if (body.city !== undefined) app.city = body.city;
    if (body.franchiseModel !== undefined) app.franchiseModel = body.franchiseModel;
    if (body.owners !== undefined) {
      app.owners = body.owners.map((o, i) => ({
        id: `00000000-0000-4000-8000-${String(800 + i).padStart(12, '0')}`,
        fullName: o.fullName,
        ownershipBasisPoints: o.ownershipBasisPoints,
        isApplicant: o.isApplicant ?? false,
      }));
    }
    app.updatedAt = new Date().toISOString();
    return copy(app);
  },
  submitFranchiseApplication: async (id) => {
    const app = myFranchiseApps.find((a) => a.id === id);
    if (!app) throw new ApiError(404, 'Application not found.');
    app.status = 'submitted';
    app.submittedAt = new Date().toISOString();
    app.updatedAt = app.submittedAt;
    return copy(app);
  },
};
