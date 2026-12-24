import {
  PublicCatalogQuerySchema,
  type ActivationReadiness,
  type AgreementVersion,
  type ApproveAgreementVersionRequest,
  type ApproveFranchiseApplicationRequest,
  type BreakGlassReview,
  type BreakGlassReviewPage,
  type CatalogDeliveryMode,
  type CatalogProgramLevel,
  type CreateAgreementVersionRequest,
  type CreateFranchiseApplicationRequest,
  type CreateInvitationRequest,
  type CreatedInvitation,
  type CreateLeadRequest,
  type CreateSafeguardingReportRequest,
  type DecideCreditTransferRequest,
  type CreditTransferPage,
  type CreditTransferSummary,
  type DataExport,
  type DataExportPage,
  type DueDiligenceCheckType,
  type ExitCase,
  type FranchiseAgreement,
  type FranchiseApplication,
  type FranchiseApplicationPage,
  type FranchiseApplicationReview,
  type FranchiseRenewal,
  type GrantTerritoryRightRequest,
  type InAppNotificationPage,
  type Lead,
  type LeadCommand,
  type LeadForm,
  type LeadPage,
  type LegalHold,
  type LegalHoldPage,
  type LetterQueuePage,
  type RejectLetterRequest,
  type RevokeLetterRequest,
  type MarkAllReadRequest,
  type Membership as StaffMembership,
  type NotificationPreferences,
  type Offboarding,
  type Onboarding,
  type OwnLetter,
  type OwnLetterList,
  type PlaceLegalHoldRequest,
  type PrivacyRequest,
  type PrivacyRequestPage,
  type PublicCatalogEntryDetail,
  type PublicCatalogFilters,
  type PublicCatalogPage,
  type RecordBreakGlassReviewRequest,
  type RecordContactRequest,
  type RecordDueDiligenceCheckRequest,
  type RecordSignedEvidenceRequest,
  type RegistrarLetter,
  type RejectFranchiseApplicationRequest,
  type RenewalDecisionRequest,
  type RequestLegalHoldReleaseRequest,
  type RequestLetterRequest,
  type SafeguardingCaseDetail,
  type SafeguardingCasePage,
  type SafeguardingCaseSummary,
  type SafeguardingOutcome,
  type SafeguardingReportReceipt,
  type TeachOutPlan,
  type UnreadCount,
  type UpdateFranchiseApplicationRequest,
  type UpdateNotificationPreferencesRequest,
  type WithdrawAgreementVersionRequest,
} from '@ivu/contracts';
import type { InquiryReceipt, InquiryRequest } from '@/features/public/inquiry';
import type * as fr from '@/features/franchise/model';
import type * as fx from '@/mocks/fixtures';
import type * as pd from '@/mocks/portal-data';
import type * as sm from '@/mocks/summaries';
import type * as md from '@/mocks/more-data';
import type * as hq from '@/features/hq/model';
import type * as sf from '@/features/staff/model';
import type * as st from './contracts/student';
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
  /**
   * The tenant chosen from the person's own memberships in the session, never from the address,
   * a form or a query (TEN-01). Live calls put it in the path (`tenantPath`, or `tenantOf` for the
   * franchise calls), and the API checks it against the membership; the preview server reads it.
   */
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
  /** The feedback the student will see once the grade is released (04-teacher-portal page 02). */
  feedback?: string;
}

/** The outcome of an appeal. */
export interface AppealBody {
  /** Keep the original mark (`Rejected`), change it (`Adjusted`) or send it to the board. */
  outcome: 'Upheld' | 'Adjusted' | 'Rejected' | 'Referred';
  reason: string;
  /** The new mark when the mark changes; it goes through moderation and release again. */
  newMark?: number;
  /** Tell the course team the rubric may need clarifying (04-teacher-portal page 04). */
  tellCourseTeam?: boolean;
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

/**
 * A call to a public route (`@PublicRoute()`, no sign-in): no token is sent, even when the person
 * is signed in, and a 401 never signs anyone out. Only the problem's code reaches the screen.
 */
async function publicCall<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('Accept', 'application/json');
  const res = await fetch(`${BASE}${path}`, { ...init, headers, credentials: 'omit' });
  if (!res.ok) {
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The query of the public catalog the screens send (task 22 and 22b `PublicCatalogQuerySchema`). */
export interface PublicCatalogQueryInput {
  limit?: number;
  cursor?: string;
  /** ISO 3166-1 alpha-2, for example `PK`. */
  country?: string;
  /** Programme levels; any of them matches (task 22b). */
  levels?: readonly CatalogProgramLevel[];
  /** Subject codes from the filters route; any of them matches. */
  subjects?: readonly string[];
  /** Delivery modes ("How you study"); any of them matches. */
  modes?: readonly CatalogDeliveryMode[];
  /** Words of the programme name; every word must start a word of the name. */
  q?: string;
}

/**
 * The query string of the public catalog. Only the contract's fields, and the whole query is
 * checked with the contract schema before it is sent, so a value the API would refuse never
 * leaves the browser (task 22b).
 */
export function publicCatalogSearch(query: PublicCatalogQueryInput = {}): string {
  const fields: Record<string, string> = {};
  if (query.limit !== undefined) fields.limit = String(query.limit);
  if (query.cursor !== undefined) fields.cursor = query.cursor;
  if (query.country) fields.country = query.country;
  if (query.levels?.length) fields.level = [...new Set(query.levels)].join(',');
  if (query.subjects?.length) fields.subject = [...new Set(query.subjects)].join(',');
  if (query.modes?.length) fields.mode = [...new Set(query.modes)].join(',');
  const q = query.q?.trim();
  if (q) fields.q = q;
  const checked = PublicCatalogQuerySchema.safeParse(fields);
  if (!checked.success) {
    const path = checked.error.issues[0]?.path[0];
    throw new ApiError(
      400,
      path === 'q'
        ? 'Search with letters and numbers only, up to 100 characters.'
        : path === 'cursor'
          ? 'We could not load more programmes. Refresh the page.'
          : 'Choose from the lists shown.',
    );
  }
  const text = new URLSearchParams(fields).toString();
  return text ? `?${text}` : '';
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
/**
 * A record ID placed in a path: letters, digits, `_` and `-` only, so an ID such as `..` can never
 * change the route once the URL is normalised (task 43 security review).
 */
const recordId = (value: string): string => {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value))
    throw new ApiError(400, 'We could not send this request. Go back and try again.');
  return value;
};
/** A resource or action name placed in a path: lower case words only, so it cannot change route. */
const route = (name: string): string => {
  if (!/^[a-z/-]+$/.test(name))
    throw new ApiError(400, 'We could not send this request. Go back and try again.');
  return name;
};
/**
 * A read of the caller's own data. The viewer is in the signature for the mock server only: the
 * real API knows the student from the token, so nothing about the viewer is sent.
 */
const ownRead =
  <T>(path: string): ((viewer: Viewer) => Promise<T>) =>
  () =>
    http<T>(path);
/** The same for one item of the caller's own data, found by id. */
const ownReadOf =
  <T>(path: (id: string) => string): ((id: string, viewer: Viewer) => Promise<T>) =>
  (id) =>
    http<T>(path(id));
/**
 * The tenant path segment of a call, taken only from the viewer's session (TEN-01, Decisions 17).
 * With no tenant chosen nothing is sent: the screen shows "not found" instead.
 */
const tenantOf = (viewer: Viewer): string => {
  if (!viewer.tenantId) throw new ApiError(404, 'We could not find this.');
  return seg(viewer.tenantId);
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
  // Student self-service (Milestone 1 task 44). Every path is under /students/me: the API takes the
  // student from the token, and anything outside the caller's own record answers 404 (CMS-SIS-01).
  // TODO(M1-44): switch to contract when task 28 lands (record, emergency contact, programs).
  myRecord: ownRead<st.StudentRecord>('/students/me/record'),
  saveEmergencyContact: (body: st.EmergencyContactInput, _viewer: Viewer, key: string) =>
    post<st.StudentRecord>('/students/me/emergency-contact', key, body),
  myPrograms: ownRead<st.ProgramEnrollment[]>('/students/me/program-enrollments'),
  // TODO(M1-44): switch to contract when task 29 lands (course enrollment and holds).
  myEnrolment: ownRead<st.EnrolmentView>('/students/me/course-enrollments'),
  /** Adds a course. The server checks deadlines, prerequisites, seats and holds. */
  addCourse: (offeringId: string, _viewer: Viewer, key: string) =>
    post<st.CourseEnrolment>('/students/me/course-enrollments', key, { offeringId }),
  /** Drops or withdraws. The server decides which one the date allows. */
  changeCourse: (
    enrolmentId: string,
    action: st.CourseEnrolmentAction,
    _viewer: Viewer,
    key: string,
  ) =>
    post<st.CourseEnrolment>(
      `/students/me/course-enrollments/${seg(enrolmentId)}/${route(action)}`,
      key,
    ),
  myHolds: ownRead<st.Hold[]>('/students/me/holds'),
  // TODO(M1-44): switch to contract when task 18 lands (invoices).
  invoices: ownRead<st.StudentInvoice[]>('/students/me/invoices'),
  invoice: ownReadOf<st.StudentInvoice>((id) => `/students/me/invoices/${seg(id)}`),
  /** The current payment plan with its instalments and awards, or null. */
  myPaymentPlan: ownRead<st.PaymentPlan | null>('/students/me/payment-plan'),
  // TODO(M1-44): switch to contract when task 31 lands (hosted checkout and payments).
  /** Payments and refunds, newest first. */
  myPayments: ownRead<st.PaymentRecord[]>('/students/me/payments'),
  /** The amount and the award disclosure to show before payment (HEF-03). */
  checkoutDisclosure: ownReadOf<st.CheckoutDisclosure>(
    (invoiceId) => `/students/me/invoices/${seg(invoiceId)}/checkout-disclosure`,
  ),
  /** Opens a hosted checkout session; card details never reach IVU (CMS-FIN-02). */
  startCheckout: (
    invoiceId: string,
    confirmed: { amountMinor: string; disclosureId: string },
    _viewer: Viewer,
    key: string,
  ) =>
    post<st.CheckoutStart>(
      `/students/me/invoices/${seg(invoiceId)}/checkout-sessions`,
      key,
      confirmed,
    ),
  /** Where a checkout stands after the student comes back. Posted only after the webhook. */
  checkoutSession: ownReadOf<st.CheckoutSession>(
    (sessionId) => `/students/me/checkout-sessions/${seg(sessionId)}`,
  ),
  course: (id: string) => http<fx.CourseDetail | undefined>(`/students/me/courses/${seg(id)}`),
  lessonContent: (id: string) => http<fx.LessonContent>(`/lessons/${seg(id)}`),
  notifications: () => http<fx.AppNotification[]>('/notifications'),
  events: () => http<fx.CalEvent[]>('/students/me/calendar'),
  submitAssignment: (_courseId: string, assignmentId: string, files: string[], key: string) =>
    post<{ receipt: string }>(`/assignments/${seg(assignmentId)}/submissions`, key, { files }),

  /** One page of the public catalog (task 22; keyset pages of at most 20, no sign-in). */
  publicCatalog: (query: PublicCatalogQueryInput = {}) =>
    publicCall<PublicCatalogPage>(`/public/catalog${publicCatalogSearch(query)}`),
  /** What the catalogue's filters offer: the open markets and the subjects (task 22b). */
  publicCatalogFilters: () => publicCall<PublicCatalogFilters>('/public/catalog/filters'),
  /** One public catalog entry with its programme page details (task 22). */
  publicCatalogEntry: async (id: string) => {
    // The route takes a UUID only; any other address is a page that does not exist.
    if (!UUID.test(id)) throw new ApiError(404, 'We could not find this.');
    return publicCall<PublicCatalogEntryDetail>(`/public/catalog/${id}`);
  },
  /**
   * Sends an admissions enquiry (task 33's public route; TODO(M1-33): its contract). No token:
   * the route is public, and the handling tenant comes from the catalog entry on the server.
   */
  sendInquiry: (body: InquiryRequest, key: string) =>
    publicCall<InquiryReceipt>('/inquiries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(body),
    }),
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
  /**
   * Starts a draft from a public catalog entry; the server takes the intake and the handling
   * franchise from the entry (TODO(M1-24): the task 24 contract confirms the body). The draft
   * lives only on the server (task 24, Decisions 17).
   */
  startDraft: (catalogEntryId: string, key: string) =>
    post<ap.Application>('/me/applications', key, { catalogEntryId }),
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
    http<fx.ModItem | undefined>(tenantPath(tenantId, `/moderation/items/${recordId(id)}`)),
  decide: (id: string, body: DecisionBody, viewer: Viewer, key: string) =>
    post<fx.ModItem>(inTenant(viewer, `/moderation/items/${recordId(id)}/decision`), key, body),
  release: (id: string, viewer: Viewer, key: string) =>
    post<fx.ModItem>(inTenant(viewer, `/moderation/items/${recordId(id)}/release`), key),
  appeal: (id: string, tenantId: string) =>
    http<{ row: pd.Row; detail: pd.AppealDetail }>(
      tenantPath(tenantId, `/appeals/${recordId(id)}`),
    ),
  decideAppeal: (id: string, body: AppealBody, viewer: Viewer, key: string) =>
    post<pd.Row>(inTenant(viewer, `/appeals/${recordId(id)}/decision`), key, body),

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
  ) =>
    post<pd.ListRow>(`${listPath(resource, viewer)}/${recordId(id)}/${route(action)}`, key, body),
  /** Sends only what the person typed. The server sets the status, times and who acted. */
  create: (resource: string, fields: Record<string, string>, viewer: Viewer, key: string) =>
    post<pd.ListRow>(listPath(resource, viewer), key, fields),
  /** The choices a form may offer, such as this franchise's centres. */
  options: (source: string, tenantId: string) =>
    http<string[]>(
      source.startsWith('me/') ? `/${route(source)}` : tenantPath(tenantId, `/${route(source)}`),
    ),

  staffSummary: (tenantId: string) => http<sm.StaffSummary>(tenantPath(tenantId, '/staff/summary')),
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
        ? `/franchise-applications/${recordId(id)}`
        : tenantPath(tenantId, `/contracts/${recordId(id)}`),
    ),
  territories: (tenantId: string) => http<pd.TerritoryNode[]>(tenantPath(tenantId, '/territories')),

  // HQ franchise network (Milestone 1 task 42; tasks 19 and 20 contracts).
  /** Franchise applications waiting for HQ review or already decided (task 19). */
  hqFranchiseApplications: (_viewer: Viewer, cursor?: string) =>
    http<FranchiseApplicationPage>(
      `/franchise-applications${cursor ? `?cursor=${seg(cursor)}` : ''}`,
    ),
  /** One franchise application with its owners, documents and due-diligence checks (task 19). */
  hqFranchiseApplication: (_viewer: Viewer, id: string) =>
    http<FranchiseApplicationReview>(`/franchise-applications/${recordId(id)}`),
  /** Starts due diligence on a submitted franchise application (task 19). */
  startFranchiseDueDiligence: (_viewer: Viewer, id: string, key: string) =>
    post<FranchiseApplicationReview>(`/franchise-applications/${recordId(id)}/due-diligence`, key),
  /** Records one due-diligence check outcome (task 19). */
  recordFranchiseCheck: (
    _viewer: Viewer,
    id: string,
    checkType: DueDiligenceCheckType,
    body: RecordDueDiligenceCheckRequest,
    key: string,
  ) =>
    post<FranchiseApplicationReview>(
      `/franchise-applications/${recordId(id)}/checks/${seg(checkType)}`,
      key,
      body,
    ),
  /** Approves a franchise application after all four checks pass (task 19; step-up). */
  approveFranchiseApplication: (
    _viewer: Viewer,
    id: string,
    body: ApproveFranchiseApplicationRequest,
    key: string,
  ) =>
    post<FranchiseApplicationReview>(`/franchise-applications/${recordId(id)}/approve`, key, body),
  /** Rejects a franchise application (task 19). */
  rejectFranchiseApplication: (
    _viewer: Viewer,
    id: string,
    body: RejectFranchiseApplicationRequest,
    key: string,
  ) =>
    post<FranchiseApplicationReview>(`/franchise-applications/${recordId(id)}/reject`, key, body),
  /** A franchise's agreement and versions (task 20). */
  franchiseAgreement: (_viewer: Viewer, tenantId: string) =>
    http<FranchiseAgreement>(tenantPath(tenantId, '/franchise-agreement')),
  /** One agreement version with its programs, services, territory rights and approvals (task 20). */
  agreementVersion: (_viewer: Viewer, tenantId: string, versionId: string) =>
    http<AgreementVersion>(
      tenantPath(tenantId, `/franchise-agreement/versions/${recordId(versionId)}`),
    ),
  /** Creates a new draft agreement version for a franchise tenant (task 20). */
  createAgreementVersion: (
    _viewer: Viewer,
    tenantId: string,
    body: CreateAgreementVersionRequest,
    key: string,
  ) => post<AgreementVersion>(tenantPath(tenantId, '/franchise-agreement/versions'), key, body),
  /** Grants a territory right on a draft agreement version (task 20). */
  grantTerritoryRight: (
    _viewer: Viewer,
    tenantId: string,
    versionId: string,
    body: GrantTerritoryRightRequest,
    key: string,
  ) =>
    post<AgreementVersion>(
      tenantPath(tenantId, `/franchise-agreement/versions/${recordId(versionId)}/territory-rights`),
      key,
      body,
    ),
  /** Removes a territory right from a draft agreement version (task 20). */
  revokeTerritoryRight: (
    _viewer: Viewer,
    tenantId: string,
    versionId: string,
    rightId: string,
    key: string,
  ) =>
    http<AgreementVersion>(
      tenantPath(
        tenantId,
        `/franchise-agreement/versions/${recordId(versionId)}/territory-rights/${recordId(rightId)}`,
      ),
      { method: 'DELETE', headers: { 'Idempotency-Key': key } },
    ),
  /** Records the signed PDF evidence for a draft agreement version (task 20). */
  recordAgreementSignedEvidence: (
    _viewer: Viewer,
    tenantId: string,
    versionId: string,
    body: RecordSignedEvidenceRequest,
    key: string,
  ) =>
    post<AgreementVersion>(
      tenantPath(tenantId, `/franchise-agreement/versions/${recordId(versionId)}/signed-evidence`),
      key,
      body,
    ),
  /** Approves an agreement version; two different HQ approvers sign it (task 20; step-up). */
  approveAgreementVersion: (
    _viewer: Viewer,
    tenantId: string,
    versionId: string,
    body: ApproveAgreementVersionRequest,
    key: string,
  ) =>
    post<AgreementVersion>(
      tenantPath(tenantId, `/franchise-agreement/versions/${recordId(versionId)}/approve`),
      key,
      body,
    ),
  /** Withdraws an unsigned draft agreement version (task 20). */
  withdrawAgreementVersion: (
    _viewer: Viewer,
    tenantId: string,
    versionId: string,
    body: WithdrawAgreementVersionRequest,
    key: string,
  ) =>
    post<AgreementVersion>(
      tenantPath(tenantId, `/franchise-agreement/versions/${recordId(versionId)}/withdraw`),
      key,
      body,
    ),
  // Onboarding, teach-out plan and two-person lifecycle (task 21).
  franchiseOnboarding: (_viewer: Viewer, tenantId: string) =>
    http<Onboarding>(tenantPath(tenantId, '/onboarding')),
  activationReadiness: (_viewer: Viewer, tenantId: string) =>
    http<ActivationReadiness>(tenantPath(tenantId, '/activation-readiness')).catch(
      () => undefined,
    ),
  createTeachOutPlan: (_viewer: Viewer, tenantId: string, body: { fileId: string }, key: string) =>
    post<TeachOutPlan>(tenantPath(tenantId, '/onboarding/teach-out-plans'), key, body),
  approveTeachOutPlan: (
    _viewer: Viewer,
    tenantId: string,
    planId: string,
    body: { rowVersion: number },
    key: string,
  ) =>
    post<TeachOutPlan>(
      tenantPath(tenantId, `/onboarding/teach-out-plans/${recordId(planId)}/approve`),
      key,
      body,
    ),
  /** Requests a lifecycle change; a second HQ person approves or rejects it (task 21). */
  requestLifecycleChange: (
    _viewer: Viewer,
    tenantId: string,
    action: 'activate' | 'suspend' | 'reinstate' | 'terminate',
    reasonCode: string,
    key: string,
  ) =>
    post<{ changeId: string; status: 'pending' | 'approved' | 'rejected'; requestedBy: string }>(
      `/franchises/${seg(tenantId)}/${route(action)}`,
      key,
      { reasonCode },
    ),
  decideLifecycleChange: (
    _viewer: Viewer,
    tenantId: string,
    action: 'activate' | 'suspend' | 'reinstate' | 'terminate',
    changeId: string,
    decision: 'approve' | 'reject',
    key: string,
  ) =>
    post<{ changeId: string; status: 'pending' | 'approved' | 'rejected'; requestedBy: string }>(
      action === 'suspend'
        ? `/franchises/${seg(tenantId)}/suspend/${recordId(changeId)}/review`
        : `/franchises/${seg(tenantId)}/${route(action)}/${recordId(changeId)}/${route(decision)}`,
      key,
      { reasonCode: decision === 'approve' ? 'approved' : 'rejected' },
    ),

  // Privacy requests and two-step legal holds (task 46).
  privacyRequests: (_viewer: Viewer) => { void _viewer; return http<PrivacyRequestPage>('/privacy-requests'); },
  privacyRequestStep: (
    _viewer: Viewer,
    requestId: string,
    step:
      | 'intake-approval'
      | 'verify-identity'
      | 'export'
      | 'approve-export'
      | 'erasure-plan'
      | 'approve-erasure'
      | 'reject',
    body: Record<string, unknown>,
    key: string,
  ) => post<PrivacyRequest>(`/privacy-requests/${recordId(requestId)}/${step}`, key, body),
  legalHolds: (_viewer: Viewer) => { void _viewer; return http<LegalHoldPage>('/legal-holds'); },
  placeLegalHold: (_viewer: Viewer, body: PlaceLegalHoldRequest, key: string) =>
    post<LegalHold>('/legal-holds', key, body),
  requestLegalHoldRelease: (
    _viewer: Viewer,
    holdId: string,
    body: RequestLegalHoldReleaseRequest,
    key: string,
  ) => post<LegalHold>(`/legal-holds/${recordId(holdId)}/release-request`, key, body),
  releaseLegalHold: (_viewer: Viewer, holdId: string, key: string) =>
    post<LegalHold>(`/legal-holds/${recordId(holdId)}/release`, key),

  // HQ break-glass reviews and data-export approvals (task 57).
  breakGlassReviews: (_viewer: Viewer) => { void _viewer; return http<BreakGlassReviewPage>('/break-glass-reviews'); },
  recordBreakGlassReview: (
    _viewer: Viewer,
    reviewId: string,
    body: RecordBreakGlassReviewRequest,
    key: string,
  ) =>
    post<BreakGlassReview>(`/break-glass-reviews/${recordId(reviewId)}/record`, key, body),
  dataExports: (_viewer: Viewer) => { void _viewer; return http<DataExportPage>('/data-exports'); },
  decideDataExport: (
    _viewer: Viewer,
    exportId: string,
    decision: 'approve' | 'reject',
    key: string,
  ) => post<DataExport>(`/data-exports/${recordId(exportId)}/${route(decision)}`, key),

  // Safeguarding reports, officer cases and assignment queue (task 45).
  safeguardingCases: (_viewer: Viewer) => { void _viewer; return http<SafeguardingCasePage>('/safeguarding-cases'); },
  safeguardingCaseDetail: (_viewer: Viewer, caseId: string) =>
    http<SafeguardingCaseDetail>(`/safeguarding-cases/${recordId(caseId)}`),
  closeSafeguardingCase: (
    _viewer: Viewer,
    caseId: string,
    body: { outcome: SafeguardingOutcome; rowVersion: number },
    key: string,
  ) => post<SafeguardingCaseDetail>(`/safeguarding-cases/${recordId(caseId)}/closure`, key, body),
  safeguardingAssignments: (_viewer: Viewer) => {
    void _viewer;
    return http<{ items: SafeguardingCaseSummary[]; nextCursor: string | null }>(
      '/safeguarding-case-assignments',
    );
  },
  assignSafeguardingCase: (
    _viewer: Viewer,
    caseId: string,
    officerPersonId: string,
    key: string,
  ) =>
    post<SafeguardingCaseSummary>(
      `/safeguarding-case-assignments/${recordId(caseId)}/grants`,
      key,
      { officerPersonId },
    ),
  createSafeguardingReport: (
    _viewer: Viewer,
    tenantId: string,
    body: CreateSafeguardingReportRequest,
    key: string,
  ) =>
    post<SafeguardingReportReceipt>(tenantPath(tenantId, '/safeguarding-reports'), key, body),

  // Franchise renewal, exit and offboarding (tasks 50, 51 and 52).
  franchiseRenewal: (_viewer: Viewer, tenantId: string) =>
    http<FranchiseRenewal>(`/franchises/${seg(tenantId)}/renewal`),
  decideFranchiseRenewal: (
    _viewer: Viewer,
    tenantId: string,
    body: RenewalDecisionRequest,
    key: string,
  ) => post<FranchiseRenewal>(`/franchises/${seg(tenantId)}/renewal/decision`, key, body),
  franchiseExitCase: (_viewer: Viewer, tenantId: string) =>
    http<ExitCase>(`/franchises/${seg(tenantId)}/exit-case`),
  runExitStep: (
    _viewer: Viewer,
    tenantId: string,
    step: 'remove-access' | 'move-students',
    key: string,
  ) => post<ExitCase>(`/franchises/${seg(tenantId)}/exit-case/${step}`, key),
  tenantOffboarding: (_viewer: Viewer, tenantId: string) =>
    http<Offboarding>(tenantPath(tenantId, '/offboarding')),
  runOffboardingStep: (
    _viewer: Viewer,
    tenantId: string,
    step: 'identities' | 'domains' | 'integrations' | 'local-copies' | 'export' | 'submit' | 'review',
    key: string,
  ) => post<Offboarding>(tenantPath(tenantId, `/offboarding/${step}`), key),

  // Credit transfer / equivalence (task 56) and enrolment letters (task 58).
  creditTransferQueue: (_viewer: Viewer) => { void _viewer; return http<CreditTransferPage>('/credit-transfer-requests'); },
  decideCreditTransfer: (
    _viewer: Viewer,
    requestId: string,
    body: DecideCreditTransferRequest,
    key: string,
  ) =>
    post<CreditTransferSummary>(
      `/credit-transfer-requests/${recordId(requestId)}/decision`,
      key,
      body,
    ),
  enrolmentLetters: (_viewer: Viewer) => { void _viewer; return http<LetterQueuePage>('/enrolment-letters'); },
  approveEnrolmentLetter: (_viewer: Viewer, letterId: string, rowVersion: number, key: string) =>
    post<RegistrarLetter>(`/enrolment-letters/${recordId(letterId)}/approve`, key, { rowVersion }),
  rejectEnrolmentLetter: (
    _viewer: Viewer,
    letterId: string,
    rowVersion: number,
    reason: RejectLetterRequest['reason'],
    key: string,
  ) =>
    post<RegistrarLetter>(`/enrolment-letters/${recordId(letterId)}/reject`, key, {
      rowVersion,
      reason,
    }),
  revokeEnrolmentLetter: (
    _viewer: Viewer,
    letterId: string,
    rowVersion: number,
    reason: RevokeLetterRequest['reason'],
    key: string,
  ) =>
    post<RegistrarLetter>(`/enrolment-letters/${recordId(letterId)}/revoke`, key, {
      rowVersion,
      reason,
    }),
  ownEnrolmentLetters: () => http<OwnLetterList>('/students/me/enrolment-letters'),
  requestOwnEnrolmentLetter: (body: RequestLetterRequest, key: string) =>
    post<OwnLetter>('/students/me/enrolment-letters', key, body),
  inAppNotifications: (cursor?: string) =>
    http<InAppNotificationPage>(`/me/notifications${cursor ? `?cursor=${seg(cursor)}` : ''}`),
  unreadNotificationCount: () => http<UnreadCount>('/me/notifications/unread-count'),
  markNotificationRead: (id: string, key: string) =>
    post<UnreadCount>(`/me/notifications/${recordId(id)}/read`, key),
  markAllNotificationsRead: (body: MarkAllReadRequest, key: string) =>
    post<UnreadCount>('/me/notifications/read-all', key, body),
  notificationPreferences: () => http<NotificationPreferences>('/me/notification-preferences'),
  updateNotificationPreferences: (body: UpdateNotificationPreferencesRequest, key: string) =>
    http<NotificationPreferences>('/me/notification-preferences', {
      method: 'PUT',
      headers: { 'Idempotency-Key': key },
      body: JSON.stringify(body),
    }),

  // Public/applicant franchise application form (task 19).
  myFranchiseApplications: () => http<FranchiseApplication[]>('/me/franchise-applications'),
  createFranchiseApplication: (body: CreateFranchiseApplicationRequest, key: string) =>
    post<FranchiseApplication>('/franchise-applications', key, body),
  updateFranchiseApplication: (
    id: string,
    body: UpdateFranchiseApplicationRequest,
    key: string,
  ) => patch<FranchiseApplication>(`/me/franchise-applications/${recordId(id)}`, key, body),
  submitFranchiseApplication: (id: string, key: string) =>
    post<FranchiseApplication>(`/me/franchise-applications/${recordId(id)}/submit`, key),

  // Headquarters operations (Milestone 1 task 43). Each list is on the session's HQ tenant, in the
  // path (Decisions 17). A decision on a row a franchise owns (local fees, catalog entries,
  // applications it handles) is sent under the row's own tenant, as the task 3 contract does for
  // every route ("under the tenant it acts on"); the API answers 404 unless that tenant is in the
  // caller's scope (data model 4.3). Approvals carry no body that names the approver: the API takes them from
  // the token, and answers an approval without a fresh step-up sign-in with an RFC 9470 challenge,
  // which `http` turns into the step-up sign-in (task 37). Shapes outside packages/contracts are
  // proposals in features/hq/model.ts.
  /** Staff memberships of the tenant (task 3 contract; IDs only, no names). */
  hqMemberships: (viewer: Viewer) => http<hq.MembershipPage>(inTenant(viewer, '/memberships')),
  /** Role grants waiting for a decision (task 3 contract). */
  hqRoleGrants: (viewer: Viewer) =>
    http<hq.RoleGrantPage>(inTenant(viewer, '/role-grants?status=requested')),
  /** Approves a requested grant; the API asks for a fresh step-up (task 3). */
  approveRoleGrant: (viewer: Viewer, grantId: string, key: string) =>
    post<hq.RoleGrant>(inTenant(viewer, `/role-grants/${recordId(grantId)}/approve`), key),
  /** Rejects a requested grant, or withdraws the caller's own request (task 3). */
  rejectRoleGrant: (viewer: Viewer, grantId: string, key: string) =>
    post<hq.RoleGrant>(inTenant(viewer, `/role-grants/${recordId(grantId)}/reject`), key),

  // Task 4 contract. The routes act on the HQ tenant only, so the server fixes the tenant and the
  // path carries none. The person comes from the
  // token; only the preview server reads the viewer.
  /** Removal requests: every one for an approver, the caller's own for a requester. */
  privilegedRemovals: (viewer: Viewer) => {
    void viewer;
    return http<hq.PrivilegedRemovalPage>('/privileged-removals');
  },
  /** Asks for the two-person removal of an HQ privileged holder (task 4). */
  requestPrivilegedRemoval: (viewer: Viewer, body: hq.RequestPrivilegedRemoval, key: string) => {
    void viewer;
    return post<hq.PrivilegedRemoval>('/privileged-removals', key, body);
  },
  /** The second person approves or refuses; approval needs a phishing-resistant step-up. */
  decidePrivilegedRemoval: (
    viewer: Viewer,
    requestId: string,
    decision: 'approve' | 'reject',
    key: string,
  ) => {
    void viewer;
    return post<hq.PrivilegedRemoval>(
      `/privileged-removals/${recordId(requestId)}/${route(decision)}`,
      key,
    );
  },

  // TODO(M1-43): switch to the contract when task 26 lands.
  /** Eligibility exception requests routed to the HQ admissions officer (CMS-ADM-03, Q-16). */
  eligibilityExceptions: (viewer: Viewer) =>
    http<hq.Page<hq.EligibilityException>>(inTenant(viewer, '/eligibility-exceptions')),
  /** Approves or refuses an exception, with the reason (task 26). */
  decideEligibilityException: (
    viewer: Viewer,
    row: Pick<hq.EligibilityException, 'id' | 'tenantId'>,
    decision: 'approve' | 'refuse',
    body: hq.EligibilityDecisionBody,
    key: string,
  ) => {
    void viewer;
    return post<hq.EligibilityException>(
      tenantPath(row.tenantId, `/eligibility-exceptions/${recordId(row.id)}/${route(decision)}`),
      key,
      body,
    );
  },

  // TODO(M1-43): switch to the contract when task 25 lands.
  /** Possible duplicate persons flagged at submission (task 25). */
  duplicatePersons: (viewer: Viewer) =>
    http<hq.Page<hq.DuplicatePersonFlag>>(inTenant(viewer, '/duplicate-persons')),
  /** Keeps the two persons separate, or links the new one to the existing person (task 25). */
  decideDuplicatePerson: (
    viewer: Viewer,
    id: string,
    decision: hq.DuplicateDecision,
    key: string,
  ) =>
    post<hq.DuplicatePersonFlag>(
      inTenant(viewer, `/duplicate-persons/${recordId(id)}/${route(decision)}`),
      key,
    ),

  // TODO(M1-43): switch to the contract when task 22 lands.
  /** Intakes of the academic structure (task 22, HQ registrar). */
  intakes: (viewer: Viewer) => http<hq.Page<hq.Intake>>(inTenant(viewer, '/intakes')),
  /** What the add-intake form offers. */
  intakeForm: (viewer: Viewer) => http<hq.IntakeForm>(inTenant(viewer, '/intakes/form')),
  /** Adds an intake. The server checks the authorization gate and the session. */
  createIntake: (viewer: Viewer, body: hq.NewIntake, key: string) =>
    post<hq.Intake>(inTenant(viewer, '/intakes'), key, body),
  /** Catalog entries franchises asked to market (task 22). */
  catalogEntries: (viewer: Viewer) =>
    http<hq.Page<hq.CatalogEntry>>(inTenant(viewer, '/catalog-entries')),
  /** Publishes, refuses or withdraws a catalog entry. */
  catalogCommand: (
    viewer: Viewer,
    row: Pick<hq.CatalogEntry, 'id' | 'tenantId'>,
    command: hq.CatalogCommand,
    key: string,
  ) => {
    void viewer;
    return post<hq.CatalogEntry>(
      tenantPath(row.tenantId, `/catalog-entries/${recordId(row.id)}/${route(command)}`),
      key,
    );
  },

  // TODO(M1-43): switch to the contract when task 18 lands.
  /** Fee schedule versions waiting for approval (FINF-01, DM-2). */
  feeScheduleVersions: (viewer: Viewer) =>
    http<hq.Page<hq.FeeScheduleVersion>>(inTenant(viewer, '/fee-schedule-versions')),
  /** Approves or rejects a fee schedule version; never by the person who submitted it. */
  decideFeeScheduleVersion: (
    viewer: Viewer,
    row: Pick<hq.FeeScheduleVersion, 'id' | 'tenantId'>,
    decision: 'approve' | 'reject',
    key: string,
  ) => {
    void viewer;
    return post<hq.FeeScheduleVersion>(
      tenantPath(row.tenantId, `/fee-schedule-versions/${recordId(row.id)}/${route(decision)}`),
      key,
    );
  },

  // TODO(M1-43): switch to the contract when task 32 lands.
  /** The reconciliation queue: latest runs and unmatched statement lines (task 32). */
  reconciliationQueue: (viewer: Viewer) =>
    http<hq.ReconciliationQueue>(inTenant(viewer, '/reconciliation/queue')),
  /** Matches an unmatched line by hand; the server checks the amount and currency. */
  matchStatementLine: (viewer: Viewer, lineId: string, body: hq.MatchBody, key: string) =>
    post<hq.UnmatchedLine>(
      inTenant(viewer, `/reconciliation/lines/${recordId(lineId)}/match`),
      key,
      body,
    ),
  /** Marks an unmatched line for investigation, so it stays visible but leaves the queue's top. */
  investigateStatementLine: (viewer: Viewer, lineId: string, key: string) =>
    post<hq.UnmatchedLine>(
      inTenant(viewer, `/reconciliation/lines/${recordId(lineId)}/investigate`),
      key,
    ),

  // Screens laid out by the owner's screen designs (task 43). Later-phase calls run only in mock
  // mode: outside it their pages read static sample content (Decisions 23, 48). The routes are the
  // web app's proposals for the milestone that builds each feature.
  /** Later-phase: the month's royalty settlements across the network (FINF-02, FINF-07). */
  royaltyOverview: (viewer: Viewer) =>
    http<hq.RoyaltyOverview>(inTenant(viewer, '/royalty-settlements/overview')),
  /** Later-phase: the country launch in progress (REG-01, REG-02). */
  countryLaunch: (viewer: Viewer) =>
    http<hq.CountryLaunch>(inTenant(viewer, '/country-launches/current')),
  /** Later-phase: the finance office's month (CMS-FIN-01..04). */
  financeOverview: (viewer: Viewer) =>
    http<sf.FinanceOverview>(inTenant(viewer, '/finance/overview')),
  /** Later-phase: why a refund was asked for and who approved first (CMS-FIN-03). */
  refundDetail: (viewer: Viewer, refundId: string) =>
    http<sf.RefundDetail>(inTenant(viewer, `/finance/refunds/${recordId(refundId)}/detail`)),
  /** Later-phase: result sets waiting for release (LMS-EXAM-06). */
  resultSets: (viewer: Viewer) => http<sf.ResultSet[]>(inTenant(viewer, '/result-sets')),
  /** Later-phase: releases a moderated result set; never by the person who moderated it. */
  releaseResultSet: (viewer: Viewer, id: string, key: string) =>
    post<sf.ResultSet>(inTenant(viewer, `/result-sets/${recordId(id)}/release`), key),
  // TODO(M1-67): switch to the contract when task 67 lands (student record for the registrar).
  /** One student's record as the registrar sees it (CMS-SIS-01); 404 outside the caller's scope. */
  studentRecord: (viewer: Viewer, id: string) =>
    http<sf.StudentRecord>(inTenant(viewer, `/students/${recordId(id)}/record`)),
  // Franchise portal (Milestone 1 task 41). Every call is on the session's tenant. Shapes that are
  // not in packages/contracts yet are proposals in features/franchise/model.ts.
  /** OPS-01 dashboard of the caller's franchise (task 34, SRS section 27 route). */
  franchiseDashboard: (viewer: Viewer) =>
    http<fr.FranchiseDashboard>(`/franchises/${tenantOf(viewer)}/dashboard`),
  /** Royalties, support, quality, rooms and training are later-phase: nothing to call outside mock mode. */
  franchiseSampleData: async (viewer: Viewer): Promise<fr.FranchiseSampleData> => {
    // No endpoint exists yet; the tenant check still runs so the call has the same shape.
    tenantOf(viewer);
    throw new ApiError(404, 'This feature is coming.');
  },
  /** Leads of the caller's franchise (task 23). */
  leads: (viewer: Viewer, cursor?: string) =>
    http<LeadPage>(`/tenants/${tenantOf(viewer)}/leads${cursor ? `?cursor=${seg(cursor)}` : ''}`),
  /** What the add-lead form offers: the franchise's catalog entries and the consent notice. */
  leadForm: (viewer: Viewer) => http<LeadForm>(`/tenants/${tenantOf(viewer)}/leads/form`),
  /** Adds a lead with the person's consent. The server sets status, counsellor and times. */
  createLead: (viewer: Viewer, body: CreateLeadRequest, key: string) =>
    post<Lead>(`/tenants/${tenantOf(viewer)}/leads`, key, body),
  /** One named command on a lead, such as the duplicate check. The server decides the result. */
  leadCommand: (
    viewer: Viewer,
    id: string,
    command: LeadCommand,
    key: string,
    contact?: RecordContactRequest,
  ) =>
    post<Lead>(
      `/tenants/${tenantOf(viewer)}/leads/${seg(id)}/${route(command)}`,
      key,
      command === 'contacted' ? contact : undefined,
    ),
  /** Applications this franchise handles (tasks 24, 26, 27). */
  franchiseApplications: (viewer: Viewer) =>
    http<fr.ApplicationSummary[]>(`/tenants/${tenantOf(viewer)}/applications`),
  /** One application. Another tenant's application answers 404. */
  franchiseApplication: (viewer: Viewer, id: string) =>
    http<fr.ApplicationDetail>(`/tenants/${tenantOf(viewer)}/applications/${seg(id)}`),
  /** One command on an application. The server checks the rules and returns the new state. */
  applicationCommand: (
    viewer: Viewer,
    id: string,
    body: fr.ApplicationCommandBody,
    key: string,
  ) => {
    const { command, ...rest } = body;
    return post<fr.ApplicationDetail>(
      `/tenants/${tenantOf(viewer)}/applications/${seg(id)}/${route(command)}`,
      key,
      rest,
    );
  },
  /**
   * Staff memberships of the tenant with each display name, for same-tenant staff administrators
   * only; no emails (task 3 contract plus its follow-up, `TODO(M1-3)` in features/franchise/model.ts).
   */
  staffMemberships: (viewer: Viewer, cursor?: string) =>
    http<fr.StaffMemberPage>(
      `/tenants/${tenantOf(viewer)}/memberships${cursor ? `?cursor=${seg(cursor)}` : ''}`,
    ),
  /** Invites a person (task 3 contract). The answer holds the one-time token once. */
  inviteStaff: (viewer: Viewer, body: CreateInvitationRequest, key: string) =>
    post<CreatedInvitation>(`/tenants/${tenantOf(viewer)}/invitations`, key, body),
  /** Ends a membership with a reason code (task 3 contract, OPS-05). */
  endMembership: (viewer: Viewer, membershipId: string, reasonCode: string, key: string) =>
    post<StaffMembership>(
      `/tenants/${tenantOf(viewer)}/memberships/${seg(membershipId)}/end`,
      key,
      { reasonCode },
    ),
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
