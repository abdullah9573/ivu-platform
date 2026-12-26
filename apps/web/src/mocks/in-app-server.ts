/**
 * Preview backend for in-app notifications (task 59) and public/applicant
 * franchise application submission (task 19). Never part of a production build.
 */
import type {
  FranchiseApplication,
  InAppNotification,
  NotificationPreferences,
} from '@ivu/contracts';
import type { Api } from '@/lib/api';
import { ApiError } from '@/lib/errors';

const delay = <T>(v: T, ms = 80) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const copy = <T>(v: T) => delay(structuredClone(v));

const seedNotices = (): InAppNotification[] => [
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

const seedPrefs = (): NotificationPreferences => ({
  topics: [
    // The API's topic codes (task 59); the pilot marks every topic mandatory, the preview keeps two
    // optional so switching a channel can be tried.
    { topic: 'academic_record', mandatory: true, channels: { email: true, in_app: true } },
    { topic: 'account_security', mandatory: true, channels: { email: true, in_app: true } },
    { topic: 'admissions', mandatory: false, channels: { email: true, in_app: true } },
    { topic: 'payments', mandatory: false, channels: { email: true, in_app: true } },
  ],
});

let inAppNotices = seedNotices();
let noticePrefs = seedPrefs();
let myFranchiseApps: FranchiseApplication[] = [];

/** Resets notifications and applicant franchise applications mock state. */
export const resetInAppMockStore = () => {
  inAppNotices = seedNotices();
  noticePrefs = seedPrefs();
  myFranchiseApps = [];
};

/** Mock handlers for task 59 notifications and task 19 applicant franchise drafts. */
export const inAppMockApi: Pick<
  Api,
  | 'inAppNotifications'
  | 'unreadNotificationCount'
  | 'markNotificationRead'
  | 'markAllNotificationsRead'
  | 'notificationPreferences'
  | 'updateNotificationPreferences'
  | 'myFranchiseApplications'
  | 'createFranchiseApplication'
  | 'updateFranchiseApplication'
  | 'attachFranchiseApplicationDocument'
  | 'submitFranchiseApplication'
> = {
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
    const ts = new Date().toISOString();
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
      createdAt: ts,
      updatedAt: ts,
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
  attachFranchiseApplicationDocument: async (id, body) => {
    const app = myFranchiseApps.find((a) => a.id === id);
    if (!app) throw new ApiError(404, 'Application not found.');
    app.documents.push({
      id: `00000000-0000-4000-8000-${String(850 + app.documents.length + 1).padStart(12, '0')}`,
      kind: body.kind,
      fileId: body.fileId,
      attachedAt: new Date().toISOString(),
    });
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
