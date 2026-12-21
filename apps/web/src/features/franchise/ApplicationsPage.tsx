'use client';

import { DataTable, EmptyState, type DataTableColumn } from '@/design-system';
import { formatDate } from '@/lib/format';
import { useFranchiseApplications } from '@/lib/useApi';
import { CentreTabs } from './CentreTabs';
import { APPLICATION_STATUS, ELIGIBILITY, type ApplicationSummary } from './model';
import { Loaded, PageHead, Status } from './ui';

const columns: DataTableColumn<ApplicationSummary & Record<string, unknown>>[] = [
  {
    key: 'applicantName',
    label: 'Person',
    render: (a) => (
      <>
        <a href={`/franchise/applications/${encodeURIComponent(a.id)}`}>{a.applicantName}</a>
        <br />
        <span className="muted">
          {a.applicationNumber} · submitted {formatDate(a.submittedAt)}
        </span>
      </>
    ),
  },
  { key: 'programme', label: 'Programme', render: (a) => `${a.programme}, ${a.intake}` },
  {
    key: 'documents',
    label: 'Documents checked',
    render: (a) => `${a.documentsVerified} of ${a.documentsTotal}`,
  },
  {
    key: 'eligibility',
    label: 'Eligibility',
    render: (a) => <Status>{ELIGIBILITY[a.eligibility]}</Status>,
  },
  {
    key: 'status',
    label: 'Stage',
    render: (a) => <Status>{APPLICATION_STATUS[a.status]}</Status>,
  },
];

/**
 * The Applications tab of Leads and students (SRS OPS-03, CMS-ADM-02..04; tasks 24, 26, 27). No
 * screen design covers application review, so it follows the closest one, 07 page 04. The
 * counsellor opens an application to check documents and make an offer.
 */
export function ApplicationsPage() {
  const q = useFranchiseApplications();
  return (
    <>
      <PageHead
        title="Leads and students"
        sub="People interested in studying through your centre. Only your centre's records are shown."
      />
      <CentreTabs current="applications" applications={q.data?.length} />
      <Loaded q={q} back="/franchise" backLabel="Go to the dashboard">
        {(list) =>
          list.length === 0 ? (
            <EmptyState title="No applications yet" text="Submitted applications appear here." />
          ) : (
            <DataTable
              columns={columns}
              rows={list.map((a) => ({ ...a }))}
              caption="Applications"
            />
          )
        }
      </Loaded>
      <p className="muted">
        You check documents and make offers to eligible applicants. You cannot change an eligibility
        result: IVU HQ decides every exception.
      </p>
    </>
  );
}
