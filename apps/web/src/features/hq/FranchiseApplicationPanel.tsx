'use client';

import type {
  DueDiligenceCheck,
  DueDiligenceCheckType,
  FranchiseApplicationReview,
  FranchiseApplicationSummary,
  FranchiseModel,
} from '@ivu/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, Select, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { After, CheckRow, Panel, type CheckState } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState, useHqQuery } from './shared';

const MODEL_LABEL: Record<FranchiseModel, string> = {
  online: 'Online',
  support_centre: 'Support centre',
  hybrid: 'Hybrid',
  master: 'Master partner',
};
const CHECK_LABEL: Record<DueDiligenceCheckType, string> = {
  risk: 'Company and owners',
  finance: 'Money',
  legal: 'Legal',
  academic: 'Academic readiness',
};
const CHECK_REASON_WORD: Record<string, string> = {
  verified: 'Verified',
  incomplete: 'Evidence incomplete',
  policy: 'Does not meet policy',
  other: 'Other reason',
};
const CHECK_REASONS = Object.entries(CHECK_REASON_WORD).map(([value, label]) => ({ value, label }));
const REJECT_REASONS = [
  { value: 'incomplete', label: 'Application or evidence incomplete' },
  { value: 'policy', label: 'Does not meet franchise policy' },
  { value: 'risk_flag', label: 'Due-diligence check failed' },
  { value: 'other', label: 'Other reason' },
];
const stateOf = (status: DueDiligenceCheck['status']): CheckState =>
  status === 'passed' ? 'done' : status === 'failed' ? 'todo' : 'review';

/** Right-hand review panel for one franchise application (task 19; design 07-07). */
export function FranchiseApplicationPanel({ row }: { row: FranchiseApplicationSummary }) {
  const viewer = useViewer();
  const client = useQueryClient();
  const q = useHqQuery(`franchise-application-${row.id}`, (v) => api.hqFranchiseApplication(v, row.id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const run = async (work: () => Promise<FranchiseApplicationReview>, msg: string) => {
    setBusy(true);
    setError('');
    try {
      await work();
      await client.invalidateQueries({ queryKey: ['hq'] });
      setDone(msg);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not save this. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <HqQueryState q={q}>
      {(d) => (
        <Panel
          eyebrow={[d.registrationNumber ?? d.id.slice(0, 8), d.submittedAt ? `applied ${formatDate(d.submittedAt)}` : null].filter(Boolean).join(' · ')}
          title={d.legalEntityName}
          subtitle={`${MODEL_LABEL[d.franchiseModel]} · ${d.city ? `${d.city}, ` : ''}${d.countryCode}`}
          label="Chosen application"
        >
          <ChecksBlock d={d} canReview={viewer.permissions.includes('franchise.due_diligence.record')} busy={busy} run={run} />
          {done ? <div role="status"><Banner tone="success" title={done}>Saved.</Banner></div> : null}
          {error ? <div role="alert"><Banner tone="danger" title="This was not saved.">{error}</Banner></div> : null}
          <DecisionBlock d={d} canDecide={viewer.permissions.includes('franchise.application.decide')} busy={busy} run={run} />
          <After>A contract is offered only after every check passes, by an HQ decider who did not open or record the checks.</After>
        </Panel>
      )}
    </HqQueryState>
  );
}

function ChecksBlock({ d, canReview, busy, run }: { d: FranchiseApplicationReview; canReview: boolean; busy: boolean; run: (w: () => Promise<FranchiseApplicationReview>, m: string) => Promise<void> }) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [active, setActive] = useState<{ checkType: DueDiligenceCheckType; outcome: 'passed' | 'failed' } | null>(null);
  const [reason, setReason] = useState('verified');

  return (
    <>
      {d.status === 'submitted' && canReview ? (
        <Button disabled={busy} onClick={() => void run(() => api.startFranchiseDueDiligence(viewer, d.id, keyFor(['dd', d.id])), 'Due-diligence checks opened.')}>Start due diligence</Button>
      ) : null}
      {d.checks.length > 0 ? (
        <ul className="screen-checks">
          {d.checks.map((c) => (
            <CheckRow
              key={c.id}
              state={stateOf(c.status)}
              title={CHECK_LABEL[c.checkType]}
              sub={c.status === 'pending' ? 'Waiting for review' : `${c.status === 'passed' ? 'Passed' : 'Failed'} · ${CHECK_REASON_WORD[c.outcomeReasonCode ?? ''] ?? 'Recorded'}`}
              status={null}
            />
          ))}
        </ul>
      ) : null}
      {canReview && d.status === 'due_diligence' && d.checks.some((c) => c.status === 'pending') ? (
        <div className="app-group">
          {d.checks.filter((c) => c.status === 'pending').map((c) => (
            <div key={c.id} className="row">
              <span>{CHECK_LABEL[c.checkType]}</span>
              <Button disabled={busy} onClick={() => { setReason('verified'); setActive({ checkType: c.checkType, outcome: 'passed' }); }}>Mark passed</Button>
              <Button disabled={busy} onClick={() => { setReason('incomplete'); setActive({ checkType: c.checkType, outcome: 'failed' }); }}>Mark failed</Button>
            </div>
          ))}
        </div>
      ) : null}
      {active ? (
        <div className="app-group">
          <Select label={`Reason for ${CHECK_LABEL[active.checkType]}`} value={reason} onChange={setReason} options={CHECK_REASONS} />
          <div className="row">
            <Button disabled={busy} onClick={() => void run(async () => { const r = await api.recordFranchiseCheck(viewer, d.id, active.checkType, { outcome: active.outcome, reasonCode: reason }, keyFor(['chk', d.id, active.checkType, reason])); setActive(null); return r; }, 'Check saved.')}>Save check</Button>
            <Button onClick={() => setActive(null)}>Cancel</Button>
          </div>
        </div>
      ) : null}
    </>
  );
}

function DecisionBlock({ d, canDecide, busy, run }: { d: FranchiseApplicationReview; canDecide: boolean; busy: boolean; run: (w: () => Promise<FranchiseApplicationReview>, m: string) => Promise<void> }) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [timezone, setTimezone] = useState('Asia/Dubai');
  const [declining, setDeclining] = useState(false);
  const [rejectReason, setRejectReason] = useState('incomplete');
  const allPassed = d.checks.length === 4 && d.checks.every((c) => c.status === 'passed');
  const mayOffer = canDecide && d.status === 'due_diligence' && allPassed;

  if (d.status === 'approved' && d.createdTenantId) {
    return <Button variant="primary" href={`/hq/contracts/${d.createdTenantId}`}>Manage agreement</Button>;
  }
  return (
    <>
      {declining ? <Select label="Reason for declining" value={rejectReason} onChange={setRejectReason} options={REJECT_REASONS} /> : null}
      {mayOffer ? <TextField label="Franchise time zone" value={timezone} onChange={(e) => setTimezone(e.target.value)} /> : null}
      <Button variant="primary" disabled={!mayOffer || busy || declining} onClick={() => void run(() => api.approveFranchiseApplication(viewer, d.id, { reasonCode: 'approved', timezone: timezone.trim() || 'UTC' }, keyFor(['ap', d.id, timezone])), 'Contract offered.')}>
        Offer a contract (after all 4 checks)
      </Button>
      {canDecide && (d.status === 'submitted' || d.status === 'due_diligence') ? (
        <div className="screen-actions">
          <Button variant="danger" disabled={busy} onClick={() => (declining ? void run(() => api.rejectFranchiseApplication(viewer, d.id, { reasonCode: rejectReason }, keyFor(['rj', d.id, rejectReason])), 'Application declined.') : setDeclining(true))}>Decline</Button>
        </div>
      ) : null}
    </>
  );
}
