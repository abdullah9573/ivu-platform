import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useViewer } from '@/features/auth/useViewer';
import { api, type Viewer } from './api';

/** A query whose cache belongs to one tenant, so a switch never shows another tenant's data. */
function useTenantQuery<T, S = T>(
  key: unknown[],
  queryFn: (tenantId: string) => Promise<T>,
  options: { enabled?: boolean; retry?: boolean; select?: (data: T) => S } = {},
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
/** The student's invoices. */
export const useInvoices = () => useTenantQuery(['invoices'], () => api.invoices());
/** The public programme list. */
export const useProgrammes = () =>
  useQuery({ queryKey: ['programmes'], queryFn: () => api.programmes() });
/** One public programme. */
export const useProgramme = (id: string) =>
  useQuery({ queryKey: ['programme', id], queryFn: () => api.programme(id) });
/** One course with its lessons and assignments. */
export const useCourse = (id: string) =>
  useTenantQuery(['course', id], () => api.course(id), { enabled: Boolean(id) });
/** AI-marked work waiting for people. */
export const useModerationQueue = (enabled = true) =>
  useTenantQuery(['moderation'], (tenantId) => api.moderationQueue(tenantId), { enabled });
/** One item of the moderation queue. */
export const useModerationItem = (id: string) =>
  useTenantQuery(['moderation', id], (tenantId) => api.moderationItem(id, tenantId));
/** A lesson's transcript and position. */
export const useLessonContent = (id: string) =>
  useTenantQuery(['lesson', id], () => api.lessonContent(id));
/** The person's notifications. */
export const useNotifications = () => useTenantQuery(['notifications'], () => api.notifications());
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
export const useAppeal = (id: string) =>
  useTenantQuery(['appeal', id], (tenantId) => api.appeal(id, tenantId), {
    enabled: Boolean(id),
  });
/** A list screen's rows, each with the actions this person may take. */
export function useRows(resource: string) {
  const viewer = useViewer();
  return useQuery({
    queryKey: ['rows', resource, viewer.tenantId],
    queryFn: () => api.rows(resource, viewer),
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
export const useHqSummary = () =>
  useTenantQuery(['hq-summary'], (tenantId) => api.hqSummary(tenantId));
/** Approved centres, public. */
export const useCentres = () => useQuery({ queryKey: ['centres'], queryFn: () => api.centres() });
/** A live class. */
export const useLiveClass = (courseId: string) =>
  useTenantQuery(['live', courseId], () => api.liveClass(courseId), { retry: false });
/** An exam's questions. */
export const useExam = (id: string) =>
  useTenantQuery(['exam', id], () => api.exam(id), { retry: false });
/** A franchise application or contract. */
export const useDetail = (kind: 'application' | 'contract', id: string) =>
  useTenantQuery([kind, id], (tenantId) => api.detail(kind, id, tenantId), { retry: false });
/** The territory tree. */
export const useTerritories = () =>
  useTenantQuery(['territories'], (tenantId) => api.territories(tenantId));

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
export const useLeads = () => useFranchiseQuery(['leads'], (v) => api.leads(v));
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
