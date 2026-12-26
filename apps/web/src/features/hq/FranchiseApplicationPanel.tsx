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
type RunApp = (w: () => Promise<FranchiseApplicationReview>, m: string) => Promise<void>;
interface BodyProps {
  d: FranchiseApplicationReview;
  perms: string[];
  busy: boolean;
  done: string;
  error: string;
  run: RunApp;
}

/** Right-hand review panel for one franchise application (task 19; design 07-07). */
export function FranchiseApplicationPanel({
  row,
}: {
  row: Pick<FranchiseApplicationSummary, 'id'>;
}) {
  const viewer = useViewer();
  const client = useQueryClient();
  const q = useHqQuery(`franchise-application-${row.id}`, (v) =>
    api.hqFranchiseApplication(v, row.id),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const run: RunApp = async (work, msg) => {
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
        <AppPanelBody
          d={d}
          perms={viewer.permissions}
          busy={busy}
          done={done}
          error={error}
          run={run}
        />
      )}
    </HqQueryState>
  );
}

function AppPanelBody(p: BodyProps) {
  const eyebrow = [
    p.d.registrationNumber ?? p.d.id.slice(0, 8),
    p.d.submittedAt ? `applied ${formatDate(p.d.submittedAt)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const subtitle = `${MODEL_LABEL[p.d.franchiseModel]} · ${p.d.city ? `${p.d.city}, ` : ''}${p.d.countryCode}`;
  return (
    <Panel
      eyebrow={eyebrow}
      title={p.d.legalEntityName}
      subtitle={subtitle}
      label="Chosen application"
    >
      <ChecksBlock
        d={p.d}
        canReview={p.perms.includes('franchise.due_diligence.record')}
        busy={p.busy}
        run={p.run}
      />
      {p.done ? (
        <div role="status">
          <Banner tone="success" title={p.done}>
            Saved.
          </Banner>
        </div>
      ) : null}
      {p.error ? (
        <div role="alert">
          <Banner tone="danger" title="This was not saved.">
            {p.error}
          </Banner>
        </div>
      ) : null}
      <DecisionBlock
        d={p.d}
        canDecide={p.perms.includes('franchise.application.decide')}
        busy={p.busy}
        run={p.run}
      />
      <After>
        A contract is offered only after every check passes, by an HQ decider who did not open or
        record the checks.
      </After>
    </Panel>
  );
}

function ChecksList({ checks }: { checks: DueDiligenceCheck[] }) {
  if (checks.length === 0) return null;
  return (
    <ul className="screen-checks">
      {checks.map((c) => {
        const sub =
          c.status === 'pending'
            ? 'Waiting for review'
            : `${c.status === 'passed' ? 'Passed' : 'Failed'} · ${CHECK_REASON_WORD[c.outcomeReasonCode ?? ''] ?? 'Recorded'}`;
        return (
          <CheckRow
            key={c.id}
            state={stateOf(c.status)}
            title={CHECK_LABEL[c.checkType]}
            sub={sub}
            status={null}
          />
        );
      })}
    </ul>
  );
}

function PendingChecksControls({
  checks,
  busy,
  onPick,
}: {
  checks: DueDiligenceCheck[];
  busy: boolean;
  onPick: (t: DueDiligenceCheckType, o: 'passed' | 'failed') => void;
}) {
  return (
    <div className="app-group">
      {checks
        .filter((c) => c.status === 'pending')
        .map((c) => (
          <div key={c.id} className="row">
            <span>{CHECK_LABEL[c.checkType]}</span>
            <Button disabled={busy} onClick={() => onPick(c.checkType, 'passed')}>
              Mark passed
            </Button>
            <Button disabled={busy} onClick={() => onPick(c.checkType, 'failed')}>
              Mark failed
            </Button>
          </div>
        ))}
    </div>
  );
}

function CheckReasonForm({
  label,
  reason,
  setReason,
  busy,
  onSave,
  onCancel,
}: {
  label: string;
  reason: string;
  setReason: (r: string) => void;
  busy: boolean;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="app-group">
      <Select
        label={`Reason for ${label}`}
        value={reason}
        onChange={setReason}
        options={CHECK_REASONS}
      />
      <div className="row">
        <Button disabled={busy} onClick={onSave}>
          Save check
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

function useChecksState(d: FranchiseApplicationReview, run: RunApp) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [active, setActive] = useState<{
    checkType: DueDiligenceCheckType;
    outcome: 'passed' | 'failed';
  } | null>(null);
  const [reason, setReason] = useState('verified');
  const start = () =>
    void run(
      () => api.startFranchiseDueDiligence(viewer, d.id, keyFor(['dd', d.id])),
      'Due-diligence checks opened.',
    );
  const save = () =>
    active &&
    void run(async () => {
      const r = await api.recordFranchiseCheck(
        viewer,
        d.id,
        active.checkType,
        { outcome: active.outcome, reasonCode: reason },
        keyFor(['chk', d.id, active.checkType, reason]),
      );
      setActive(null);
      return r;
    }, 'Check saved.');
  const pick = (checkType: DueDiligenceCheckType, outcome: 'passed' | 'failed') => {
    setReason(outcome === 'passed' ? 'verified' : 'incomplete');
    setActive({ checkType, outcome });
  };
  return { active, setActive, reason, setReason, start, save, pick };
}

function ChecksBlock(p: {
  d: FranchiseApplicationReview;
  canReview: boolean;
  busy: boolean;
  run: RunApp;
}) {
  const s = useChecksState(p.d, p.run);
  const showPending =
    p.canReview && p.d.status === 'due_diligence' && p.d.checks.some((c) => c.status === 'pending');
  return (
    <>
      {p.d.status === 'submitted' && p.canReview ? (
        <Button disabled={p.busy} onClick={s.start}>
          Start due diligence
        </Button>
      ) : null}
      <ChecksList checks={p.d.checks} />
      {showPending ? (
        <PendingChecksControls checks={p.d.checks} busy={p.busy} onPick={s.pick} />
      ) : null}
      {s.active ? (
        <CheckReasonForm
          label={CHECK_LABEL[s.active.checkType]}
          reason={s.reason}
          setReason={s.setReason}
          busy={p.busy}
          onSave={s.save}
          onCancel={() => s.setActive(null)}
        />
      ) : null}
    </>
  );
}

function useDecisionState(d: FranchiseApplicationReview, canDecide: boolean, run: RunApp) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [timezone, setTimezone] = useState('Asia/Dubai');
  const [declining, setDeclining] = useState(false);
  const [rejectReason, setRejectReason] = useState('incomplete');
  const allPassed = d.checks.length === 4 && d.checks.every((c) => c.status === 'passed');
  const mayOffer = canDecide && d.status === 'due_diligence' && allPassed;
  const offer = () =>
    void run(
      () =>
        api.approveFranchiseApplication(
          viewer,
          d.id,
          { reasonCode: 'approved', timezone: timezone.trim() || 'UTC' },
          keyFor(['ap', d.id, timezone]),
        ),
      'Contract offered.',
    );
  const decline = () =>
    declining
      ? void run(
          () =>
            api.rejectFranchiseApplication(
              viewer,
              d.id,
              { reasonCode: rejectReason },
              keyFor(['rj', d.id, rejectReason]),
            ),
          'Application declined.',
        )
      : setDeclining(true);
  return {
    timezone,
    setTimezone,
    declining,
    rejectReason,
    setRejectReason,
    mayOffer,
    offer,
    decline,
  };
}

function DecisionBlock(p: {
  d: FranchiseApplicationReview;
  canDecide: boolean;
  busy: boolean;
  run: RunApp;
}) {
  const s = useDecisionState(p.d, p.canDecide, p.run);
  if (p.d.status === 'approved' && p.d.createdTenantId)
    return (
      <Button variant="primary" href={`/hq/contracts/${p.d.createdTenantId}`}>
        Manage agreement
      </Button>
    );
  const canDecline = p.canDecide && (p.d.status === 'submitted' || p.d.status === 'due_diligence');
  return (
    <>
      {s.declining ? (
        <Select
          label="Reason for declining"
          value={s.rejectReason}
          onChange={s.setRejectReason}
          options={REJECT_REASONS}
        />
      ) : null}
      {s.mayOffer ? (
        <TextField
          label="Franchise time zone"
          value={s.timezone}
          onChange={(e) => s.setTimezone(e.target.value)}
        />
      ) : null}
      <Button variant="primary" disabled={!s.mayOffer || p.busy || s.declining} onClick={s.offer}>
        Offer a contract (after all 4 checks)
      </Button>
      {canDecline ? (
        <div className="screen-actions">
          <Button variant="danger" disabled={p.busy} onClick={s.decline}>
            Decline
          </Button>
        </div>
      ) : null}
    </>
  );
}
