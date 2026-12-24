'use client';

import type {
  BreakGlassReviewPage,
  DataExportPage,
  SafeguardingCasePage,
  SafeguardingOutcome,
} from '@ivu/contracts';
import type { UseQueryResult } from '@tanstack/react-query';
import { useState } from 'react';
import { Button, DataTable, Dialog, EmptyState, Select, StatusChip, TextField } from '@/design-system';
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
export function SafeguardingTab({ q, busy, run }: { q: UseQueryResult<SafeguardingCasePage>; busy: boolean; run: RunAction }) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const canHandle = viewer.permissions.includes('safeguarding.case.handle');
  const canAssign = viewer.permissions.includes('safeguarding.case.assign');
  const [closingId, setClosingId] = useState<string | null>(null);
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
                  key: 'rowVersion',
                  label: 'Action',
                  render: (r) => (
                    <span className="row">
                      {canAssign && r.status === 'open' ? <Button disabled={busy} onClick={() => setAssignId(r.id)}>Assign</Button> : null}
                      {canHandle && r.status === 'open' ? <Button disabled={busy} onClick={() => setClosingId(r.id)}>Close case</Button> : null}
                      {r.status === 'closed' ? <span>Closed</span> : null}
                    </span>
                  ),
                },
              ]}
            />
          )
        }
      </HqQueryState>
      <CloseCaseDialog caseId={closingId} busy={busy} onClose={() => setClosingId(null)} run={run} keyFor={keyFor} />
      <AssignCaseDialog caseId={assignId} busy={busy} onClose={() => setAssignId(null)} run={run} keyFor={keyFor} />
    </>
  );
}

function CloseCaseDialog({ caseId, busy, onClose, run, keyFor }: { caseId: string | null; busy: boolean; onClose: () => void; run: RunAction; keyFor: ReturnType<typeof useIdempotencyKey> }) {
  const viewer = useViewer();
  const [outcome, setOutcome] = useState<SafeguardingOutcome>('support_provided');
  return (
    <Dialog open={Boolean(caseId)} title="Close safeguarding case" onClose={onClose}>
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
        <Button variant="primary" disabled={busy} onClick={() => caseId && void run(async () => { await api.closeSafeguardingCase(viewer, caseId, { outcome, rowVersion: 1 }, keyFor(['sg-c', caseId, outcome])); onClose(); }, 'Case closed.')}>Close case</Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}

function AssignCaseDialog({ caseId, busy, onClose, run, keyFor }: { caseId: string | null; busy: boolean; onClose: () => void; run: RunAction; keyFor: ReturnType<typeof useIdempotencyKey> }) {
  const viewer = useViewer();
  const [officerId, setOfficerId] = useState('');
  return (
    <Dialog open={Boolean(caseId)} title="Assign safeguarding officer" onClose={onClose}>
      <TextField label="Eligible officer ID" value={officerId} onChange={(e) => setOfficerId(e.target.value)} />
      <div className="row">
        <Button variant="primary" disabled={busy || !officerId.trim()} onClick={() => caseId && void run(async () => { await api.assignSafeguardingCase(viewer, caseId, officerId.trim(), keyFor(['sg-a', caseId, officerId])); onClose(); setOfficerId(''); }, 'Case assigned.')}>Assign officer</Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}
