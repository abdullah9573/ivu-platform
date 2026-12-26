'use client';

import type { InvoiceSummary } from '@ivu/contracts';
import { useQuery } from '@tanstack/react-query';
import { Banner, DataTable, EmptyState, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { formatDate, formatMinor } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { PageHead } from './ui';

type Row = InvoiceSummary & Record<string, unknown>;

const STATUS: Record<InvoiceSummary['status'], [string, 'neutral' | 'success']> = {
  draft: ['Draft', 'neutral'],
  issued: ['Issued', 'success'],
  cancelled: ['Cancelled', 'neutral'],
};

/** The cache key of the franchise's invoices; it holds the session's tenant (TEN-01). */
export const centreInvoicesKey = (tenantId: string) => ['franchise', tenantId, 'invoices'];

/**
 * Fees and invoices of the centre portal (live-test fix 2026-12-26; CMS-FIN-01): the franchise's
 * invoices from the real list (`finance.invoice.read`), read only. It is the finance officer's way
 * into the portal: the 07 menu design has no finance item, and royalty statements and settlements
 * (CEN-13, M2-46) come later, which the page says. The list shows no student: an invoice carries
 * only an opaque person id (loaded, never shown), never a name.
 */
export function CentreFinancePage() {
  const viewer = useViewer();
  const q = useQuery({
    queryKey: centreInvoicesKey(viewer.tenantId),
    queryFn: () => api.centreInvoices(viewer),
    retry: false,
  });
  return (
    <>
      <PageHead
        title="Fees and invoices"
        sub="Invoices issued from this franchise’s own book (local fees), oldest first. Tuition that IVU collects is billed by IVU."
      />
      <Banner tone="info" title="Royalty statements and settlements are coming.">
        They will have their own page once that feature is built.
      </Banner>
      <QueryState q={q}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState
              title="No invoices yet"
              text="Invoices of this franchise’s own book appear here once they are drafted. Tuition that IVU collects is billed by IVU."
            />
          ) : (
            <>
              <InvoiceTable rows={page.items as Row[]} />
              {page.nextCursor ? <p className="muted">Showing the first 50 invoices.</p> : null}
            </>
          )
        }
      </QueryState>
    </>
  );
}

/** The invoices table: number, status, dates, total and credit, in each invoice's currency. */
function InvoiceTable({ rows }: { rows: Row[] }) {
  return (
    <DataTable<Row>
      caption="Invoices"
      rows={rows}
      columns={[
        {
          key: 'invoiceNumber',
          label: 'Invoice',
          render: (r) => <strong>{r.invoiceNumber ?? 'Draft (no number yet)'}</strong>,
        },
        {
          key: 'status',
          label: 'Status',
          render: (r) => {
            const [label, tone] = STATUS[r.status];
            return <StatusChip tone={tone}>{label}</StatusChip>;
          },
        },
        {
          key: 'issuedOn',
          label: 'Issued',
          render: (r) => (r.issuedOn ? formatDate(r.issuedOn) : ''),
        },
        { key: 'dueOn', label: 'Due', render: (r) => (r.dueOn ? formatDate(r.dueOn) : '') },
        {
          key: 'totalMinor',
          label: 'Total',
          align: 'right',
          render: (r) => formatMinor(r.totalMinor, r.currency),
        },
        {
          key: 'creditedMinor',
          label: 'Credited',
          align: 'right',
          render: (r) => (r.creditedMinor === '0' ? '' : formatMinor(r.creditedMinor, r.currency)),
        },
      ]}
    />
  );
}
