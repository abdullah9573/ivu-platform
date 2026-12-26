/**
 * The preview backend of the centre finance reads: invented invoices with clearly fake numbers.
 * Like the real API it takes the tenant only from the session and checks the code (403).
 * Never part of a production build.
 */
import type { InvoiceSummary } from '@ivu/contracts';
import type { Api } from '@/lib/api';
import { ApiError, FRIENDLY } from '@/lib/errors';

const delay = <T>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms));

const invoice = (
  n: number,
  status: InvoiceSummary['status'],
  tenantId: string,
): InvoiceSummary => ({
  id: `00000000-0000-4000-8000-0000000007${String(n).padStart(2, '0')}`,
  tenantId,
  invoiceNumber: status === 'draft' ? null : `EX-INV-${String(n).padStart(4, '0')}`,
  status,
  studentPersonId: '00000000-0000-4000-8000-000000000799',
  depositConditionId: null,
  feeTenantId: tenantId,
  feeScheduleVersionId: '00000000-0000-4000-8000-000000000798',
  currency: 'XAA',
  installmentPlanId: null,
  dueOn: status === 'draft' ? null : '2027-01-31',
  issuedOn: status === 'draft' ? null : '2027-01-01',
  issuedAt: status === 'draft' ? null : '2027-01-01T09:00:00.000Z',
  taxRounding: null,
  journalEntryId: null,
  programEnrollmentId: null,
  award: null,
  subtotalMinor: '100000',
  taxMinor: '0',
  totalMinor: '100000',
  creditedMinor: '0',
  createdAt: '2026-12-20T09:00:00.000Z',
});

/** The centre finance reads of the preview server. */
export const centreFinanceMockApi: Pick<Api, 'centreInvoices'> = {
  centreInvoices: async (viewer) => {
    if (!viewer.tenantId) throw new ApiError(404, 'We could not find this.');
    if (!viewer.permissions.includes('finance.invoice.read'))
      throw new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
    return delay({
      items: [invoice(1, 'issued', viewer.tenantId), invoice(2, 'draft', viewer.tenantId)],
      nextCursor: null,
    });
  },
};
