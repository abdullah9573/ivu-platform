/**
 * Invented records of the centre portal operations (screen plan FE-5): transfers and staff
 * checks of the preview franchise. Shapes are the contract types; every person is fake.
 */
import type { StaffCheck, TenantTransfer } from '@ivu/contracts';
import { TENANT_A } from './franchise-data';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** A stored transfer: what the API returns, plus the franchise it belongs to. */
export interface StoredTransfer extends TenantTransfer {
  tenantId: string;
  /** Server-only: who asked, who answered and who commented (separation of duties). */
  requestedBy: string;
  acceptedBy: string | null;
  senderCommentedBy: string | null;
}

const transfer = (n: number, over: Partial<StoredTransfer>): StoredTransfer => ({
  id: id(7000 + n),
  tenantId: TENANT_A,
  direction: 'incoming',
  studentId: id(7100 + n),
  programEnrollmentId: id(7200 + n),
  programVersionId: id(7300),
  status: 'requested',
  requestedAt: '2026-12-20T09:00:00Z',
  commentDeadline: '2027-01-05T17:00:00Z',
  senderCommentCode: null,
  effectiveAt: null,
  rowVersion: 1,
  requestedBy: 'p-staff',
  acceptedBy: null,
  senderCommentedBy: null,
  ...over,
});

/** Transfers of the preview franchise: two incoming, one outgoing, one decided. */
export const transfers: StoredTransfer[] = [
  transfer(1, {}),
  // The preview franchise owner asked for this one, so they may not answer it.
  transfer(2, { requestedAt: '2026-12-21T10:00:00Z', requestedBy: 'p-franchise' }),
  transfer(3, { direction: 'outgoing' }),
  transfer(4, {
    status: 'completed',
    requestedAt: '2026-11-02T09:00:00Z',
    commentDeadline: '2026-11-16T17:00:00Z',
    effectiveAt: '2026-12-01T00:00:00Z',
    rowVersion: 3,
  }),
];

/** A stored staff check: what the API returns, plus its tenant. */
export interface StoredStaffCheck extends StaffCheck {
  tenantId: string;
}

/** Staff checks of the preview franchise (memberships from franchise-data). */
export const staffChecks: StoredStaffCheck[] = [
  {
    id: id(7501),
    tenantId: TENANT_A,
    membershipId: '00000000-0000-4000-8000-000000000102',
    kind: 'background_check',
    outcome: 'passed',
    checkedOn: '2026-10-01',
    expiresOn: '2029-10-01',
    evidenceFileId: null,
    reasonCode: null,
    recordedBy: 'p-franchise',
    recordedAt: '2026-10-01T09:00:00Z',
    current: true,
  },
];
