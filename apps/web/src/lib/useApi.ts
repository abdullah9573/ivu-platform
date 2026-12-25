import type { CatalogDeliveryMode, CatalogProgramLevel } from '@ivu/contracts';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { loadTerritoryTree } from './territory-tree';
import { useViewer } from '@/features/auth/useViewer';
import { useLaterPhaseMode } from '@/features/later-phase/LaterPhaseMode';
import {
  SAMPLE_APPEAL_DETAILS,
  SAMPLE_APPEALS,
  SAMPLE_MODERATION,
  sampleModerationItem,
  sampleRows,
} from '@/features/later-phase/samples';
import { api, ApiError, type Viewer } from './api';

/** A sample record that does not exist reads like any record outside the caller's scope. */
const sampleNotFound = (): never => {
  throw new ApiError(404, 'We could not find this.');
};

/** A query whose cache belongs to one tenant, so a switch never shows another tenant's data. */
function useTenantQuery<T, S = T>(
  key: unknown[],
  queryFn: (tenantId: string) => Promise<T>,
  options: {
    enabled?: boolean;
    retry?: boolean;
    select?: (data: T) => S;
    staleTime?: number;
    refetchOnWindowFocus?: boolean;
  } = {},
) {
  const { tenantId } = useViewer();
  return useQuery({ queryKey: [...key, tenantId], queryFn: () => queryFn(tenantId), ...options });
}

/** The student's own profile. */
export const useStudentProfile = () =>
  useTenantQuery(['student-profile'], () => api.studentProfile());
/** The next thing the student should do. */
export const useUpNext = (enabled = true) =>
  useTenantQuery(['up-next'], () => api.upNext(), { enabled });
/** Courses of this term. */
export const useCourses = (enabled = true) =>
  useTenantQuery(['courses'], () => api.courses(), { enabled });
/** Released grades. */
export const useGrades = () => useTenantQuery(['grades'], () => api.grades());
/**
 * A query about the signed-in student's own record. The viewer goes to the mock server only; the
 * real API takes the student from the token. The person id is in the key, so one person's answers
 * are never shown to the next person who signs in on the same browser.
 */
function useOwnQuery<T>(
  key: unknown[],
  queryFn: (viewer: ReturnType<typeof useViewer>) => Promise<T>,
  options: {
    enabled?: boolean;
    refetchInterval?: (data: T | undefined, reads: number) => number | false;
  } = {},
) {
  const viewer = useViewer();
  return useQuery({
    queryKey: ['own', viewer.personId, ...key, viewer.tenantId],
    queryFn: () => queryFn(viewer),
    enabled: options.enabled ?? true,
    retry: false,
    refetchInterval: options.refetchInterval
      ? (q) => options.refetchInterval?.(q.state.data, q.state.dataUpdateCount) ?? false
      : undefined,
  });
}

/** The query key prefix of the signed-in student's own data, for invalidation after a change. */
export const OWN_KEY = 'own';

/** The student's own record: number, email and emergency contact. */
export const useMyRecord = () => useOwnQuery(['record'], (v) => api.myRecord(v));
/** The programs the student studies, with the award disclosure. */
export const useMyPrograms = (enabled = true) =>
  useOwnQuery(['programs'], (v) => api.myPrograms(v), { enabled });
/** Sessions, the courses taken and the courses that could be added. */
export const useMyEnrolment = () => useOwnQuery(['enrolment'], (v) => api.myEnrolment(v));
/** Active holds on the student's account. */
export const useMyHolds = () => useOwnQuery(['holds'], (v) => api.myHolds(v));
/** The student's issued invoices. */
export const useInvoices = () => useOwnQuery(['invoices'], (v) => api.invoices(v));
/** The student's payment plan, or null. */
export const useMyPaymentPlan = () => useOwnQuery(['plan'], (v) => api.myPaymentPlan(v));
/** The student's payments and refunds. */
export const useMyPayments = () => useOwnQuery(['payments'], (v) => api.myPayments(v));
/** One of the student's invoices. */
export const useInvoice = (id: string) =>
  useOwnQuery(['invoice', id], (v) => api.invoice(id, v), { enabled: Boolean(id) });
/** What to show before paying one invoice (HEF-03). */
export const useCheckoutDisclosure = (invoiceId: string, enabled: boolean) =>
  useOwnQuery(['disclosure', invoiceId], (v) => api.checkoutDisclosure(invoiceId, v), {
    enabled: Boolean(invoiceId) && enabled,
  });
/** How many times the return page asks before it says the payment is still being confirmed. */
export const CHECKOUT_MAX_READS = 30;

/** True while a checkout is waiting for the provider's signed webhook. */
export const checkoutPending = (status: string | undefined): boolean =>
  status === 'open' || status === 'processing';

/**
 * A checkout session after the return from the provider. It asks again while the payment is not
 * posted yet, at most `CHECKOUT_MAX_READS` times, and stops once it is posted, failed or expired.
 */
export const useCheckoutSession = (sessionId: string, everyMs = 1000) =>
  useOwnQuery(['checkout', sessionId], (v) => api.checkoutSession(sessionId, v), {
    enabled: Boolean(sessionId),
    refetchInterval: (data, reads) =>
      checkoutPending(data?.status) && reads < CHECKOUT_MAX_READS ? everyMs : false,
  });
/** The filters of the public catalogue (task 22b); an empty list or text means "any". */
export interface PublicCatalogFilterInput {
  country: string;
  levels: readonly CatalogProgramLevel[];
  subjects: readonly string[];
  modes: readonly CatalogDeliveryMode[];
  q: string;
}

/**
 * The public catalog (tasks 22 and 22b), one keyset page after another, filtered on the server
 * before paging, so a page never hides a match. Public data, the same for everyone, so the key
 * holds no person or tenant, only the filters (in a fixed order).
 */
export function usePublicCatalog(filters: PublicCatalogFilterInput) {
  const levels = [...filters.levels].sort();
  const subjects = [...filters.subjects].sort();
  const modes = [...filters.modes].sort();
  const q = filters.q.trim();
  return useInfiniteQuery({
    queryKey: ['public-catalog', filters.country, levels, subjects, modes, q],
    queryFn: ({ pageParam }) =>
      api.publicCatalog({
        ...(filters.country ? { country: filters.country } : {}),
        ...(levels.length ? { levels } : {}),
        ...(subjects.length ? { subjects } : {}),
        ...(modes.length ? { modes } : {}),
        ...(q ? { q } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}
/** What the catalogue's filters offer: the open markets and the subjects (task 22b). */
export const usePublicCatalogFilters = () =>
  useQuery({
    queryKey: ['public-catalog-filters'],
    queryFn: () => api.publicCatalogFilters(),
    staleTime: 5 * 60_000,
  });
/** One public catalog entry with its programme page details. A 404 is final, so no retry. */
export const usePublicCatalogEntry = (id: string) =>
  useQuery({
    queryKey: ['public-catalog-entry', id],
    queryFn: () => api.publicCatalogEntry(id),
    enabled: Boolean(id),
    retry: false,
  });
/** One course with its lessons and assignments. */
export const useCourse = (id: string) =>
  useTenantQuery(['course', id], () => api.course(id), { enabled: Boolean(id) });
// On a later-phase page outside mock mode (task 43, Decisions 48) the hooks below read the static
// sample content and never call the API; their cache keys start with 'sample', so sample and real
// answers never share a cache entry.
/** AI-marked work waiting for people. */
export function useModerationQueue(enabled = true) {
  const { staticSample } = useLaterPhaseMode();
  return useTenantQuery(
    staticSample ? ['sample', 'moderation'] : ['moderation'],
    (tenantId) =>
      staticSample
        ? Promise.resolve(structuredClone([...SAMPLE_MODERATION]))
        : api.moderationQueue(tenantId),
    { enabled },
  );
}
/** One item of the moderation queue. */
export function useModerationItem(id: string) {
  const { staticSample } = useLaterPhaseMode();
  return useTenantQuery(
    staticSample ? ['sample', 'moderation', id] : ['moderation', id],
    async (tenantId) =>
      staticSample
        ? (sampleModerationItem(id) ?? sampleNotFound())
        : api.moderationItem(id, tenantId),
  );
}
/** A lesson's transcript and position. */
export const useLessonContent = (id: string) =>
  useTenantQuery(['lesson', id], () => api.lessonContent(id));
/** The person's notifications. */
export const useNotifications = (enabled = true) =>
  useTenantQuery(['notifications'], () => api.notifications(), { enabled });
/** The unread number on the top bar. */
export const useUnreadCount = (enabled: boolean) =>
  useTenantQuery(['notifications'], () => api.notifications(), {
    enabled,
    select: (list) => list.filter((n) => n.unread).length,
  });
/** Classes, deadlines and exams. */
export const useEvents = (enabled = true) =>
  useTenantQuery(['events'], () => api.events(), { enabled });
/** One appeal with its evidence. */
export function useAppeal(id: string) {
  const { staticSample } = useLaterPhaseMode();
  return useTenantQuery(
    staticSample ? ['sample', 'appeal', id] : ['appeal', id],
    async (tenantId) => {
      if (!staticSample) return api.appeal(id, tenantId);
      const row = SAMPLE_APPEALS.find((r) => r.id === id);
      const detail = SAMPLE_APPEAL_DETAILS[id];
      return row && detail ? structuredClone({ row, detail }) : sampleNotFound();
    },
    { enabled: Boolean(id) },
  );
}
/** A list screen's rows, each with the actions this person may take. */
export function useRows(resource: string, enabled = true) {
  const viewer = useViewer();
  const { staticSample } = useLaterPhaseMode();
  return useQuery({
    queryKey: [staticSample ? 'sample-rows' : 'rows', resource, viewer.tenantId],
    queryFn: () =>
      staticSample ? Promise.resolve(sampleRows(resource)) : api.rows(resource, viewer),
    enabled,
  });
}
/** The choices a form field offers. */
export const useOptions = (source: string | undefined) =>
  useTenantQuery(['options', source], (tenantId) => api.options(source ?? '', tenantId), {
    enabled: Boolean(source),
  });
/** Numbers for the staff home. */
export const useStaffSummary = (enabled = true) =>
  useTenantQuery(['staff-summary'], (tenantId) => api.staffSummary(tenantId), { enabled });
/** Numbers for the headquarters overview. */
export const useHqSummary = (enabled = true) =>
  useTenantQuery(['hq-summary'], (tenantId) => api.hqSummary(tenantId), { enabled });
/** Approved centres, public. */
export const useCentres = () => useQuery({ queryKey: ['centres'], queryFn: () => api.centres() });
/** A live class. */
export const useLiveClass = (courseId: string) =>
  useTenantQuery(['live', courseId], () => api.liveClass(courseId), { retry: false });
/** An exam's questions. */
export const useExam = (id: string) =>
  useTenantQuery(['exam', id], () => api.exam(id), { retry: false });
/** The territory tree under the session's HQ tenant, from the real child lists (FMS-01). */
export const useTerritories = (enabled = true) =>
  useTenantQuery(
    ['territories'],
    async (tenantId) => loadTerritoryTree(api.childTenants, await api.tenantRecord(tenantId)),
    // One load sends up to MAX_REQUESTS reads, so it is kept for five minutes and not reloaded
    // each time the window gets focus.
    { enabled, staleTime: 5 * 60_000, refetchOnWindowFocus: false },
  );

/**
 * A later-phase page's query: outside mock mode it answers the static sample content and never
 * calls the API (task 43, Decisions 23 and 48); in mock mode it calls the mock server. Sample and
 * real answers never share a cache entry.
 */
export function usePhaseQuery<T>(
  key: string,
  live: (viewer: ReturnType<typeof useViewer>) => Promise<T>,
  sample: () => T,
) {
  const viewer = useViewer();
  const { staticSample } = useLaterPhaseMode();
  return useQuery({
    queryKey: [staticSample ? 'sample' : 'phase', key, viewer.tenantId],
    queryFn: () => (staticSample ? Promise.resolve(structuredClone(sample())) : live(viewer)),
    retry: false,
  });
}

/**
 * A franchise query on the session's tenant. The viewer, and with it the tenant, comes only from
 * the session (TEN-01); the tenant id is in the key, so a switch never shows another tenant's rows.
 */
function useFranchiseQuery<T>(
  key: unknown[],
  queryFn: (viewer: Viewer) => Promise<T>,
  options: { enabled?: boolean; retry?: boolean } = {},
) {
  const viewer = useViewer();
  return useQuery({
    queryKey: ['franchise', viewer.tenantId, ...key],
    queryFn: () => queryFn(viewer),
    ...options,
  });
}

/** The franchise dashboard (OPS-01). */
export const useFranchiseDashboard = () =>
  useFranchiseQuery(['dashboard'], (v) => api.franchiseDashboard(v));
/** Sample content of the later-phase parts of the centre portal, loaded only in mock mode. */
export const useFranchiseLaterPhase = (enabled: boolean) =>
  useFranchiseQuery(['later-phase'], (v) => api.franchiseSampleData(v), { enabled });
/** What the add-lead form offers: catalog entries and the consent notice. */
export const useLeadForm = () => useFranchiseQuery(['lead-form'], (v) => api.leadForm(v));
/** The franchise's leads. */
export const useLeads = (enabled = true) =>
  useFranchiseQuery(['leads'], (v) => api.leads(v), { enabled });
/** Applications the franchise handles. */
export const useFranchiseApplications = () =>
  useFranchiseQuery(['applications'], (v) => api.franchiseApplications(v));
/** One application. A 404 is final, so it is not retried. */
export const useFranchiseApplication = (id: string) =>
  useFranchiseQuery(['applications', id], (v) => api.franchiseApplication(v, id), {
    enabled: Boolean(id),
    retry: false,
  });
/** Staff memberships of the franchise, one keyset page after another. */
export function useStaffMemberships() {
  const viewer = useViewer();
  return useInfiniteQuery({
    queryKey: ['franchise', viewer.tenantId, 'memberships'],
    queryFn: ({ pageParam }) => api.staffMemberships(viewer, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}
