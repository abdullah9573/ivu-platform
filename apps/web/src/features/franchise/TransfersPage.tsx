'use client';

import type { TenantTransfer, TransferCommentCode, TransferDeclineReason } from '@ivu/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Select,
  StatusChip,
  type DataTableColumn,
} from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { transfersKey, useTenantTransfers } from './centre-queries';
import { errorText, Failed, Loaded, PageHead, Saved, useWriteKey } from './ui';

/** Words and colours for transfer statuses (sis transfers contract). */
type Tone = 'info' | 'warning' | 'success' | 'neutral' | 'danger';
const STATUS: Record<TenantTransfer['status'], [string, Tone]> = {
  requested: ['Waiting for an answer', 'warning'],
  accepted: ['Waiting for headquarters', 'info'],
  declined: ['Declined', 'neutral'],
  approved: ['Approved', 'success'],
  completed: ['Completed', 'success'],
  rejected: ['Rejected by headquarters', 'danger'],
};

/** Why the receiving franchise declines: codes only (AUD-5). */
const DECLINE_REASONS: { value: TransferDeclineReason; label: string }[] = [
  { value: 'no_capacity', label: 'We have no place for this student' },
  { value: 'program_not_offered', label: 'We do not offer this programme' },
  { value: 'location_not_served', label: 'We do not serve the student’s location' },
  { value: 'other_reason', label: 'Another reason (headquarters will ask)' },
];

/** What the sending franchise may say: it can never refuse a transfer (OPS-06). */
const COMMENTS: { value: TransferCommentCode; label: string }[] = [
  { value: 'no_objection', label: 'No objection' },
  { value: 'outstanding_coursework', label: 'Coursework is still outstanding' },
  { value: 'outstanding_balance', label: 'A balance is still outstanding' },
  { value: 'support_needs_handover', label: 'Support needs must be handed over' },
  { value: 'other_matter', label: 'Another matter (headquarters will ask)' },
];

/** One action on one transfer. */
export type Step = { transfer: TenantTransfer; action: 'accept' | 'decline' | 'comment' };

/** The words of one dialog. */
const STEP_TEXT: Record<
  Step['action'],
  { title: string; text: string; button: string; done: string }
> = {
  accept: {
    title: 'Accept this transfer',
    text: 'Headquarters gives the final approval. The student keeps access to all their records.',
    button: 'Accept transfer',
    done: 'Transfer accepted. Headquarters approves it next.',
  },
  decline: {
    title: 'Decline this transfer',
    text: 'The student stays with their current centre. Headquarters is told your reason.',
    button: 'Decline transfer',
    done: 'Transfer declined.',
  },
  comment: {
    title: 'Comment on this transfer',
    text: 'You can comment once, before the deadline. A comment never stops the transfer.',
    button: 'Send comment',
    done: 'Comment sent to headquarters.',
  },
};

/** The answer and send of one transfer step; the API decides the next status. */
function useStepSend(step: Step, onDone: (done: string) => void) {
  const viewer = useViewer();
  const client = useQueryClient();
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [failed, setFailed] = useState('');
  const [busy, setBusy] = useState(false);
  const [key, afterError] = useWriteKey();
  const id = step.transfer.id;

  const send = async () => {
    if (step.action !== 'accept' && !code) {
      setError('Choose an answer.');
      return;
    }
    setError('');
    setFailed('');
    setBusy(true);
    try {
      if (step.action === 'accept') await api.acceptTransfer(viewer, id, key);
      else if (step.action === 'decline')
        await api.declineTransfer(viewer, id, { reasonCode: code as TransferDeclineReason }, key);
      else
        await api.commentOnTransfer(viewer, id, { commentCode: code as TransferCommentCode }, key);
      await client.invalidateQueries({ queryKey: transfersKey(viewer.tenantId) });
      onDone(STEP_TEXT[step.action].done);
    } catch (e) {
      afterError(e);
      setFailed(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return { code, setCode, error, failed, busy, send };
}

function StepDialog({
  step,
  onClose,
  onDone,
}: {
  step: Step;
  onClose: () => void;
  onDone: (done: string) => void;
}) {
  const { code, setCode, error, failed, busy, send } = useStepSend(step, onDone);
  const words = STEP_TEXT[step.action];

  return (
    <Dialog open title={words.title} onClose={onClose}>
      <p>{words.text}</p>
      {step.action === 'decline' ? (
        <Select
          label="Reason"
          value={code}
          error={error}
          onChange={setCode}
          options={DECLINE_REASONS}
        />
      ) : null}
      {step.action === 'comment' ? (
        <Select
          label="Your comment"
          value={code}
          error={error}
          onChange={setCode}
          options={COMMENTS}
        />
      ) : null}
      {failed ? <Failed message={failed} /> : null}
      <div className="row">
        <Button variant="primary" onClick={() => void send()} disabled={busy}>
          {busy ? 'Saving' : words.button}
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}

/** The actions this franchise may take on a transfer; the API decides again. */
export function actionsOf(t: TenantTransfer): Step['action'][] {
  if (t.direction === 'incoming') return t.status === 'requested' ? ['accept', 'decline'] : [];
  // The sending franchise may comment once, while requested or accepted, before the deadline.
  const live = t.status === 'requested' || t.status === 'accepted';
  const open = live && t.senderCommentCode === null && Date.now() < Date.parse(t.commentDeadline);
  return open ? ['comment'] : [];
}

const ACTION_LABEL: Record<Step['action'], string> = {
  accept: 'Accept',
  decline: 'Decline',
  comment: 'Comment',
};

/** The table columns, with the actions this franchise may take on each transfer. */
function transferColumns(
  onStep: (transfer: TenantTransfer, action: Step['action']) => void,
): DataTableColumn<TenantTransfer & Record<string, unknown>>[] {
  return [
    {
      key: 'direction',
      label: 'Direction',
      render: (t) => (t.direction === 'incoming' ? 'Coming to you' : 'Leaving you'),
    },
    {
      key: 'studentId',
      label: 'Student',
      render: (t) => `Student …${t.studentId.slice(-4)}`,
    },
    { key: 'requestedAt', label: 'Requested', render: (t) => formatDate(t.requestedAt) },
    {
      key: 'commentDeadline',
      // The comment window is the sending franchise's; the receiving one has no deadline.
      label: 'Comment by',
      render: (t) => (t.direction === 'outgoing' ? formatDate(t.commentDeadline) : '—'),
    },
    {
      key: 'status',
      label: 'Status',
      render: (t) => {
        const [word, tone] = STATUS[t.status];
        return <StatusChip tone={tone}>{word}</StatusChip>;
      },
    },
    {
      key: '_actions',
      label: 'Action',
      render: (t) => {
        const actions = actionsOf(t);
        if (actions.length === 0)
          return t.senderCommentCode ? <span className="muted">Comment sent</span> : '—';
        return (
          <div className="row">
            {actions.map((action) => (
              <Button key={action} onClick={() => onStep(t, action)}>
                {ACTION_LABEL[action]}
              </Button>
            ))}
          </div>
        );
      },
    },
  ];
}

/**
 * Student transfers of the franchise (SRS OPS-06; screen plan CEN-06; design system and screen
 * design 07 page 04). The receiving franchise accepts or declines an incoming transfer; the
 * sending franchise may comment once before the deadline but never refuse; headquarters gives
 * the final approval. Moving a student moves who can see the record; the record is never copied.
 */
export function TransfersPage() {
  const q = useTenantTransfers();
  const [step, setStep] = useState<Step | null>(null);
  const [done, setDone] = useState('');
  const items = q.data?.items ?? [];

  const columns = transferColumns((transfer, action) => {
    setDone('');
    setStep({ transfer, action });
  });

  return (
    <>
      <PageHead
        title="Student transfers"
        sub="Moving a student changes which centre can see their record. The record itself is never copied."
      />
      <p>
        Accept or decline a transfer coming to you. For a student leaving you, you can comment once
        before the deadline. Headquarters gives the final approval.
      </p>
      {done ? <Saved title={done} /> : null}
      {step ? (
        <StepDialog
          step={step}
          onClose={() => setStep(null)}
          onDone={(words) => {
            setStep(null);
            setDone(words);
          }}
        />
      ) : null}
      <Loaded q={q} back="/franchise" backLabel="Go to the dashboard">
        {() =>
          items.length === 0 ? (
            <EmptyState
              title="No transfers"
              text="Transfers to and from your centre appear here."
            />
          ) : (
            <DataTable columns={columns} rows={items.map((t) => ({ ...t }))} caption="Transfers" />
          )
        }
      </Loaded>
    </>
  );
}
