'use client';

import type {
  CreditTransferReason,
  CreditTransferSummary,
  LetterQueuePage,
  RejectLetterRequest,
  RevokeLetterRequest,
} from '@ivu/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, DataTable, EmptyState, Select, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { PageHead } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState, useHqQuery } from '@/features/hq/shared';

type LetterQueueItem = LetterQueuePage['items'][number];
type RunWork = (w: () => Promise<unknown>, msg: string) => Promise<void>;

const CT_KIND = {
  foreign_credential: 'Foreign credential',
  transfer_credit: 'Transfer credit',
  prior_learning: 'Prior learning',
} as const;
const CT_STATUS = {
  submitted: 'Waiting for first check',
  first_approval: 'Waiting for second check',
  approved: 'Approved',
  refused: 'Refused',
} as const;
const CT_TONE = {
  submitted: 'warning',
  first_approval: 'info',
  approved: 'success',
  refused: 'danger',
} as const;
const CT_APPROVE_REASON: Record<CreditTransferSummary['kind'], CreditTransferReason> = {
  foreign_credential: 'equivalent_qualification',
  transfer_credit: 'assessed_equivalent',
  prior_learning: 'learning_outcomes_met',
};
const LTR_PURPOSE = {
  visa: 'Visa',
  employment: 'Employment',
  banking: 'Banking',
  education: 'Education',
  other: 'Other',
} as const;
const LTR_STATUS = {
  requested: 'Waiting for approval',
  issued: 'Issued',
  rejected: 'Rejected',
  revoked: 'Revoked',
} as const;
const LTR_TONE = {
  requested: 'warning',
  issued: 'success',
  rejected: 'neutral',
  revoked: 'danger',
} as const;
const REJECT_REASONS = [
  { value: 'not_enrolled', label: 'Not enrolled' },
  { value: 'record_mismatch', label: 'Record mismatch' },
  { value: 'duplicate_request', label: 'Duplicate request' },
  { value: 'other', label: 'Other' },
];
const REVOKE_REASONS = [
  { value: 'record_changed', label: 'Record changed' },
  { value: 'issued_in_error', label: 'Issued in error' },
  { value: 'student_request', label: 'Student request' },
  { value: 'other', label: 'Other' },
];

function Notices({ done, error }: { done: string; error: string }) {
  return (
    <>
      {done ? (
        <div role="status">
          <Banner tone="success" title={done}>
            Saved.
          </Banner>
        </div>
      ) : null}
      {error ? (
        <div role="alert">
          <Banner tone="danger" title="This was not saved.">
            {error}
          </Banner>
        </div>
      ) : null}
    </>
  );
}

function useQueueAction(queryKey: string) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const run: RunWork = async (work, msg) => {
    setBusy(true);
    setError('');
    try {
      await work();
      await client.invalidateQueries({ queryKey: ['hq', queryKey] });
      setDone(msg);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not save this. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, done, run };
}

/** Foreign credential equivalence and transfer credit queue (task 56). */
export function EquivalenceQueuePage() {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const canDecide = viewer.permissions.includes('admissions.equivalence.decide');
  const q = useHqQuery('credit-transfer-queue', (v) => api.creditTransferQueue(v), canDecide);
  const { busy, error, done, run } = useQueueAction('credit-transfer-queue');
  const decide = (
    item: CreditTransferSummary,
    outcome: 'first_approval' | 'approved' | 'refused',
  ) => {
    const body = {
      decision: outcome === 'refused' ? ('refuse' as const) : ('approve' as const),
      reasonCode:
        outcome === 'refused' ? ('not_equivalent' as const) : CT_APPROVE_REASON[item.kind],
      mappingId: null,
    };
    const msg =
      outcome === 'refused'
        ? 'Request refused.'
        : outcome === 'approved'
          ? 'Equivalence approved.'
          : 'First approval recorded.';
    return run(
      () =>
        api.decideCreditTransfer(viewer, item.requestId, body, keyFor([item.requestId, outcome])),
      msg,
    );
  };
  return (
    <>
      <PageHead
        title="Equivalence checks"
        meta="Two different approvers confirm every foreign credential or transfer credit."
      />
      <Notices done={done} error={error} />
      <HqQueryState q={q}>
        {(page) => (
          <EquivalenceTable
            items={page.items}
            canDecide={canDecide}
            busy={busy}
            personId={viewer.personId}
            onDecide={decide}
          />
        )}
      </HqQueryState>
    </>
  );
}

function EquivalenceTable({
  items,
  canDecide,
  busy,
  personId,
  onDecide,
}: {
  items: CreditTransferSummary[];
  canDecide: boolean;
  busy: boolean;
  personId: string;
  onDecide: (
    item: CreditTransferSummary,
    o: 'first_approval' | 'approved' | 'refused',
  ) => Promise<void>;
}) {
  if (items.length === 0)
    return <EmptyState title="No equivalence checks" text="Pending requests appear here." />;
  return (
    <DataTable
      caption="Equivalence requests"
      rows={items.map((r) => ({ ...r }))}
      columns={[
        { key: 'applicationNumber', label: 'Application' },
        { key: 'kind', label: 'Type', render: (r) => CT_KIND[r.kind] },
        {
          key: 'status',
          label: 'Status',
          render: (r) => <StatusChip tone={CT_TONE[r.status]}>{CT_STATUS[r.status]}</StatusChip>,
        },
        {
          key: 'requestId',
          label: 'Action',
          render: (r) => (
            <EquivalenceActions
              r={r}
              canDecide={canDecide}
              busy={busy}
              personId={personId}
              onDecide={onDecide}
            />
          ),
        },
      ]}
    />
  );
}

function EquivalenceActions({
  r,
  canDecide,
  busy,
  personId,
  onDecide,
}: {
  r: CreditTransferSummary;
  canDecide: boolean;
  busy: boolean;
  personId: string;
  onDecide: (
    item: CreditTransferSummary,
    outcome: 'first_approval' | 'approved' | 'refused',
  ) => Promise<void>;
}) {
  if (!canDecide || (r.status !== 'submitted' && r.status !== 'first_approval'))
    return CT_STATUS[r.status];
  if (r.firstApprovedBy === personId) return 'Waiting for second approver';
  const next = r.status === 'submitted' ? 'first_approval' : 'approved';
  return (
    <span className="row">
      <Button disabled={busy} onClick={() => void onDecide(r, next)}>
        {next === 'approved' ? 'Confirm approval' : 'Approve first'}
      </Button>
      <Button disabled={busy} onClick={() => void onDecide(r, 'refused')}>
        Refuse
      </Button>
    </span>
  );
}

/** Registrar queue for student enrolment letters (task 58). */
export function EnrolmentLettersPage() {
  const viewer = useViewer();
  const canApprove = viewer.permissions.includes('sis.letter.approve');
  const q = useHqQuery('enrolment-letters', (v) => api.enrolmentLetters(v), canApprove);
  const { busy, error, done, run } = useQueueAction('enrolment-letters');
  const [rejectReason, setRejectReason] = useState<RejectLetterRequest['reason']>('not_enrolled');
  const [revokeReason, setRevokeReason] = useState<RevokeLetterRequest['reason']>('record_changed');
  return (
    <>
      <PageHead
        title="Enrolment letters"
        meta="Students request letters from their portal; registrars issue, reject or revoke them here."
      />
      {canApprove ? (
        <div className="row">
          <Select
            label="Rejection reason"
            value={rejectReason}
            onChange={(v) => setRejectReason(v as RejectLetterRequest['reason'])}
            options={REJECT_REASONS}
          />
          <Select
            label="Revocation reason"
            value={revokeReason}
            onChange={(v) => setRevokeReason(v as RevokeLetterRequest['reason'])}
            options={REVOKE_REASONS}
          />
        </div>
      ) : null}
      <Notices done={done} error={error} />
      <HqQueryState q={q}>
        {(page) => (
          <LettersTable
            items={page.items}
            canApprove={canApprove}
            busy={busy}
            run={run}
            rejectReason={rejectReason}
            revokeReason={revokeReason}
          />
        )}
      </HqQueryState>
    </>
  );
}

function LettersTable({
  items,
  canApprove,
  busy,
  run,
  rejectReason,
  revokeReason,
}: {
  items: LetterQueueItem[];
  canApprove: boolean;
  busy: boolean;
  run: RunWork;
  rejectReason: RejectLetterRequest['reason'];
  revokeReason: RevokeLetterRequest['reason'];
}) {
  if (items.length === 0)
    return <EmptyState title="No letter requests" text="Student requests appear here." />;
  return (
    <DataTable
      caption="Enrolment letter requests"
      rows={items.map((r) => ({ ...r }))}
      columns={[
        { key: 'studentNumber', label: 'Student number' },
        { key: 'purpose', label: 'Purpose', render: (r) => LTR_PURPOSE[r.purpose] },
        { key: 'requestedAt', label: 'Requested', render: (r) => formatDateTime(r.requestedAt) },
        {
          key: 'status',
          label: 'Status',
          render: (r) => <StatusChip tone={LTR_TONE[r.status]}>{LTR_STATUS[r.status]}</StatusChip>,
        },
        {
          key: 'id',
          label: 'Action',
          render: (r) => (
            <LetterActions
              r={r}
              canApprove={canApprove}
              busy={busy}
              run={run}
              rejectReason={rejectReason}
              revokeReason={revokeReason}
            />
          ),
        },
      ]}
    />
  );
}

interface LetterActionProps {
  r: LetterQueueItem;
  canApprove: boolean;
  busy: boolean;
  run: RunWork;
  rejectReason: RejectLetterRequest['reason'];
  revokeReason: RevokeLetterRequest['reason'];
}

function LetterActions(p: LetterActionProps) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  if (!p.canApprove) return LTR_STATUS[p.r.status];
  if (p.r.status === 'requested') {
    const issue = () =>
      void p.run(
        () => api.approveEnrolmentLetter(viewer, p.r.id, p.r.rowVersion, keyFor(['la', p.r.id])),
        'Letter issued.',
      );
    const reject = () =>
      void p.run(
        () =>
          api.rejectEnrolmentLetter(
            viewer,
            p.r.id,
            p.r.rowVersion,
            p.rejectReason,
            keyFor(['lr', p.r.id, p.rejectReason]),
          ),
        'Letter rejected.',
      );
    return (
      <span className="row">
        <Button disabled={p.busy} onClick={issue}>
          Issue
        </Button>
        <Button disabled={p.busy} onClick={reject}>
          Reject
        </Button>
      </span>
    );
  }
  if (p.r.status === 'issued') {
    const revoke = () =>
      void p.run(
        () =>
          api.revokeEnrolmentLetter(
            viewer,
            p.r.id,
            p.r.rowVersion,
            p.revokeReason,
            keyFor(['lv', p.r.id, p.revokeReason]),
          ),
        'Letter revoked.',
      );
    return (
      <Button disabled={p.busy} onClick={revoke}>
        Revoke
      </Button>
    );
  }
  return LTR_STATUS[p.r.status];
}
