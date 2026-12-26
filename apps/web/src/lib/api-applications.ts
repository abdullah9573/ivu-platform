/**
 * Centre portal application review on real routes (screen plan FE-5b, CEN-04; Milestone 1 tasks
 * 24, 26, 27) and the tenant file upload shared by every staff form that attaches evidence
 * (task 6). Every call is on the session's tenant (`tenantOf`), which the API checks against the
 * caller's membership (TEN-01). Request and response types come from `@ivu/contracts` only.
 */
import type {
  CreateFileUploadRequest,
  DecideApplicationRequest,
  DecideOfferConditionRequest,
  EligibilityView,
  FileDownload,
  FileRecord,
  FileUpload,
  IssueOfferRequest,
  RecordEligibilityCheckRequest,
  RequestConditionWaiverRequest,
  RequestEligibilityExceptionRequest,
  StaffApplication,
  StaffApplicationPage,
  StaffOffersView,
  WithdrawOfferRequest,
} from '@ivu/contracts';
import type { Viewer } from './api';
import type { CentreHelpers } from './api-centre';

/** The path of one application of the session's tenant. */
const appPath =
  ({ recordId, tenantOf }: Pick<CentreHelpers, 'recordId' | 'tenantOf'>) =>
  (viewer: Viewer, id: string, path = '') =>
    `/tenants/${tenantOf(viewer)}/applications/${recordId(id)}${path}`;

/** Reads and eligibility commands of the review. */
function createReviewApi(helpers: CentreHelpers) {
  const { http, post, recordId, tenantOf } = helpers;
  const app = appPath(helpers);
  return {
    /** The submitted applications this tenant handles, newest first (keyset pages). */
    tenantApplications: (viewer: Viewer, cursor?: string) =>
      http<StaffApplicationPage>(
        `/tenants/${tenantOf(viewer)}/applications${
          cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
        }`,
      ),
    /** One application this tenant handles; another tenant's answers 404. */
    tenantApplication: (viewer: Viewer, id: string) => http<StaffApplication>(app(viewer, id)),
    /** The eligibility rule, findings, decisions and the commands allowed now. */
    applicationEligibility: (viewer: Viewer, id: string) =>
      http<EligibilityView>(app(viewer, id, '/eligibility')),
    /** Records one finding of the rule's check (CMS-ADM-03). */
    recordEligibilityCheck: (
      viewer: Viewer,
      id: string,
      body: RecordEligibilityCheckRequest,
      key: string,
    ) => post<EligibilityView>(app(viewer, id, '/eligibility/checks'), key, body),
    /** Runs the rule once every check has a finding; the rule decides, never the screen. */
    evaluateEligibility: (viewer: Viewer, id: string, key: string) =>
      post<EligibilityView>(app(viewer, id, '/eligibility/evaluate'), key, {}),
    /** Asks the HQ admissions officers for an exception after the rule said not eligible. */
    requestEligibilityException: (
      viewer: Viewer,
      id: string,
      body: RequestEligibilityExceptionRequest,
      key: string,
    ) => post<EligibilityView>(app(viewer, id, '/eligibility/exception-request'), key, body),
    /** A short-lived, audited download of one academic document. */
    applicationDocumentDownload: (viewer: Viewer, id: string, documentId: string) =>
      http<FileDownload>(app(viewer, id, `/documents/${recordId(documentId)}/download`)),
  };
}

/** Decision and offer commands of the review. */
function createOffersApi(helpers: CentreHelpers) {
  const { http, post, recordId } = helpers;
  const app = appPath(helpers);
  return {
    /** The decisions, offers, conditions and waiver requests, with the commands allowed now. */
    applicationOffers: (viewer: Viewer, id: string) =>
      http<StaffOffersView>(app(viewer, id, '/offers')),
    /** Starts the review, puts on the waiting list or rejects, with a reason code. */
    decideApplication: (viewer: Viewer, id: string, body: DecideApplicationRequest, key: string) =>
      post<StaffOffersView>(app(viewer, id, '/decisions'), key, body),
    /** Issues an offer to a rule-eligible applicant whose identity is confirmed. */
    issueOffer: (viewer: Viewer, id: string, body: IssueOfferRequest, key: string) =>
      post<StaffOffersView>(app(viewer, id, '/offers'), key, body),
    /** Withdraws an issued offer with a reason code. */
    withdrawOffer: (
      viewer: Viewer,
      id: string,
      offerId: string,
      body: WithdrawOfferRequest,
      key: string,
    ) =>
      post<StaffOffersView>(app(viewer, id, `/offers/${recordId(offerId)}/withdrawal`), key, body),
    /** Finds one pending offer condition met or failed. */
    decideOfferCondition: (
      viewer: Viewer,
      id: string,
      target: { offerId: string; conditionId: string },
      body: DecideOfferConditionRequest,
      key: string,
    ) =>
      post<StaffOffersView>(
        app(
          viewer,
          id,
          `/offers/${recordId(target.offerId)}/conditions/${recordId(target.conditionId)}/decision`,
        ),
        key,
        body,
      ),
    /** Asks HQ to waive one pending offer condition; two HQ officers decide. */
    requestConditionWaiver: (
      viewer: Viewer,
      id: string,
      target: { offerId: string; conditionId: string },
      body: RequestConditionWaiverRequest,
      key: string,
    ) =>
      post<StaffOffersView>(
        app(
          viewer,
          id,
          `/offers/${recordId(target.offerId)}/conditions/${recordId(target.conditionId)}/waiver-requests`,
        ),
        key,
        body,
      ),
  };
}

/** Tenant file uploads (task 6), shared by every staff form that attaches evidence. */
function createFilesApi({ http, post, recordId, tenantOf }: CentreHelpers) {
  return {
    /** Starts a tenant file upload: the file record and its presigned POST (task 6). */
    createTenantFile: (viewer: Viewer, body: CreateFileUploadRequest, key: string) =>
      post<FileUpload>(`/tenants/${tenantOf(viewer)}/files`, key, body),
    /** Tells the API the bytes are in storage; the malware scan runs next. */
    completeTenantFile: (viewer: Viewer, fileId: string, key: string) =>
      post<FileRecord>(`/tenants/${tenantOf(viewer)}/files/${recordId(fileId)}/complete`, key),
    /** One tenant file: its status after the scan. */
    tenantFile: (viewer: Viewer, fileId: string) =>
      http<FileRecord>(`/tenants/${tenantOf(viewer)}/files/${recordId(fileId)}`),
  };
}

/** Creates the FE-5b calls: application review and tenant file uploads. */
export function createApplicationsApi(helpers: CentreHelpers) {
  return { ...createReviewApi(helpers), ...createOffersApi(helpers), ...createFilesApi(helpers) };
}
