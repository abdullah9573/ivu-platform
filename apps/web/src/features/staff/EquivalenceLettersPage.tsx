'use client';

import type { CreditTransferSummary, LetterQueuePage } from '@ivu/contracts';

type LetterQueueItem = LetterQueuePage['items'][number];
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, DataTable, EmptyState, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { PageHead } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState, useHqQuery } from '@/features/hq/shared';

const CT_KIND = { foreign_credential: 'Foreign credential', transfer_credit: 'Transfer credit', prior_learning: 'Prior learning' } as const;
const CT_STATUS = { submitted: 'Waiting for first check', first_approval: 'Waiting for second check', approved: 'Approved', refused: 'Refused' } as const;
const CT_TONE = { submitted: 'warning', first_approval: 'info', approved: 'success', refused: 'danger' } as const;
const LTR_PURPOSE = { visa: 'Visa', employment: 'Employment', banking: 'Banking', education: 'Education', other: 'Other' } as const;
const LTR_STATUS = { requested: 'Waiting for approval', issued: 'Issued', rejected: 'Rejected', revoked: 'Revoked' } as const;
const LTR_TONE = { requested: 'warning', issued: 'success', rejected: 'neutral', revoked: 'danger' } as const;

/** Foreign credential equivalence and transfer credit queue (task 56). */
export function EquivalenceQueuePage() {
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const canDecide = viewer.permissions.includes('admissions.equivalence.decide');
  const q = useHqQuery('credit-transfer-queue', (v) => api.creditTransferQueue(v), canDecide);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const decide = async (item: CreditTransferSummary, outcome: 'first_approval' | 'approved' | 'refused') => {
    setBusy(true); setError('');
    try {
      await api.decideCreditTransfer(
        viewer,
        item.requestId,
        {
          decision: outcome === 'refused' ? 'refuse' : 'approve',
          reasonCode: outcome === 'refused' ? 'not_equivalent' : 'equivalent_qualification',
          mappingId: null,
        },
        keyFor([item.requestId, outcome]),
      );
      await client.invalidateQueries({ queryKey: ['hq', 'credit-transfer-queue'] });
      setDone(outcome === 'refused' ? 'Request refused.' : outcome === 'approved' ? 'Equivalence approved.' : 'First approval recorded.');
    } catch (e) { setError(e instanceof ApiError ? e.message : 'We could not save this. Try again.'); }
    finally { setBusy(false); }
  };

  return (
    <>
      <PageHead title="Equivalence checks" meta="Two different approvers confirm every foreign credential or transfer credit." />
      {done ? <div role="status"><Banner tone="success" title={done}>Saved.</Banner></div> : null}
      {error ? <div role="alert"><Banner tone="danger" title="This was not saved.">{error}</Banner></div> : null}
      <HqQueryState q={q}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState title="No equivalence checks" text="Pending requests appear here." />
          ) : (
            <DataTable
              caption="Equivalence requests"
              rows={page.items.map((r) => ({ ...r }))}
              columns={[
                { key: 'applicationNumber', label: 'Application' },
                { key: 'kind', label: 'Type', render: (r) => CT_KIND[r.kind] },
                { key: 'status', label: 'Status', render: (r) => <StatusChip tone={CT_TONE[r.status]}>{CT_STATUS[r.status]}</StatusChip> },
                {
                  key: 'requestId',
                  label: 'Action',
                  render: (r) => <EquivalenceActions r={r} canDecide={canDecide} busy={busy} personId={viewer.personId} onDecide={decide} />,
                },
              ]}
            />
          )
        }
      </HqQueryState>
    </>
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
  onDecide: (item: CreditTransferSummary, outcome: 'first_approval' | 'approved' | 'refused') => Promise<void>;
}) {
  if (!canDecide || (r.status !== 'submitted' && r.status !== 'first_approval')) return CT_STATUS[r.status];
  if (r.firstApprovedBy === personId) return 'Waiting for second approver';
  const next = r.status === 'submitted' ? 'first_approval' : 'approved';
  return (
    <span className="row">
      <Button disabled={busy} onClick={() => void onDecide(r, next)}>{next === 'approved' ? 'Confirm approval' : 'Approve first'}</Button>
      <Button disabled={busy} onClick={() => void onDecide(r, 'refused')}>Refuse</Button>
    </span>
  );
}

/** Registrar queue for student enrolment letters (task 58). */
export function EnrolmentLettersPage() {
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const canApprove = viewer.permissions.includes('sis.letter.approve');
  const q = useHqQuery('enrolment-letters', (v) => api.enrolmentLetters(v), canApprove);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const run = async (work: () => Promise<unknown>, msg: string) => {
    setBusy(true);
    setError('');
    try {
      await work();
      await client.invalidateQueries({ queryKey: ['hq', 'enrolment-letters'] });
      setDone(msg);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not save this. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHead title="Enrolment letters" meta="Students request letters from their portal; registrars issue, reject or revoke them here." />
      {done ? <div role="status"><Banner tone="success" title={done}>Saved.</Banner></div> : null}
      {error ? <div role="alert"><Banner tone="danger" title="This was not saved.">{error}</Banner></div> : null}
      <HqQueryState q={q}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState title="No letter requests" text="Student requests appear here." />
          ) : (
            <DataTable
              caption="Enrolment letter requests"
              rows={page.items.map((r) => ({ ...r }))}
              columns={[
                { key: 'studentNumber', label: 'Student number' },
                { key: 'purpose', label: 'Purpose', render: (r) => LTR_PURPOSE[r.purpose] },
                { key: 'requestedAt', label: 'Requested', render: (r) => formatDateTime(r.requestedAt) },
                { key: 'status', label: 'Status', render: (r) => <StatusChip tone={LTR_TONE[r.status]}>{LTR_STATUS[r.status]}</StatusChip> },
                { key: 'id', label: 'Action', render: (r) => <LetterActions r={r} canApprove={canApprove} busy={busy} viewer={viewer} keyFor={keyFor} run={run} /> },
              ]}
            />
          )
        }
      </HqQueryState>
    </>
  );
}

function LetterActions({ r, canApprove, busy, viewer, keyFor, run }: { r: LetterQueueItem; canApprove: boolean; busy: boolean; viewer: ReturnType<typeof useViewer>; keyFor: ReturnType<typeof useIdempotencyKey>; run: (w: () => Promise<unknown>, m: string) => Promise<void> }) {
  if (!canApprove) return LTR_STATUS[r.status];
  if (r.status === 'requested') {
    return (
      <span className="row">
        <Button disabled={busy} onClick={() => void run(() => api.approveEnrolmentLetter(viewer, r.id, r.rowVersion, keyFor(['la', r.id])), 'Letter issued.')}>Issue</Button>
        <Button disabled={busy} onClick={() => void run(() => api.rejectEnrolmentLetter(viewer, r.id, r.rowVersion, 'not_enrolled', keyFor(['lr', r.id])), 'Letter rejected.')}>Reject</Button>
      </span>
    );
  }
  if (r.status === 'issued') {
    return <Button disabled={busy} onClick={() => void run(() => api.revokeEnrolmentLetter(viewer, r.id, r.rowVersion, 'record_changed', keyFor(['lv', r.id])), 'Letter revoked.')}>Revoke</Button>;
  }
  return LTR_STATUS[r.status];
}
