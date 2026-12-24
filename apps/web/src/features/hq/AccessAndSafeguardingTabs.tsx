'use client';

import type {
  BreakGlassReviewPage,
  DataExportPage,
  SafeguardingAssignmentPage,
  SafeguardingCasePage,
  SafeguardingOutcome,
} from '@ivu/contracts';
import type { UseQueryResult } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Button, DataTable, Dialog, EmptyState, Select, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState } from './shared';

const BG_WORD = { pending: 'Waiting for review', reviewed: 'Reviewed' } as const;
const EXPORT_WORD: Record<string, string> = {
  requested: 'Waiting for approval',
  approved: 'Approved',
  rejected: 'Rejected',
  expired: 'Expired',
  ready: 'Ready',
};
const SG_PRIORITY = { high: 'High', standard: 'Standard' } as const;
const SG_STATUS = { open: 'Open', closed: 'Closed' } as const;

type RunAction = (work: () => Promise<unknown>, message: string) => Promise<void>;

/** Break-glass reviews (`core.break_glass.review`) and bulk exports (`core.data_export.approve`). */
export function AccessReviewsTab({
  bgQ,
  exQ,
  busy,
  run,
}: {
  bgQ: UseQueryResult<BreakGlassReviewPage>;
  exQ: UseQueryResult<DataExportPage>;
  busy: boolean;
  run: RunAction;
}) {
  const viewer = useViewer();
  const canBg = viewer.permissions.includes('core.break_glass.review');
  const canEx = viewer.permissions.includes('core.data_export.approve');

  return (
    <div className="app-group">
      {canBg ? <BreakGlassTable q={bgQ} busy={busy} run={run} /> : null}
      {canEx ? <DataExportsTable q={exQ} busy={busy} run={run} /> : null}
      {!canBg && !canEx ? (
        <EmptyState title="No review actions available" text="Your permissions allow read-only access only." />
      ) : null}
    </div>
  );
}

function BreakGlassTable({ q, busy, run }: { q: UseQueryResult<BreakGlassReviewPage>; busy: boolean; run: RunAction }) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  return (
    <HqQueryState q={q}>
      {(page) =>
        page.items.length === 0 ? (
          <EmptyState title="No emergency access reviews" text="Ended break-glass grants appear here." />
        ) : (
          <DataTable
            caption="Emergency access reviews"
            rows={page.items.map((r) => ({ ...r }))}
            columns={[
              { key: 'roleCode', label: 'Role' },
              { key: 'purpose', label: 'Stated purpose', render: (r) => r.purpose ?? 'Not stated' },
              { key: 'status', label: 'Status', render: (r) => <StatusChip tone={r.status === 'pending' ? 'warning' : 'success'}>{BG_WORD[r.status]}</StatusChip> },
              {
                key: 'id',
                label: 'Verdict',
                render: (r) =>
                  r.status === 'pending' && r.granteePersonId !== viewer.personId ? (
                    <span className="row">
                      <Button disabled={busy} onClick={() => void run(() => api.recordBreakGlassReview(viewer, r.id, { outcome: 'justified' }, keyFor(['bg-j', r.id])), 'Marked justified.')}>Justified</Button>
                      <Button disabled={busy} onClick={() => void run(() => api.recordBreakGlassReview(viewer, r.id, { outcome: 'not_justified', findingCode: 'purpose_exceeded' }, keyFor(['bg-n', r.id])), 'Marked not justified.')}>Not justified</Button>
                    </span>
                  ) : (
                    <span>{r.outcome === 'justified' ? 'Justified' : r.outcome === 'not_justified' ? 'Not justified' : BG_WORD[r.status]}</span>
                  ),
              },
            ]}
          />
        )
      }
    </HqQueryState>
  );
}

function DataExportsTable({ q, busy, run }: { q: UseQueryResult<DataExportPage>; busy: boolean; run: RunAction }) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  return (
    <HqQueryState q={q}>
      {(page) =>
        page.items.length === 0 ? (
          <EmptyState title="No bulk exports waiting" text="Restricted data exports appear here." />
        ) : (
          <DataTable
            caption="Restricted data exports"
            rows={page.items.map((r) => ({ ...r }))}
            columns={[
              { key: 'kind', label: 'Kind', render: (r) => (r.kind === 'finance_report' ? 'Finance report' : 'Tenant offboarding') },
              { key: 'subjectCount', label: 'People', align: 'right' },
              { key: 'status', label: 'Status', render: (r) => <StatusChip tone={r.status === 'requested' ? 'warning' : r.status === 'approved' ? 'success' : 'neutral'}>{EXPORT_WORD[r.status] ?? r.status}</StatusChip> },
              {
                key: 'id',
                label: 'Action',
                render: (r) =>
                  r.status === 'requested' && r.requestedBy !== viewer.personId ? (
                    <span className="row">
                      <Button disabled={busy} onClick={() => void run(() => api.decideDataExport(viewer, r.id, 'approve', keyFor(['ex-a', r.id])), 'Export approved.')}>Approve</Button>
                      <Button disabled={busy} onClick={() => void run(() => api.decideDataExport(viewer, r.id, 'reject', keyFor(['ex-r', r.id])), 'Export rejected.')}>Reject</Button>
                    </span>
                  ) : (
                    <span>{EXPORT_WORD[r.status] ?? r.status}</span>
                  ),
              },
            ]}
          />
        )
      }
    </HqQueryState>
  );
}

/** Safeguarding officer queue (`handle`) and routing queue (`assign`, IDs only). */
export function SafeguardingTab({ q, busy, run }: { q: UseQueryResult<SafeguardingCasePage | SafeguardingAssignmentPage>; busy: boolean; run: RunAction }) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const canHandle = viewer.permissions.includes('safeguarding.case.handle');
  const canAssign = viewer.permissions.includes('safeguarding.case.assign');
  const [closing, setClosing] = useState<{ id: string; rowVersion: number } | null>(null);
  const [assignId, setAssignId] = useState<string | null>(null);

  return (
    <>
      <HqQueryState q={q}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState title="No safeguarding cases" text="Reported concerns appear here." />
          ) : (
            <DataTable
              caption="Safeguarding cases"
              rows={page.items.map((r) => ({ ...r }))}
              columns={[
                { key: 'id', label: 'Case', render: (r) => r.id.slice(0, 8) },
                { key: 'priority', label: 'Priority', render: (r) => SG_PRIORITY[r.priority] },
                { key: 'createdAt', label: 'Reported', render: (r) => formatDateTime(r.createdAt) },
                { key: 'status', label: 'Status', render: (r) => <StatusChip tone={r.status === 'open' ? 'danger' : 'success'}>{SG_STATUS[r.status]}</StatusChip> },
                {
                  key: 'tenantId',
                  label: 'Action',
                  render: (r) => (
                    <span className="row">
                      {canAssign && r.status === 'open' ? <Button disabled={busy} onClick={() => setAssignId(r.id)}>Assign</Button> : null}
                      {canHandle && r.status === 'open' && 'rowVersion' in r ? <Button disabled={busy} onClick={() => setClosing({ id: r.id, rowVersion: r.rowVersion })}>Close case</Button> : null}
                      {r.status === 'closed' ? <span>Closed</span> : null}
                    </span>
                  ),
                },
              ]}
            />
          )
        }
      </HqQueryState>
      <CloseCaseDialog target={closing} busy={busy} onClose={() => setClosing(null)} run={run} keyFor={keyFor} />
      <AssignCaseDialog caseId={assignId} busy={busy} onClose={() => setAssignId(null)} run={run} keyFor={keyFor} />
    </>
  );
}

function CloseCaseDialog({ target, busy, onClose, run, keyFor }: { target: { id: string; rowVersion: number } | null; busy: boolean; onClose: () => void; run: RunAction; keyFor: ReturnType<typeof useIdempotencyKey> }) {
  const viewer = useViewer();
  const [outcome, setOutcome] = useState<SafeguardingOutcome>('support_provided');
  return (
    <Dialog open={Boolean(target)} title="Close safeguarding case" onClose={onClose}>
      <Select
        label="Outcome"
        value={outcome}
        onChange={(v) => setOutcome(v as SafeguardingOutcome)}
        options={[
          { value: 'support_provided', label: 'Support provided' },
          { value: 'referred_to_authorities', label: 'Referred to authorities' },
          { value: 'no_further_action', label: 'No further action' },
          { value: 'not_substantiated', label: 'Not substantiated' },
        ]}
      />
      <div className="row">
        <Button variant="primary" disabled={busy} onClick={() => target && void run(async () => { await api.closeSafeguardingCase(viewer, target.id, { outcome, rowVersion: target.rowVersion }, keyFor(['sg-c', target.id, target.rowVersion, outcome])); onClose(); }, 'Case closed.')}>Close case</Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}

function AssignCaseDialog({ caseId, busy, onClose, run, keyFor }: { caseId: string | null; busy: boolean; onClose: () => void; run: RunAction; keyFor: ReturnType<typeof useIdempotencyKey> }) {
  const viewer = useViewer();
  const [officers, setOfficers] = useState<string[]>([]);
  const [personId, setPersonId] = useState('');
  const [mode, setMode] = useState<'reassign' | 'add'>('reassign');
  const [loadError, setLoadError] = useState('');
  useEffect(() => {
    if (!caseId) return;
    setLoadError('');
    void api.safeguardingEligibleOfficers(viewer, caseId).then((res) => {
      setOfficers(res.personIds);
      setPersonId(res.personIds[0] ?? '');
    }).catch(() => setLoadError('We could not load eligible officers.'));
  }, [caseId, viewer]);
  return (
    <Dialog open={Boolean(caseId)} title="Assign safeguarding officer" onClose={onClose}>
      {loadError ? <p role="alert">{loadError}</p> : officers.length > 0 ? (
        <Select label="Eligible officer" value={personId} onChange={setPersonId} options={officers.map((id) => ({ value: id, label: `Officer ${id.slice(0, 8)}` }))} />
      ) : (
        <p className="muted">No eligible officers available for this case.</p>
      )}
      <Select label="Assignment mode" value={mode} onChange={(v) => setMode(v as 'reassign' | 'add')} options={[{ value: 'reassign', label: 'Reassign (replace current officers)' }, { value: 'add', label: 'Add alongside current officers' }]} />
      <div className="row">
        <Button variant="primary" disabled={busy || !personId} onClick={() => caseId && void run(async () => { await api.assignSafeguardingCase(viewer, caseId, { personId, mode }, keyFor(['sg-a', caseId, personId, mode])); onClose(); }, 'Case assigned.')}>Assign officer</Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}
