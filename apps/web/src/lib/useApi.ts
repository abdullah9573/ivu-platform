import { useQuery } from '@tanstack/react-query';
import { useViewer } from '@/features/auth/useViewer';
import { api } from './api';

/** A query whose cache belongs to one tenant, so a switch never shows another tenant's data. */
function useTenantQuery<T, S = T>(
  key: unknown[],
  queryFn: () => Promise<T>,
  options: { enabled?: boolean; retry?: boolean; select?: (data: T) => S } = {},
) {
  const { tenantId } = useViewer();
  return useQuery({ queryKey: [...key, tenantId], queryFn, ...options });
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
  useTenantQuery(['moderation'], () => api.moderationQueue(), { enabled });
/** One item of the moderation queue. */
export const useModerationItem = (id: string) =>
  useTenantQuery(['moderation', id], () => api.moderationItem(id));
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
  useTenantQuery(['appeal', id], () => api.appeal(id), { enabled: Boolean(id) });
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
  useTenantQuery(['options', source], () => api.options(source ?? ''), {
    enabled: Boolean(source),
  });
/** Numbers for the staff home. */
export const useStaffSummary = (enabled = true) =>
  useTenantQuery(['staff-summary'], () => api.staffSummary(), { enabled });
/** Numbers for the franchise dashboard. */
export const useFranchiseSummary = () =>
  useTenantQuery(['franchise-summary'], () => api.franchiseSummary());
/** Numbers for the headquarters overview. */
export const useHqSummary = () => useTenantQuery(['hq-summary'], () => api.hqSummary());
/** Approved centres, public. */
export const useCentres = () => useQuery({ queryKey: ['centres'], queryFn: () => api.centres() });
/** The signed-in applicant's application. */
export const useApplicationStatus = (reference: string) =>
  useQuery({
    queryKey: ['application-status', reference],
    queryFn: () => api.applicationStatus(reference),
    enabled: Boolean(reference),
    retry: false,
  });
/** An offer made to the signed-in applicant. */
export const useOffer = (reference: string) =>
  useQuery({ queryKey: ['offer', reference], queryFn: () => api.offer(reference) });
/** A live class. */
export const useLiveClass = (courseId: string) =>
  useTenantQuery(['live', courseId], () => api.liveClass(courseId), { retry: false });
/** An exam's questions. */
export const useExam = (id: string) =>
  useTenantQuery(['exam', id], () => api.exam(id), { retry: false });
/** A franchise application or contract. */
export const useDetail = (kind: 'application' | 'contract', id: string) =>
  useTenantQuery([kind, id], () => api.detail(kind, id), { retry: false });
/** The territory tree. */
export const useTerritories = () => useTenantQuery(['territories'], () => api.territories());
