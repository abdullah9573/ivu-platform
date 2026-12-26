'use client';

import type { StaffApplicationSummary } from '@ivu/contracts';
import { Button, DataTable, EmptyState, type DataTableColumn } from '@/design-system';
import { formatDate } from '@/lib/format';
import { useTenantApplications } from './applications/queries';
import { APPLICATION_STATUS } from './applications/words';
import { CentreTabs } from './CentreTabs';
import { Loaded, PageHead, Status } from './ui';

const columns: DataTableColumn<StaffApplicationSummary & Record<string, unknown>>[] = [
  {
    key: 'applicationNumber',
    label: 'Application',
    render: (a) => (
      <a href={`/franchise/applications/${encodeURIComponent(a.id)}`}>{a.applicationNumber}</a>
    ),
  },
  { key: 'submittedAt', label: 'Submitted', render: (a) => formatDate(a.submittedAt) },
  { key: 'updatedAt', label: 'Last change', render: (a) => formatDate(a.updatedAt) },
  {
    key: 'status',
    label: 'Stage',
    render: (a) => <Status>{APPLICATION_STATUS[a.status]}</Status>,
  },
];

/**
 * The Applications tab of Leads and students (SRS OPS-03, CMS-ADM-02..04; screen plan CEN-04).
 * No screen design covers the list, so it follows the closest one, 07 page 04. The counsellor
 * opens an application to record findings, run the rule and make an offer.
 */
export function ApplicationsPage() {
  const q = useTenantApplications();
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      <PageHead
        title="Leads and students"
        sub="People interested in studying through your centre. Only your centre's records are shown."
      />
      <CentreTabs
        current="applications"
        applications={q.data && !q.hasNextPage ? items.length : undefined}
      />
      <Loaded q={q} back="/franchise" backLabel="Go to the dashboard">
        {() =>
          items.length === 0 ? (
            <EmptyState title="No applications yet" text="Submitted applications appear here." />
          ) : (
            <>
              <DataTable
                columns={columns}
                rows={items.map((a) => ({ ...a }))}
                caption="Applications"
              />
              {q.hasNextPage ? (
                <div>
                  <Button onClick={() => void q.fetchNextPage()} disabled={q.isFetchingNextPage}>
                    {q.isFetchingNextPage ? 'Loading' : 'Show more applications'}
                  </Button>
                </div>
              ) : null}
            </>
          )
        }
      </Loaded>
      <p className="muted">
        You record findings and make offers to eligible applicants. You cannot change an eligibility
        result: headquarters decides every exception.
      </p>
    </>
  );
}
