import type * as fx from '@/mocks/fixtures';
import type * as pd from '@/mocks/portal-data';
import type * as sm from '@/mocks/summaries';
import type * as md from '@/mocks/more-data';
import type { TenantLabel } from '@/features/auth/identity';
import type { StepUpRequest } from '@/features/auth/oidc';
import { isTenantType } from '@/features/auth/identity';
import type * as ap from '@/features/applicant/contracts';
import { originOf } from './csp';
import { ApiError, FRIENDLY, readProblem } from './errors';

export { ApiError };

/** Who is asking. The real API reads this from the token; only the mock server needs it passed in. */
export interface Viewer {
  personId: string;
  displayName: string;
  permissions: string[];
  /** The chosen tenant. Live calls put it in the path (`tenantPath`); the preview server reads it. */
  tenantId?: string;
}

/** The answer to a preview sign-in (mock mode only): the preview person to load `/v1/me` for. */
export type LoginResult =
  | { status: 'ok'; personId: string }
  | { status: 'mfa'; personId: string }
  | { status: 'error'; message: string };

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

const BASE = `${process.env.NEXT_PUBLIC_API_BASE_URL ?? ''}/v1`;

/** What the API client needs from the sign-in (features/auth). */
export interface ApiAuth {
  /** The current access token, or undefined when nobody is signed in. */
  accessToken: () => Promise<string | undefined>;
  /** The API asked for a stronger or fresher sign-in (RFC 9470). */
  onStepUp: (request: StepUpRequest) => void;
  /** The API refused the token: the session has ended. */
  onSignedOut: () => void;
}

let auth: ApiAuth = {
  accessToken: async () => undefined,
  onStepUp: () => undefined,
  onSignedOut: () => undefined,
};

/** Connects the API client to the sign-in. The token stays in memory (features/auth/oidc.ts). */
export function configureApiAuth(next: ApiAuth): void {
  auth = next;
}

const ACR = /^[a-z0-9_.:-]+$/i;

/**
 * Reads an RFC 9470 step-up challenge from a `WWW-Authenticate` header: the level (`acr_values`)
 * and, for a fresh sign-in, the age (`max_age`). Anything else is not a step-up.
 */
export function parseStepUpChallenge(header: string | null): StepUpRequest | undefined {
  if (!header || !/^Bearer\s/i.test(header)) return undefined;
  if (!/error="insufficient_user_authentication"/.test(header)) return undefined;
  const acr = /acr_values="([^"]*)"/.exec(header)?.[1];
  if (!acr || !acr.split(' ').every((value) => ACR.test(value))) return undefined;
  const maxAge = /max_age=(\d{1,7})\b/.exec(header)?.[1];
  return maxAge === undefined ? { acrValues: acr } : { acrValues: acr, maxAge: Number(maxAge) };
}

/**
 * A path under the chosen tenant: `/tenants/{tenantId}/...` (Decisions 17). The API checks the
 * tenant against the caller's membership; the tenant never travels in a header (TEN-01).
 */
export function tenantPath(tenantId: string, path: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(tenantId))
    throw new ApiError(400, 'Choose the organisation you are working for, then try again.');
  return `/tenants/${encodeURIComponent(tenantId)}${path}`;
}

async function http<T>(path: string, init?: RequestInit): Promise<T> {
  const token = await auth.accessToken();
  const headers = new Headers(init?.headers);
  headers.set('Content-Type', 'application/json');
  if (token) headers.set('Authorization', `Bearer ${token}`);
  // Bearer tokens only: the browser sends no cookies to the API (CONTRIBUTING.md section 4).
  const res = await fetch(`${BASE}${path}`, { ...init, headers, credentials: 'omit' });
  if (res.status === 401) {
    // TODO(M1-37b): the API's CORS settings must expose WWW-Authenticate; until then a browser
    // reads null here and a step-up 401 signs the person out instead of asking for a step-up.
    const stepUp = parseStepUpChallenge(res.headers.get('WWW-Authenticate'));
    if (stepUp) {
      auth.onStepUp(stepUp);
      throw new ApiError(401, 'Confirm it is you to continue. We are taking you to sign in again.');
    }
    auth.onSignedOut();
  }
  if (!res.ok) {
    // Only the problem's fixed code and field paths are kept; its text never reaches the screen.
    const problem = readProblem(await res.json().catch(() => null));
    throw new ApiError(
      res.status,
      FRIENDLY[res.status] ?? 'Something went wrong on our side. Try again in a moment.',
      problem.code,
      problem.fields,
    );
  }
  return res.json() as Promise<T>;
}

/** A command. The idempotency key makes a retried click safe (SRS section 19). */
const post = <T>(path: string, key: string, body?: unknown) =>
  http<T>(path, {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** A change to an existing record, with its idempotency key. */
const patch = <T>(path: string, key: string, body: unknown) =>
  http<T>(path, {
    method: 'PATCH',
    headers: { 'Idempotency-Key': key },
    body: JSON.stringify(body),
  });

/**
 * True when a presigned upload URL is under the configured upload URL: the same origin and a path
 * that starts with the configured path, so a shared storage host never lets another bucket through
 * (security review). Query strings and fragments in either are never allowed.
 */
export function isUploadUrl(url: string, configured: string | undefined): boolean {
  const origin = originOf(configured);
  if (!origin || !configured || originOf(url) !== origin) return false;
  const base = new URL(configured);
  const target = new URL(url);
  if (base.search || base.hash || target.hash) return false;
  const prefix = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  return target.pathname === base.pathname || target.pathname.startsWith(prefix);
}

/**
 * The browser sends a document's bytes straight to storage with the presigned POST (task 6). Only
 * to the configured upload origin, which the Content Security Policy also allows, and without
 * cookies or the API token: the signed policy is the only permission.
 */
async function sendToStorage(upload: ap.PresignedUpload, file: Blob): Promise<void> {
  if (!isUploadUrl(upload.url, process.env.NEXT_PUBLIC_FILES_UPLOAD_URL))
    throw new ApiError(400, 'We could not upload this file. Try again later.');
  const form = new FormData();
  for (const [name, value] of Object.entries(upload.fields)) form.append(name, value);
  form.append('file', file);
  const res = await fetch(upload.url, { method: 'POST', body: form, credentials: 'omit' });
  if (!res.ok)
    throw new ApiError(
      res.status,
      'We could not upload this file. Check your connection and try again.',
    );
}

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
/** The tenant of a viewer, for the path. The person comes from the token, so it is not sent. */
const inTenant = (viewer: Viewer, path: string) => tenantPath(viewer.tenantId ?? '', path);
/**
 * A list's path. The person's own lists (`me/...`) are self routes and carry no tenant
 * (Decisions 17): a student acts through their own record, not a membership.
 */
const listPath = (resource: string, viewer: Viewer) =>
  resource.startsWith('me/') ? `/${route(resource)}` : inTenant(viewer, `/${route(resource)}`);
const listRows: (resource: string, viewer: Viewer) => Promise<pd.ListRow[]> = (resource, viewer) =>
  http<pd.ListRow[]>(listPath(resource, viewer));

// Staff, franchise and headquarters calls carry the chosen tenant as the path segment
// /v1/tenants/{tenantId}/... and the API checks it against the membership (TEN-01; milestone 1
// Decisions 17). The person's own routes (/v1/me, /students/me/...) and the public routes do not.
// The route names after the tenant are the web app's proposals until each backend task defines
// its routes (docs/screen-data.md).
/**
 * The calls the screens make against the real API. The mock server implements the same list.
 * Exported for tests; screens use `api`.
 */
export const liveApi = {
  login: passwordSignIn,
  verifyMfa: secondStep,
  previewEmails: async (): Promise<string[]> => [],

  /**
   * The signed-in person: memberships and permission codes per tenant (task 14). The answer is
   * checked with `parseMeResponse`. The person comes from the token; only the preview server reads
   * the argument.
   */
  me: (previewPersonId?: string): Promise<unknown> => {
    void previewPersonId;
    return http<unknown>('/me');
  },
  /** A tenant's name and type, where the person may read it (`core.tenant.read`). */
  tenantLabel: async (tenantId: string): Promise<TenantLabel | undefined> => {
    const tenant = await http<{ name?: unknown; type?: unknown }>(`/tenants/${seg(tenantId)}`);
    return typeof tenant.name === 'string' && isTenantType(tenant.type)
      ? { name: tenant.name, type: tenant.type }
      : undefined;
  },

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
  // The applicant journey (task 40). Every route is a self route: the person comes from the token
  // and no tenant travels (Decisions 17); the API answers 404 for anyone else's application.
  // TODO(M1-40): switch to contract when task 24 lands (route names are the web app's proposal).
  /** Creates the signed-in person (task 2). Idempotent by itself: no Idempotency-Key. */
  register: (body: ap.RegisterPersonRequest) =>
    http<ap.RegisteredPerson>('/registrations', { method: 'POST', body: JSON.stringify(body) }),
  /** The signed-in applicant's own applications. */
  myApplications: () => http<ap.Application[]>('/me/applications'),
  /** One of the signed-in applicant's applications. */
  myApplication: (id: string) => http<ap.Application>(`/me/applications/${seg(id)}`),
  /** Starts a draft for an intake. The draft lives only on the server (task 24, Decisions 17). */
  startDraft: (intakeId: string, key: string) =>
    post<ap.Application>('/me/applications', key, { intakeId }),
  /** Saves the draft's own answers; an older `rowVersion` answers 409. */
  saveDraft: (id: string, body: ap.SaveDraftRequest, key: string) =>
    patch<ap.Application>(`/me/applications/${seg(id)}`, key, body),
  /** Asks for an upload of one document (task 6 shape, purpose `admissions.evidence`). */
  startDocumentUpload: (id: string, body: ap.StartDocumentUploadRequest, key: string) =>
    post<ap.DocumentUpload>(`/me/applications/${seg(id)}/documents`, key, body),
  /** Sends the bytes to storage with the presigned POST. */
  sendToStorage,
  /** Says the bytes are sent; the server then checks size, hash, type and the malware scan. */
  completeDocumentUpload: (id: string, documentId: string, key: string) =>
    post<ap.ApplicationDocument>(
      `/me/applications/${seg(id)}/documents/${seg(documentId)}/complete`,
      key,
    ),
  /** Takes a document off the draft. */
  removeDocument: (id: string, documentId: string, key: string) =>
    post<ap.Application>(`/me/applications/${seg(id)}/documents/${seg(documentId)}/remove`, key),
  /** The privacy notice version this application asks consent to. */
  consentNotice: (id: string) => http<ap.ConsentNotice>(`/me/applications/${seg(id)}/consent`),
  /** Records the applicant's consent to that notice version (`privacy.consent_events`). */
  giveConsent: (id: string, noticeVersionId: string, key: string) =>
    post<ap.Application>(`/me/applications/${seg(id)}/consent`, key, { noticeVersionId }),
  /** Submits the draft. The server checks it is complete and the intake is open (CMS-ADM-02). */
  submitApplication: (id: string, key: string) =>
    post<ap.Application>(`/me/applications/${seg(id)}/submit`, key),
  /** The offer on one of the applicant's applications. */
  offer: (applicationId: string) => http<ap.Offer>(`/me/applications/${seg(applicationId)}/offer`),
  /** Accepts or declines an offer. Only these two: staff alone manage the waiting list. */
  replyToOffer: (offerId: string, reply: 'accept' | 'decline', key: string) =>
    post<ap.Offer>(`/me/offers/${seg(offerId)}/${reply === 'accept' ? 'accept' : 'decline'}`, key),
  /** Appeals the decision on an application, with the applicant's grounds (CMS-ADM-04). */
  appealDecision: (applicationId: string, body: ap.AppealRequest, key: string) =>
    post<ap.Application>(`/me/applications/${seg(applicationId)}/appeals`, key, body),

  moderationQueue: (tenantId: string) =>
    http<fx.ModItem[]>(tenantPath(tenantId, '/moderation/items')),
  moderationItem: (id: string, tenantId: string) =>
    http<fx.ModItem | undefined>(tenantPath(tenantId, `/moderation/items/${seg(id)}`)),
  decide: (id: string, body: DecisionBody, viewer: Viewer, key: string) =>
    post<fx.ModItem>(inTenant(viewer, `/moderation/items/${seg(id)}/decision`), key, body),
  release: (id: string, viewer: Viewer, key: string) =>
    post<fx.ModItem>(inTenant(viewer, `/moderation/items/${seg(id)}/release`), key),
  appeal: (id: string, tenantId: string) =>
    http<{ row: pd.Row; detail: pd.AppealDetail }>(tenantPath(tenantId, `/appeals/${seg(id)}`)),
  decideAppeal: (id: string, body: AppealBody, viewer: Viewer, key: string) =>
    post<pd.Row>(inTenant(viewer, `/appeals/${seg(id)}/decision`), key, body),

  /** A list in the caller's scope. Each row says which actions the caller may take. */
  rows: listRows,
  /** One named command on one row. The server decides the next status. */
  runAction: (
    resource: string,
    id: string,
    action: string,
    body: { reason?: string },
    viewer: Viewer,
    key: string,
  ) => post<pd.ListRow>(`${listPath(resource, viewer)}/${seg(id)}/${route(action)}`, key, body),
  /** Sends only what the person typed. The server sets the status, times and who acted. */
  create: (resource: string, fields: Record<string, string>, viewer: Viewer, key: string) =>
    post<pd.ListRow>(listPath(resource, viewer), key, fields),
  /** The choices a form may offer, such as this franchise's centres. */
  options: (source: string, tenantId: string) =>
    http<string[]>(
      source.startsWith('me/') ? `/${route(source)}` : tenantPath(tenantId, `/${route(source)}`),
    ),

  staffSummary: (tenantId: string) => http<sm.StaffSummary>(tenantPath(tenantId, '/staff/summary')),
  /** Task 34 names this route (`GET /v1/franchises/{id}/dashboard`); it keeps its shape. */
  franchiseSummary: (tenantId: string) =>
    http<sm.FranchiseSummary>(`/franchises/${seg(tenantId)}/dashboard`),
  hqSummary: (tenantId: string) => http<sm.HqSummary>(tenantPath(tenantId, '/hq/summary')),
  liveClass: (courseId: string) => http<fx.LiveClass>(`/live-classes/${seg(courseId)}`),
  askInClass: (classId: string, text: string, key: string) =>
    post<{ id: string }>(`/live-classes/${seg(classId)}/questions`, key, { text }),
  exam: (id: string) => http<fx.Exam>(`/assessments/${seg(id)}`),
  /** Starts or resumes the attempt. The server owns the clock. */
  startAttempt: (id: string, key: string) =>
    post<{ endsAt: string; secondsLeft: number }>(`/assessments/${seg(id)}/attempts`, key),
  submitExam: (id: string, answers: Record<string, string>, key: string) =>
    post<{ receipt: string }>(`/assessments/${seg(id)}/submissions`, key, { answers }),
  detail: (kind: 'application' | 'contract', id: string, tenantId: string) =>
    http<md.Detail>(
      kind === 'application'
        ? `/franchise-applications/${seg(id)}`
        : tenantPath(tenantId, `/contracts/${seg(id)}`),
    ),
  territories: (tenantId: string) => http<pd.TerritoryNode[]>(tenantPath(tenantId, '/territories')),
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
