import type { Me } from '@/features/auth/identity';
import type * as fx from '@/mocks/fixtures';
import type * as pd from '@/mocks/portal-data';
import type * as sm from '@/mocks/summaries';
import type * as md from '@/mocks/more-data';
import { ApiError, FRIENDLY } from './errors';

export { ApiError };

/** Who is asking. The real API reads this from the token; only the mock server needs it passed in. */
export interface Viewer {
  personId: string;
  displayName: string;
  permissions: string[];
  /** Only the preview server reads it; the real request does not carry a tenant yet. */
  tenantId?: string;
}

/** The answer to a preview sign-in. */
export type LoginResult =
  { status: 'ok'; me: Me } | { status: 'mfa'; me: Me } | { status: 'error'; message: string };

/** A public certificate check. */
export interface CertificateResult {
  state: 'valid' | 'revoked' | 'unknown';
  holder?: string;
  award?: string;
  issued?: string;
}

/** A marker's decision about AI-proposed marks. */
export interface DecisionBody {
  kind: 'confirm' | 'adjust' | 'hold';
  reason?: string;
  scores: Record<string, number>;
}

/** The outcome of an appeal. */
export interface AppealBody {
  outcome: 'Upheld' | 'Adjusted' | 'Rejected';
  reason: string;
}

const BASE = process.env.NEXT_PUBLIC_API_BASE_URL ?? '';

async function http<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  });
  if (!res.ok)
    throw new ApiError(
      res.status,
      FRIENDLY[res.status] ?? 'Something went wrong on our side. Try again in a moment.',
    );
  return res.json() as Promise<T>;
}

/** A command. The idempotency key makes a retried click safe (SRS section 19). */
const post = <T>(path: string, key: string, body?: unknown) =>
  http<T>(path, {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const seg = encodeURIComponent;
/** A resource or action name placed in a path: lower case words only, so it cannot change route. */
const route = (name: string): string => {
  if (!/^[a-z/-]+$/.test(name))
    throw new ApiError(400, 'We could not send this request. Go back and try again.');
  return name;
};
const NOT_CONNECTED = 'Sign-in is not connected yet. Try again later.';

/** The preview form has nothing to sign in to outside mock mode: the real sign-in is Keycloak. */
const passwordSignIn: (email: string, password: string) => Promise<LoginResult> = async () => ({
  status: 'error',
  message: NOT_CONNECTED,
});
const secondStep: (code: string) => Promise<{ ok: boolean; message?: string }> = async () => ({
  ok: false,
  message: NOT_CONNECTED,
});
/** The server knows the caller from the token, so the viewer is not sent. */
const listRows: (resource: string, viewer: Viewer) => Promise<pd.ListRow[]> = (resource: string) =>
  http<pd.ListRow[]>(`/${route(resource)}`);

// The chosen tenant goes in the path segment /v1/tenants/{tenantId}/... and the API checks it
// against the membership (TEN-01; milestone 1 Decisions 17). TODO(M1-37): wire the tenant into
// these calls.
/** The calls the screens make. The mock server implements the same list. */
const liveApi = {
  login: passwordSignIn,
  verifyMfa: secondStep,
  previewEmails: async (): Promise<string[]> => [],

  studentProfile: () => http<fx.Student>('/students/me'),
  upNext: () => http<fx.UpNext>('/students/me/up-next'),
  courses: () => http<fx.Course[]>('/students/me/courses'),
  /** Released grades only. */
  grades: () => http<fx.Grade[]>('/students/me/grades'),
  invoices: () => http<fx.Invoice[]>('/students/me/invoices'),
  course: (id: string) => http<fx.CourseDetail | undefined>(`/students/me/courses/${seg(id)}`),
  lessonContent: (id: string) => http<fx.LessonContent>(`/lessons/${seg(id)}`),
  notifications: () => http<fx.AppNotification[]>('/notifications'),
  events: () => http<fx.CalEvent[]>('/students/me/calendar'),
  submitAssignment: (_courseId: string, assignmentId: string, files: string[], key: string) =>
    post<{ receipt: string }>(`/assignments/${seg(assignmentId)}/submissions`, key, { files }),

  programmes: () => http<fx.Programme[]>('/programmes'),
  programme: (id: string) => http<fx.Programme | undefined>(`/programmes/${seg(id)}`),
  /** Public list of approved centres only. */
  centres: () => http<sm.Centre[]>('/centres'),
  checkCertificate: (code: string) =>
    http<CertificateResult>(`/credentials/verify?code=${seg(code)}`),
  /** Applicant routes need the applicant's sign-in; the server answers 404 for anyone else's. */
  submitApplication: (input: fx.ApplicationInput, key: string) =>
    post<{ reference: string; status: 'received' }>('/applications', key, input),
  applicationStatus: (reference: string) =>
    http<sm.ApplicationStatus>(`/applications/${seg(reference)}`),
  offer: (reference: string) => http<sm.Offer>(`/offers/${seg(reference)}`),
  respondToOffer: (reference: string, choice: 'accept' | 'decline' | 'waitlist', key: string) =>
    post<{ status: string }>(`/offers/${seg(reference)}/response`, key, { choice }),

  moderationQueue: () => http<fx.ModItem[]>('/moderation/items'),
  moderationItem: (id: string) => http<fx.ModItem | undefined>(`/moderation/items/${seg(id)}`),
  decide: (id: string, body: DecisionBody, _viewer: Viewer, key: string) =>
    post<fx.ModItem>(`/moderation/items/${seg(id)}/decision`, key, body),
  release: (id: string, _viewer: Viewer, key: string) =>
    post<fx.ModItem>(`/moderation/items/${seg(id)}/release`, key),
  appeal: (id: string) => http<{ row: pd.Row; detail: pd.AppealDetail }>(`/appeals/${seg(id)}`),
  decideAppeal: (id: string, body: AppealBody, _viewer: Viewer, key: string) =>
    post<pd.Row>(`/appeals/${seg(id)}/decision`, key, body),

  /** A list in the caller's scope. Each row says which actions the caller may take. */
  rows: listRows,
  /** One named command on one row. The server decides the next status. */
  runAction: (
    resource: string,
    id: string,
    action: string,
    body: { reason?: string },
    _viewer: Viewer,
    key: string,
  ) => post<pd.ListRow>(`/${route(resource)}/${seg(id)}/${route(action)}`, key, body),
  /** Sends only what the person typed. The server sets the status, times and who acted. */
  create: (resource: string, fields: Record<string, string>, _viewer: Viewer, key: string) =>
    post<pd.ListRow>(`/${route(resource)}`, key, fields),
  /** The choices a form may offer, such as this franchise's centres. */
  options: (source: string) => http<string[]>(`/${route(source)}`),

  staffSummary: () => http<sm.StaffSummary>('/staff/summary'),
  franchiseSummary: () => http<sm.FranchiseSummary>('/franchise/summary'),
  hqSummary: () => http<sm.HqSummary>('/hq/summary'),
  liveClass: (courseId: string) => http<fx.LiveClass>(`/live-classes/${seg(courseId)}`),
  askInClass: (classId: string, text: string, key: string) =>
    post<{ id: string }>(`/live-classes/${seg(classId)}/questions`, key, { text }),
  exam: (id: string) => http<fx.Exam>(`/assessments/${seg(id)}`),
  /** Starts or resumes the attempt. The server owns the clock. */
  startAttempt: (id: string, key: string) =>
    post<{ endsAt: string; secondsLeft: number }>(`/assessments/${seg(id)}/attempts`, key),
  submitExam: (id: string, answers: Record<string, string>, key: string) =>
    post<{ receipt: string }>(`/assessments/${seg(id)}/submissions`, key, { answers }),
  detail: (kind: 'application' | 'contract', id: string) =>
    http<md.Detail>(
      kind === 'application' ? `/franchise-applications/${seg(id)}` : `/hq/contracts/${seg(id)}`,
    ),
  territories: () => http<pd.TerritoryNode[]>('/territories'),
};

/** The list of calls, shared by the live client and the mock server. */
export type Api = typeof liveApi;

/** Loads the mock server only when it is first used. */
const lazy = (load: () => Promise<Api>): Api =>
  new Proxy({} as Api, {
    get:
      (_target, name: keyof Api) =>
      async (...args: unknown[]) => {
        const mock = await load();
        return (mock[name] as (...a: unknown[]) => unknown)(...args);
      },
  });

/**
 * One place that talks to the backend. The condition is written out here so that a production build
 * removes the mock branch, and with it all mock data (see mode.ts).
 */
export const api: Api =
  process.env.NODE_ENV !== 'production' && process.env.NEXT_PUBLIC_USE_MOCKS !== 'false'
    ? lazy(() => import('@/mocks/server').then((m) => m.mockApi))
    : liveApi;
