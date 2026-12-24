/**
 * Security, privacy, safeguarding, equivalence, enrolment letters and
 * notification API calls (Milestone 1 tasks 45, 46, 56-59).
 */
import type {
  BreakGlassReview,
  BreakGlassReviewPage,
  CreateSafeguardingReportRequest,
  CreditTransferPage,
  CreditTransferSummary,
  DataExport,
  DataExportPage,
  DecideCreditTransferRequest,
  GrantSafeguardingCaseRequest,
  InAppNotificationPage,
  LegalHold,
  LegalHoldPage,
  LetterQueuePage,
  MarkAllReadRequest,
  NotificationPreferences,
  OwnLetter,
  OwnLetterList,
  PlaceLegalHoldRequest,
  PrivacyRequest,
  PrivacyRequestPage,
  RecordBreakGlassReviewRequest,
  RegistrarLetter,
  RejectLetterRequest,
  RequestLegalHoldReleaseRequest,
  RequestLetterRequest,
  RevokeLetterRequest,
  SafeguardingAssignmentPage,
  SafeguardingCaseDetail,
  SafeguardingCaseGrant,
  SafeguardingCasePage,
  SafeguardingEligibleOfficers,
  SafeguardingOutcome,
  SafeguardingReportReceipt,
  UnreadCount,
  UpdateNotificationPreferencesRequest,
} from '@ivu/contracts';
import type { PilotHttpHelpers } from './api-pilot';
import type { Viewer } from './api';

type PrivacyStep =
  | 'intake-approval'
  | 'verify-identity'
  | 'export'
  | 'approve-export'
  | 'erasure-plan'
  | 'approve-erasure'
  | 'reject';

/** Privacy requests, legal holds, break-glass and data exports (tasks 46 and 57). */
export function createPrivacySecurityApi({ http, post, recordId, route }: PilotHttpHelpers) {
  return {
    privacyRequests: (_v: Viewer) => {
      void _v;
      return http<PrivacyRequestPage>('/privacy-requests');
    },
    privacyRequestStep: (
      _v: Viewer,
      id: string,
      step: PrivacyStep,
      body: Record<string, unknown>,
      key: string,
    ) => {
      void _v;
      return post<PrivacyRequest>(`/privacy-requests/${recordId(id)}/${step}`, key, body);
    },
    legalHolds: (_v: Viewer) => {
      void _v;
      return http<LegalHoldPage>('/legal-holds');
    },
    placeLegalHold: (_v: Viewer, body: PlaceLegalHoldRequest, key: string) => {
      void _v;
      return post<LegalHold>('/legal-holds', key, body);
    },
    requestLegalHoldRelease: (
      _v: Viewer,
      holdId: string,
      body: RequestLegalHoldReleaseRequest,
      key: string,
    ) => {
      void _v;
      return post<LegalHold>(`/legal-holds/${recordId(holdId)}/release-request`, key, body);
    },
    releaseLegalHold: (_v: Viewer, holdId: string, key: string) => {
      void _v;
      return post<LegalHold>(`/legal-holds/${recordId(holdId)}/release`, key, {});
    },
    breakGlassReviews: (_v: Viewer) => {
      void _v;
      return http<BreakGlassReviewPage>('/break-glass-reviews');
    },
    recordBreakGlassReview: (
      _v: Viewer,
      id: string,
      body: RecordBreakGlassReviewRequest,
      key: string,
    ) => {
      void _v;
      return post<BreakGlassReview>(`/break-glass-reviews/${recordId(id)}/record`, key, body);
    },
    dataExports: (_v: Viewer) => {
      void _v;
      return http<DataExportPage>('/data-exports');
    },
    decideDataExport: (_v: Viewer, id: string, decision: 'approve' | 'reject', key: string) => {
      void _v;
      return post<DataExport>(`/data-exports/${recordId(id)}/${route(decision)}`, key, {});
    },
  };
}

/** Safeguarding officer cases, routing queue and reporting (task 45). */
export function createSafeguardingApi({ http, post, tenantPath, recordId }: PilotHttpHelpers) {
  return {
    safeguardingCases: (_v: Viewer) => {
      void _v;
      return http<SafeguardingCasePage>('/safeguarding-cases');
    },
    safeguardingCaseDetail: (_v: Viewer, caseId: string) => {
      void _v;
      return http<SafeguardingCaseDetail>(`/safeguarding-cases/${recordId(caseId)}`);
    },
    closeSafeguardingCase: (
      _v: Viewer,
      caseId: string,
      body: { outcome: SafeguardingOutcome; rowVersion: number },
      key: string,
    ) => {
      void _v;
      return post<SafeguardingCaseDetail>(
        `/safeguarding-cases/${recordId(caseId)}/closure`,
        key,
        body,
      );
    },
    safeguardingAssignments: (_v: Viewer) => {
      void _v;
      return http<SafeguardingAssignmentPage>('/safeguarding-case-assignments');
    },
    safeguardingEligibleOfficers: (_v: Viewer, caseId: string) => {
      void _v;
      return http<SafeguardingEligibleOfficers>(
        `/safeguarding-case-assignments/${recordId(caseId)}/eligible-officers`,
      );
    },
    assignSafeguardingCase: (
      _v: Viewer,
      caseId: string,
      body: GrantSafeguardingCaseRequest,
      key: string,
    ) => {
      void _v;
      return post<SafeguardingCaseGrant>(
        `/safeguarding-case-assignments/${recordId(caseId)}/grants`,
        key,
        body,
      );
    },
    createSafeguardingReport: (
      _v: Viewer,
      t: string,
      body: CreateSafeguardingReportRequest,
      key: string,
    ) => {
      void _v;
      return post<SafeguardingReportReceipt>(tenantPath(t, '/safeguarding-reports'), key, body);
    },
  };
}

/** Credit transfer and enrolment letters (tasks 56 and 58). */
export function createAcademicApi({ http, post, recordId }: PilotHttpHelpers) {
  return {
    creditTransferQueue: (_v: Viewer) => {
      void _v;
      return http<CreditTransferPage>('/credit-transfer-requests');
    },
    decideCreditTransfer: (
      _v: Viewer,
      id: string,
      body: DecideCreditTransferRequest,
      key: string,
    ) => {
      void _v;
      return post<CreditTransferSummary>(
        `/credit-transfer-requests/${recordId(id)}/decision`,
        key,
        body,
      );
    },
    enrolmentLetters: (_v: Viewer) => {
      void _v;
      return http<LetterQueuePage>('/enrolment-letters');
    },
    approveEnrolmentLetter: (_v: Viewer, id: string, rowVersion: number, key: string) => {
      void _v;
      return post<RegistrarLetter>(`/enrolment-letters/${recordId(id)}/approve`, key, {
        rowVersion,
      });
    },
    rejectEnrolmentLetter: (
      _v: Viewer,
      id: string,
      rowVersion: number,
      reason: RejectLetterRequest['reason'],
      key: string,
    ) => {
      void _v;
      return post<RegistrarLetter>(`/enrolment-letters/${recordId(id)}/reject`, key, {
        rowVersion,
        reason,
      });
    },
    revokeEnrolmentLetter: (
      _v: Viewer,
      id: string,
      rowVersion: number,
      reason: RevokeLetterRequest['reason'],
      key: string,
    ) => {
      void _v;
      return post<RegistrarLetter>(`/enrolment-letters/${recordId(id)}/revoke`, key, {
        rowVersion,
        reason,
      });
    },
    ownEnrolmentLetters: () => http<OwnLetterList>('/students/me/enrolment-letters'),
    requestOwnEnrolmentLetter: (body: RequestLetterRequest, key: string) =>
      post<OwnLetter>('/students/me/enrolment-letters', key, body),
  };
}

/** In-app notifications and preferences (task 59). */
export function createNotificationsApi({ http, post, recordId, seg }: PilotHttpHelpers) {
  return {
    inAppNotifications: (cursor?: string) =>
      http<InAppNotificationPage>(`/me/notifications${cursor ? `?cursor=${seg(cursor)}` : ''}`),
    unreadNotificationCount: () => http<UnreadCount>('/me/notifications/unread-count'),
    markNotificationRead: (id: string, key: string) =>
      post<UnreadCount>(`/me/notifications/${recordId(id)}/read`, key, {}),
    markAllNotificationsRead: (body: MarkAllReadRequest, key: string) =>
      post<UnreadCount>('/me/notifications/read-all', key, body),
    notificationPreferences: () => http<NotificationPreferences>('/me/notification-preferences'),
    updateNotificationPreferences: (body: UpdateNotificationPreferencesRequest, key: string) =>
      http<NotificationPreferences>('/me/notification-preferences', {
        method: 'PUT',
        headers: { 'Idempotency-Key': key },
        body: JSON.stringify(body),
      }),
  };
}

/** Combined academic and notification API calls (tasks 56, 58 and 59). */
export function createAcademicNoticeApi(helpers: PilotHttpHelpers) {
  return {
    ...createAcademicApi(helpers),
    ...createNotificationsApi(helpers),
  };
}
