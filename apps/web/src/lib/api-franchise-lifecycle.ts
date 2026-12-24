/**
 * Franchise onboarding, lifecycle, renewal, exit, offboarding and applicant
 * franchise application API calls (Milestone 1 tasks 19, 21, 50-52).
 */
import type {
  ActivationReadiness,
  AttachApplicationDocumentRequest,
  CreateFranchiseApplicationRequest,
  CreateRemediationItemRequest,
  CreateTeachOutPlanRequest,
  DecideRemediationItemRequest,
  ExitCase,
  ExitStepResult,
  FranchiseApplication,
  FranchiseRenewal,
  Offboarding,
  OffboardingStepResult,
  Onboarding,
  RenewalDecisionRequest,
  RequestOffboardingExportRequest,
  ReviewSuspensionRequest,
  SubmitRemediationEvidenceRequest,
  TeachOutPlan,
  TenantStatusChange,
  UpdateFranchiseApplicationRequest,
} from '@ivu/contracts';
import type { PilotHttpHelpers } from './api-pilot';
import type { Viewer } from './api';

/** A two-person franchise lifecycle action. */
export type LifecycleAction = 'activate' | 'suspend' | 'reinstate' | 'terminate';

/** Onboarding and teach-out plan calls (task 21). */
export function createOnboardingApi({ http, post, tenantPath, recordId, seg }: PilotHttpHelpers) {
  return {
    franchiseOnboarding: (_v: Viewer, t: string) => {
      void _v;
      return http<Onboarding>(tenantPath(t, '/onboarding'));
    },
    activationReadiness: (_v: Viewer, t: string) => {
      void _v;
      return http<ActivationReadiness>(`/franchises/${seg(t)}/activation-readiness`);
    },
    createTeachOutPlan: (_v: Viewer, t: string, body: CreateTeachOutPlanRequest, key: string) => {
      void _v;
      return post<TeachOutPlan>(tenantPath(t, '/onboarding/teach-out-plans'), key, body);
    },
    approveTeachOutPlan: (
      _v: Viewer,
      t: string,
      id: string,
      body: { rowVersion: number },
      key: string,
    ) => {
      void _v;
      return post<TeachOutPlan>(
        tenantPath(t, `/onboarding/teach-out-plans/${recordId(id)}/approve`),
        key,
        body,
      );
    },
  };
}

/** Two-person lifecycle change calls (task 21). */
export function createLifecycleApi(helpers: PilotHttpHelpers) {
  const { http, post, recordId, seg, route } = helpers;
  return {
    ...createOnboardingApi(helpers),
    requestLifecycleChange: (
      _v: Viewer,
      t: string,
      action: LifecycleAction,
      reasonCode: string,
      key: string,
    ) => {
      void _v;
      return post<TenantStatusChange>(`/franchises/${seg(t)}/${route(action)}`, key, {
        reasonCode,
      });
    },
    readLifecycleChange: (_v: Viewer, t: string, changeId: string) => {
      void _v;
      return http<TenantStatusChange>(`/franchises/${seg(t)}/activate/${recordId(changeId)}`);
    },
    decideLifecycleChange: (
      _v: Viewer,
      t: string,
      action: Exclude<LifecycleAction, 'suspend'>,
      changeId: string,
      decision: 'approve' | 'reject',
      reasonCode: string,
      key: string,
    ) => {
      void _v;
      return post<TenantStatusChange>(
        `/franchises/${seg(t)}/${route(action)}/${recordId(changeId)}/${route(decision)}`,
        key,
        decision === 'reject' ? { reasonCode } : {},
      );
    },
    reviewSuspension: (
      _v: Viewer,
      t: string,
      changeId: string,
      body: ReviewSuspensionRequest,
      key: string,
    ) => {
      void _v;
      return post<TenantStatusChange>(
        `/franchises/${seg(t)}/suspend/${recordId(changeId)}/review`,
        key,
        body,
      );
    },
  };
}

/** Franchise renewal and remediation calls (task 50). */
export function createRenewalApi({ http, post, recordId, seg }: PilotHttpHelpers) {
  return {
    franchiseRenewal: (_v: Viewer, t: string) => {
      void _v;
      return http<FranchiseRenewal>(`/franchises/${seg(t)}/renewal`);
    },
    openRenewalCase: (_v: Viewer, t: string, key: string) => {
      void _v;
      return post<FranchiseRenewal>(`/franchises/${seg(t)}/renewal`, key, {});
    },
    createRemediationItem: (
      _v: Viewer,
      t: string,
      body: CreateRemediationItemRequest,
      key: string,
    ) => {
      void _v;
      return post<FranchiseRenewal>(`/franchises/${seg(t)}/renewal/remediation-items`, key, body);
    },
    submitRemediationEvidence: (
      _v: Viewer,
      t: string,
      itemId: string,
      body: SubmitRemediationEvidenceRequest,
      key: string,
    ) => {
      void _v;
      return post<FranchiseRenewal>(
        `/franchises/${seg(t)}/renewal/remediation-items/${recordId(itemId)}/evidence`,
        key,
        body,
      );
    },
    decideRemediationItem: (
      _v: Viewer,
      t: string,
      itemId: string,
      body: DecideRemediationItemRequest,
      key: string,
    ) => {
      void _v;
      return post<FranchiseRenewal>(
        `/franchises/${seg(t)}/renewal/remediation-items/${recordId(itemId)}/decision`,
        key,
        body,
      );
    },
    decideFranchiseRenewal: (_v: Viewer, t: string, body: RenewalDecisionRequest, key: string) => {
      void _v;
      return post<FranchiseRenewal>(`/franchises/${seg(t)}/renewal/decision`, key, body);
    },
  };
}

/** Franchise exit and offboarding calls (tasks 51-52). */
export function createRenewalExitApi(helpers: PilotHttpHelpers) {
  const { http, post, tenantPath, seg } = helpers;
  return {
    ...createRenewalApi(helpers),
    franchiseExitCase: (_v: Viewer, t: string) => {
      void _v;
      return http<ExitCase>(`/franchises/${seg(t)}/exit-case`);
    },
    runExitStep: (_v: Viewer, t: string, step: 'remove-access' | 'move-students', key: string) => {
      void _v;
      return post<ExitStepResult>(`/franchises/${seg(t)}/exit-case/${step}`, key, {});
    },
    tenantOffboarding: (_v: Viewer, t: string) => {
      void _v;
      return http<Offboarding>(tenantPath(t, '/offboarding'));
    },
    tenantOffboardingForReview: (_v: Viewer, t: string) => {
      void _v;
      return http<Offboarding>(tenantPath(t, '/offboarding/review'));
    },
    runOffboardingStep: (
      _v: Viewer,
      t: string,
      step: 'identities' | 'domains' | 'integrations' | 'local-copies' | 'submit' | 'review',
      key: string,
    ) => {
      void _v;
      return post<OffboardingStepResult | Offboarding>(
        tenantPath(t, `/offboarding/${step}`),
        key,
        {},
      );
    },
    requestOffboardingExport: (
      _v: Viewer,
      t: string,
      body: RequestOffboardingExportRequest,
      key: string,
    ) => {
      void _v;
      return post<Offboarding>(tenantPath(t, '/offboarding/export'), key, body);
    },
  };
}

/** Applicant franchise application routes (task 19). */
export function createApplicantFranchiseApi({ http, post, patch, recordId }: PilotHttpHelpers) {
  return {
    myFranchiseApplications: () => http<FranchiseApplication[]>('/me/franchise-applications'),
    createFranchiseApplication: (body: CreateFranchiseApplicationRequest, key: string) =>
      post<FranchiseApplication>('/franchise-applications', key, body),
    updateFranchiseApplication: (
      id: string,
      body: UpdateFranchiseApplicationRequest,
      key: string,
    ) => patch<FranchiseApplication>(`/me/franchise-applications/${recordId(id)}`, key, body),
    attachFranchiseApplicationDocument: (
      id: string,
      body: AttachApplicationDocumentRequest,
      key: string,
    ) =>
      post<FranchiseApplication>(`/me/franchise-applications/${recordId(id)}/documents`, key, body),
    submitFranchiseApplication: (id: string, key: string) =>
      post<FranchiseApplication>(`/me/franchise-applications/${recordId(id)}/submit`, key, {}),
  };
}
