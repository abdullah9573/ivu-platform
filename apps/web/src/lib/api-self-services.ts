/**
 * A student's or applicant's own requests on the real self routes (click-through pass 2026-12-26;
 * CMS-SVC-02, OPS-09, CMS-SIS-03): help tickets (`/v1/me/tickets`), a safeguarding report
 * (`/v1/me/safeguarding-reports`), an enrolment letter's download link and the student's own
 * course changes. The person comes from the token and no tenant travels (Decisions 17); anything
 * not the caller's own answers 404. The viewer is in each signature for the preview server only,
 * which checks the codes and scopes its data to the person as the API does. Letters are listed and
 * asked for through `ownEnrolmentLetters` and `requestOwnEnrolmentLetter` (`api-services.ts`).
 * Types come from `@ivu/contracts` only.
 */
import type {
  CreateSafeguardingReportRequest,
  CreateSelfPrivacyRequestRequest,
  ExportLink,
  LetterDownload,
  MyTicketDetail,
  MyTicketPage,
  OpenTicketRequest,
  SelfPrivacyRequest,
  SelfPrivacyRequestPage,
  SafeguardingReportReceipt,
  StudentRegistration,
  TicketMessageCreated,
} from '@ivu/contracts';
import type { Viewer } from './api';
import type { PilotHttpHelpers } from './api-pilot';

type V = Viewer;

/** Creates the self-service calls. */
export function createSelfServicesApi({
  http,
  post,
  recordId,
}: Pick<PilotHttpHelpers, 'http' | 'post' | 'recordId'>) {
  const ticket = (id: string) => `/me/tickets/${recordId(id)}`;
  return {
    /** The caller's own tickets, newest first (one page of 50). */
    myTickets: (viewer: V) => {
      void viewer;
      return http<MyTicketPage>('/me/tickets?limit=50');
    },
    /** One own ticket with its messages. */
    myTicket: (_v: V, id: string) => http<MyTicketDetail>(ticket(id)),
    /** Opens a ticket; the server routes it to the right team and starts its timers. */
    openTicket: (_v: V, body: OpenTicketRequest, key: string) =>
      post<MyTicketDetail>('/me/tickets', key, body),
    /** Adds a message to one of the caller's own open tickets. */
    addTicketMessage: (_v: V, id: string, text: string, key: string) =>
      post<TicketMessageCreated>(`${ticket(id)}/messages`, key, { text }),
    /** Withdraws one of the caller's own open tickets, with the row version read. */
    withdrawTicket: (_v: V, id: string, rowVersion: number, key: string) =>
      post<MyTicketDetail>(`${ticket(id)}/withdrawal`, key, { rowVersion }),
    /** Reports a safeguarding concern; the reporter sees its status only, never the case. */
    reportConcern: (_v: V, body: CreateSafeguardingReportRequest, key: string) =>
      post<SafeguardingReportReceipt>('/me/safeguarding-reports', key, body),
    /** A short-lived link to one of the student's own issued letters. */
    letterLink: (_v: V, id: string) =>
      http<LetterDownload>(`/students/me/enrolment-letters/${recordId(id)}/download`),
    /** The person's own privacy requests (SEC-08), newest first. */
    myPrivacyRequests: (viewer: V) => {
      void viewer;
      return http<SelfPrivacyRequestPage>('/me/privacy-requests?limit=50');
    },
    /** Asks for a copy, a correction or an erasure of the person's own data. */
    askPrivacy: (_v: V, body: CreateSelfPrivacyRequestRequest, key: string) =>
      post<SelfPrivacyRequest>('/me/privacy-requests', key, body),
    /** A five-minute, single-use link to the person's own released export. */
    exportLink: (_v: V, id: string, key: string) =>
      post<ExportLink>(`/me/privacy-requests/${recordId(id)}/export-link`, key),
    /** The student's own registration: course enrollments, waitlist places and holds. */
    myRegistration: (viewer: V) => {
      void viewer;
      return http<StudentRegistration>('/students/me/registration');
    },
    /**
     * Drops (before the drop deadline) or withdraws from (after it) one own course. The route
     * takes no body; the server refuses the step the date does not allow, and answers the
     * registration as it now stands.
     */
    changeMyCourse: (_v: V, id: string, step: 'drop' | 'withdrawal', key: string) =>
      post<StudentRegistration>(`/students/me/course-enrollments/${recordId(id)}/${step}`, key),
  };
}
