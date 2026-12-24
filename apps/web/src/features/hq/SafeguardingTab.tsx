'use client';

import type {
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

const SG_PRIORITY = { high: 'High', standard: 'Standard' } as const;
const SG_STATUS = { open: 'Open', closed: 'Closed' } as const;
const OUTCOME_OPTIONS = [
  { value: 'support_provided', label: 'Support provided' },
  { value: 'referred_to_authorities', label: 'Referred to authorities' },
  { value: 'no_further_action', label: 'No further action' },
  { value: 'not_substantiated', label: 'Not substantiated' },
];
const MODE_OPTIONS = [
  { value: 'reassign', label: 'Reassign (replace current officers)' },
  { value: 'add', label: 'Add alongside current officers' },
];

type RunAction = (work: () => Promise<unknown>, message: string) => Promise<void>;
type SgPage = SafeguardingCasePage | SafeguardingAssignmentPage;
type SgRow = SgPage['items'][number];

function SgActionCell({
  r,
  canAssign,
  canHandle,
  busy,
  onAssign,
  onClose,
}: {
  r: SgRow;
  canAssign: boolean;
  canHandle: boolean;
  busy: boolean;
  onAssign: (id: string) => void;
  onClose: (t: { id: string; rowVersion: number }) => void;
}) {
  return (
    <span className="row">
      {canAssign && r.status === 'open' ? (
        <Button disabled={busy} onClick={() => onAssign(r.id)}>
          Assign
        </Button>
      ) : null}
      {canHandle && r.status === 'open' && 'rowVersion' in r ? (
        <Button disabled={busy} onClick={() => onClose({ id: r.id, rowVersion: r.rowVersion })}>
          Close case
        </Button>
      ) : null}
      {r.status === 'closed' ? <span>Closed</span> : null}
    </span>
  );
}

function SgTable({
  items,
  canAssign,
  canHandle,
  busy,
  onAssign,
  onClose,
}: {
  items: SgRow[];
  canAssign: boolean;
  canHandle: boolean;
  busy: boolean;
  onAssign: (id: string) => void;
  onClose: (t: { id: string; rowVersion: number }) => void;
}) {
  if (items.length === 0)
    return <EmptyState title="No safeguarding cases" text="Reported concerns appear here." />;
  return (
    <DataTable
      caption="Safeguarding cases"
      rows={items.map((r) => ({ ...r }))}
      columns={[
        { key: 'id', label: 'Case', render: (r) => r.id.slice(0, 8) },
        { key: 'priority', label: 'Priority', render: (r) => SG_PRIORITY[r.priority] },
        { key: 'createdAt', label: 'Reported', render: (r) => formatDateTime(r.createdAt) },
        {
          key: 'status',
          label: 'Status',
          render: (r) => (
            <StatusChip tone={r.status === 'open' ? 'danger' : 'success'}>
              {SG_STATUS[r.status]}
            </StatusChip>
          ),
        },
        {
          key: 'tenantId',
          label: 'Action',
          render: (r) => (
            <SgActionCell
              r={r}
              canAssign={canAssign}
              canHandle={canHandle}
              busy={busy}
              onAssign={onAssign}
              onClose={onClose}
            />
          ),
        },
      ]}
    />
  );
}

/** Safeguarding officer queue (`handle`) and routing queue (`assign`, IDs only). */
export function SafeguardingTab({
  q,
  busy,
  run,
}: {
  q: UseQueryResult<SgPage>;
  busy: boolean;
  run: RunAction;
}) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const canHandle = viewer.permissions.includes('safeguarding.case.handle');
  const canAssign = viewer.permissions.includes('safeguarding.case.assign');
  const [closing, setClosing] = useState<{ id: string; rowVersion: number } | null>(null);
  const [assignId, setAssignId] = useState<string | null>(null);
  return (
    <>
      <HqQueryState q={q}>
        {(page) => (
          <SgTable
            items={page.items}
            canAssign={canAssign}
            canHandle={canHandle}
            busy={busy}
            onAssign={setAssignId}
            onClose={setClosing}
          />
        )}
      </HqQueryState>
      <CloseCaseDialog
        target={closing}
        busy={busy}
        onClose={() => setClosing(null)}
        run={run}
        keyFor={keyFor}
      />
      <AssignCaseDialog
        caseId={assignId}
        busy={busy}
        onClose={() => setAssignId(null)}
        run={run}
        keyFor={keyFor}
      />
    </>
  );
}

function CloseCaseDialog({
  target,
  busy,
  onClose,
  run,
  keyFor,
}: {
  target: { id: string; rowVersion: number } | null;
  busy: boolean;
  onClose: () => void;
  run: RunAction;
  keyFor: ReturnType<typeof useIdempotencyKey>;
}) {
  const viewer = useViewer();
  const [outcome, setOutcome] = useState<SafeguardingOutcome>('support_provided');
  const submit = () =>
    target &&
    void run(async () => {
      await api.closeSafeguardingCase(
        viewer,
        target.id,
        { outcome, rowVersion: target.rowVersion },
        keyFor(['sg-c', target.id, target.rowVersion, outcome]),
      );
      onClose();
    }, 'Case closed.');
  return (
    <Dialog open={Boolean(target)} title="Close safeguarding case" onClose={onClose}>
      <Select
        label="Outcome"
        value={outcome}
        onChange={(v) => setOutcome(v as SafeguardingOutcome)}
        options={OUTCOME_OPTIONS}
      />
      <div className="row">
        <Button variant="primary" disabled={busy} onClick={submit}>
          Close case
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}

function useEligibleOfficers(caseId: string | null) {
  const viewer = useViewer();
  const [officers, setOfficers] = useState<string[]>([]);
  const [personId, setPersonId] = useState('');
  const [loadError, setLoadError] = useState('');
  useEffect(() => {
    if (!caseId) return;
    setLoadError('');
    void api
      .safeguardingEligibleOfficers(viewer, caseId)
      .then((res) => {
        setOfficers(res.personIds);
        setPersonId(res.personIds[0] ?? '');
      })
      .catch(() => setLoadError('We could not load eligible officers.'));
  }, [caseId, viewer]);
  return { officers, personId, setPersonId, loadError };
}

function AssignCaseDialog({
  caseId,
  busy,
  onClose,
  run,
  keyFor,
}: {
  caseId: string | null;
  busy: boolean;
  onClose: () => void;
  run: RunAction;
  keyFor: ReturnType<typeof useIdempotencyKey>;
}) {
  const viewer = useViewer();
  const { officers, personId, setPersonId, loadError } = useEligibleOfficers(caseId);
  const [mode, setMode] = useState<'reassign' | 'add'>('reassign');
  const options = officers.map((id) => ({ value: id, label: `Officer ${id.slice(0, 8)}` }));
  const submit = () =>
    caseId &&
    void run(async () => {
      await api.assignSafeguardingCase(
        viewer,
        caseId,
        { personId, mode },
        keyFor(['sg-a', caseId, personId, mode]),
      );
      onClose();
    }, 'Case assigned.');
  return (
    <Dialog open={Boolean(caseId)} title="Assign safeguarding officer" onClose={onClose}>
      {loadError ? (
        <p role="alert">{loadError}</p>
      ) : officers.length > 0 ? (
        <Select
          label="Eligible officer"
          value={personId}
          onChange={setPersonId}
          options={options}
        />
      ) : (
        <p className="muted">No eligible officers available for this case.</p>
      )}
      <Select
        label="Assignment mode"
        value={mode}
        onChange={(v) => setMode(v as 'reassign' | 'add')}
        options={MODE_OPTIONS}
      />
      <div className="row">
        <Button variant="primary" disabled={busy || !personId} onClick={submit}>
          Assign officer
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}
