/**
 * Centre portal operations on real routes (screen plan FE-5): student transfers (CEN-06), staff
 * checks (CEN-09), revoking an invitation (CEN-05) and the receipt of a safeguarding report
 * (SAF-01). Every call is on the session's tenant (`tenantOf`), which the API checks against the
 * caller's membership (TEN-01). Request and response types come from `@ivu/contracts` only.
 */
import type {
  Invitation,
  RecordStaffCheckRequest,
  SafeguardingReportReceipt,
  StaffCheckList,
  TenantTransfer,
  TenantTransferList,
  TransferCommentCode,
  TransferDeclineReason,
} from '@ivu/contracts';
import type { Viewer } from './api';
import type { PilotHttpHelpers } from './api-pilot';

/** What the centre calls need besides the shared HTTP helpers. */
export interface CentreHelpers extends Pick<PilotHttpHelpers, 'http' | 'post' | 'recordId'> {
  /** The session's tenant id, refused when none is chosen. */
  tenantOf: (viewer: Viewer) => string;
}

type V = Viewer;
/** Body of the decline route (DeclineTransferRequestSchema). */
type DeclineTransferRequest = { reasonCode: TransferDeclineReason };
/** Body of the comment route (CommentOnTransferRequestSchema). */
type CommentOnTransferRequest = { commentCode: TransferCommentCode };

/** Creates the FE-5 centre portal calls. */
export function createCentreApi({ http, post, recordId, tenantOf }: CentreHelpers) {
  const under = (viewer: V, path: string) => `/tenants/${tenantOf(viewer)}${path}`;
  return {
    /** The franchise's incoming and outgoing transfers (`sis.transfer.accept`). */
    tenantTransfers: (viewer: V) => http<TenantTransferList>(under(viewer, '/transfers')),
    /** Accepts an incoming transfer; headquarters gives the final approval. */
    acceptTransfer: (viewer: V, transferId: string, key: string) =>
      post<TenantTransfer>(under(viewer, `/transfers/${recordId(transferId)}/acceptance`), key),
    /** Declines an incoming transfer with a reason code. */
    declineTransfer: (viewer: V, transferId: string, body: DeclineTransferRequest, key: string) =>
      post<TenantTransfer>(under(viewer, `/transfers/${recordId(transferId)}/decline`), key, body),
    /** Comments once on an outgoing transfer before its deadline; never refuses it. */
    commentOnTransfer: (
      viewer: V,
      transferId: string,
      body: CommentOnTransferRequest,
      key: string,
    ) =>
      post<TenantTransfer>(under(viewer, `/transfers/${recordId(transferId)}/comment`), key, body),
    /** The tenant's staff checks, newest first (`core.membership.manage`). */
    staffChecks: (viewer: V) => http<StaffCheckList>(under(viewer, '/staff-checks')),
    /** Records a training, background check or certification; answers the whole list. */
    recordStaffCheck: (viewer: V, body: RecordStaffCheckRequest, key: string) =>
      post<StaffCheckList>(under(viewer, '/staff-checks'), key, body),
    /** Revokes a pending invitation of the tenant (`core.membership.manage`). */
    revokeInvitation: (viewer: V, invitationId: string, key: string) =>
      post<Invitation>(under(viewer, `/invitations/${recordId(invitationId)}/revoke`), key),
    /** The reporter's own safeguarding report: its status only (there is no list route). */
    safeguardingReport: (viewer: V, reportId: string) =>
      http<SafeguardingReportReceipt>(under(viewer, `/safeguarding-reports/${recordId(reportId)}`)),
  };
}
