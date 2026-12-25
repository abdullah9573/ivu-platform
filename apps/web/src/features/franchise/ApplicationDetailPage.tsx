'use client';

import type { AdmissionsDocument, StaffApplication } from '@ivu/contracts';
import { useState } from 'react';
import { Button, DataTable, type DataTableColumn } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { buttonHref } from '@/lib/safeHref';
import { formatDate } from '@/lib/format';
import { useParams } from '@/lib/router';
import { EligibilitySection } from './applications/EligibilitySection';
import { OffersSection } from './applications/OffersSection';
import { useTenantApplication } from './applications/queries';
import { APPLICATION_STATUS } from './applications/words';
import { errorText, Failed, Loaded, PageHead, Status } from './ui';

const BACK = '/franchise/applications';
const BACK_LABEL = 'Back to applications';

const KIND: Record<AdmissionsDocument['kind'], string> = {
  transcript: 'Transcript',
  id: 'Identity document',
  english_test: 'English test',
  other: 'Other document',
};
const FILE_STATUS: Record<AdmissionsDocument['fileStatus'], string> = {
  awaiting_upload: 'Not uploaded',
  uploaded: 'Being checked',
  available: 'Ready',
  rejected: 'Refused by the file check',
  unknown: 'Unknown',
};

/**
 * Opens a short-lived, audited download of one academic document (task 26). Identity documents
 * are read by headquarters only, so they have no download here.
 */
function DownloadButton({
  application,
  document,
}: {
  application: StaffApplication;
  document: AdmissionsDocument;
}) {
  const viewer = useViewer();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  if (document.kind === 'id' || document.fileStatus !== 'available') return <>—</>;
  const open = async () => {
    setBusy(true);
    setFailed('');
    try {
      const link = await api.applicationDocumentDownload(viewer, application.id, document.id);
      const href = buttonHref(link.url);
      if (!href) throw new Error('unsafe link');
      window.open(href, '_blank', 'noopener,noreferrer');
    } catch (e) {
      setFailed(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button onClick={() => void open()} disabled={busy}>
        {busy ? 'Opening' : 'Open'}
      </Button>
      {failed ? <Failed message={failed} /> : null}
    </>
  );
}

function documentColumns(
  application: StaffApplication,
): DataTableColumn<AdmissionsDocument & Record<string, unknown>>[] {
  return [
    { key: 'kind', label: 'Document', render: (d) => KIND[d.kind] },
    { key: 'fileStatus', label: 'File', render: (d) => FILE_STATUS[d.fileStatus] },
    { key: 'attachedAt', label: 'Added', render: (d) => formatDate(d.attachedAt) },
    {
      key: '_open',
      label: 'Action',
      render: (d) => <DownloadButton application={application} document={d} />,
    },
  ];
}

function Detail({ a }: { a: StaffApplication }) {
  return (
    <>
      <PageHead
        title={`Application ${a.applicationNumber}`}
        sub={`Submitted ${formatDate(a.submittedAt)} · last change ${formatDate(a.updatedAt)}`}
        side={<Status>{APPLICATION_STATUS[a.status]}</Status>}
      />
      <section className="app-group">
        <h2>Documents</h2>
        {a.documents.length === 0 ? (
          <p>No documents yet.</p>
        ) : (
          <DataTable
            columns={documentColumns(a)}
            rows={a.documents.map((d) => ({ ...d }))}
            caption="Documents"
          />
        )}
      </section>
      <EligibilitySection application={a} />
      <OffersSection application={a} />
      <div>
        <Button href={BACK}>{BACK_LABEL}</Button>
      </div>
    </>
  );
}

/**
 * One application this franchise handles (SRS OPS-03, CMS-ADM-02..04; screen plan CEN-04; screen
 * designs 06 page 01 and 02 page 18): documents, eligibility and the decision and offer, each with
 * only the commands the server allows. A 404, also the answer for another tenant's application,
 * shows "not found".
 */
export function ApplicationDetailPage() {
  const { id = '' } = useParams();
  const q = useTenantApplication(id);
  return (
    <Loaded q={q} back={BACK} backLabel={BACK_LABEL}>
      {(a) => <Detail a={a} />}
    </Loaded>
  );
}
