'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, DataTable, StatTile, StatusChip, TextArea } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { LOCKED_NOTE, useLaterPhaseMode } from '@/features/later-phase/LaterPhaseMode';
import { SAMPLE_FINANCE, SAMPLE_REFUND_DETAILS } from '@/features/later-phase/samples';
import { api, ApiError } from '@/lib/api';
import { formatMinor, formatTime } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { usePhaseQuery, useRows } from '@/lib/useApi';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import {
  After,
  Columns,
  Facts,
  Note,
  PageHead,
  Panel,
  SectionHead,
  StatRow,
} from '@/layouts/Screen';
import type { ListRow } from '@/mocks/portal-data';
import { RequestedBy } from '@/features/hq/ApprovalQueue';
import { personLabel } from '@/features/hq/approvals';
import type { FinanceAttention, FinancePayment } from './model';

const KIND_TONE: Record<FinanceAttention['kind'], 'info' | 'warning' | 'success' | 'danger'> = {
  Approve: 'info',
  Match: 'warning',
  Aid: 'success',
  Alert: 'danger',
};

/** A share in basis points with one decimal at most: 9960 reads "99.6%". */
const share = (bp: number) => `${bp / 100}%`;

/** A large amount as the design shows it: millions with one decimal, from exact minor units. */
function short(minor: string, currency: string): string {
  const full = formatMinor(minor, currency).replace(`${currency} `, '');
  const whole = full.split('.')[0] ?? full;
  const digits = whole.replace(/,/g, '').replace('-', '');
  if (digits.length < 7) return whole;
  const millions = digits.slice(0, -6);
  const tenth = digits.slice(-6, -5);
  return `${whole.startsWith('-') ? '-' : ''}${millions}.${tenth}M`;
}

/**
 * The refund waiting for its second approval (CMS-FIN-03: two different people approve every
 * refund). The buttons show only when the server offers the command (`allowedActions`), so the
 * person who asked never sees them; on a locked later-phase page they stay disabled.
 */
function RefundPanel({
  refund,
  currency,
  onDecide,
}: {
  refund: ListRow;
  currency: string;
  /** Keeps the panel on this refund once it is decided, so its result stays beside it. */
  onDecide: () => void;
}) {
  const viewer = useViewer();
  const client = useQueryClient();
  const { locked, staticSample } = useLaterPhaseMode();
  const detail = usePhaseQuery(
    `refund-${refund.id}`,
    (v) => api.refundDetail(v, refund.id),
    () => SAMPLE_REFUND_DETAILS[refund.id] ?? SAMPLE_REFUND_DETAILS['sample-rf1']!,
  );
  const keyFor = useIdempotencyKey();
  const [sendingBack, setSendingBack] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [busy, setBusy] = useState(false);
  const may = (action: string) =>
    !locked && !staticSample && refund.allowedActions.includes(action);

  const run = async (action: 'approve' | 'decline') => {
    if (action === 'decline' && reason.trim().length < 20) {
      setError('Write at least one full sentence, 20 characters or more.');
      return;
    }
    onDecide();
    setBusy(true);
    setError('');
    try {
      const body = action === 'decline' ? { reason: reason.trim() } : {};
      await api.runAction(
        'finance/refunds',
        refund.id,
        action,
        body,
        viewer,
        keyFor([refund.id, action, body]),
      );
      await client.invalidateQueries({ queryKey: ['rows', 'finance/refunds'] });
      setDone(action === 'approve' ? 'Refund approved.' : 'Refund sent back.');
    } catch (e) {
      setError(
        e instanceof ApiError ? e.message : 'We could not save this. Try again in a moment.',
      );
    } finally {
      setBusy(false);
    }
  };

  const amount = formatMinor(
    String(refund.amountMinor ?? '0'),
    String(refund.currency ?? currency),
  );
  return (
    <Panel
      boxed
      eyebrow="Refund · second approval"
      title={`${amount} to ${String(refund.student)}`}
      label="Refund waiting for approval"
    >
      <QueryState q={detail}>
        {(d) => (
          <Facts
            rows={[
              ['Reason', d.reason],
              ['Policy', d.policy],
              ['Paid to', d.paidTo],
              ['First approval', d.firstApproval],
            ]}
          />
        )}
      </QueryState>
      {refund.requestedById && refund.requestedAt ? (
        <RequestedBy
          by={String(refund.requestedById)}
          at={String(refund.requestedAt ?? '')}
          viewerId={viewer.personId}
        />
      ) : null}
      <Note>
        Two different people must approve every refund. The ledger entry is posted only after your
        approval.
      </Note>
      {done ? (
        <div role="status">
          <Banner tone="success" title={done}>
            The decision is saved and recorded with your name.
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
      {sendingBack ? (
        <TextArea label="Why you are sending it back" value={reason} onChange={setReason} />
      ) : null}
      {locked || staticSample ? (
        <>
          <div className="screen-actions">
            <Button variant="primary" disabled>
              Approve refund
            </Button>
            <Button disabled>Send back</Button>
          </div>
          <After>{LOCKED_NOTE}</After>
        </>
      ) : may('approve') || may('decline') ? (
        <>
          {may('approve') ? (
            <Banner tone="info" title="You will confirm it is you.">
              Approving a refund needs a fresh sign-in with your second step. If yours is not fresh,
              we take you to sign in again; then approve it once more.
            </Banner>
          ) : null}
          <div className="screen-actions">
            {may('approve') && !sendingBack ? (
              <Button variant="primary" disabled={busy} onClick={() => void run('approve')}>
                Approve refund
              </Button>
            ) : null}
            {may('decline') ? (
              <Button
                disabled={busy}
                onClick={() => (sendingBack ? void run('decline') : setSendingBack(true))}
              >
                Send back
              </Button>
            ) : null}
          </div>
        </>
      ) : refund.requestedById === viewer.personId ? (
        <After>You asked for this refund, so another authorised person approves it.</After>
      ) : null}
    </Panel>
  );
}

/**
 * Finance, laid out as 06-staff-portal page 02: the month's figures, what needs attention, the
 * refund waiting for a second approval and the latest payments (CMS-FIN-01..04). A later-phase
 * page: outside mock mode it shows static sample content with every action locked.
 */
export function FinanceOfficePage() {
  const { locked } = useLaterPhaseMode();
  const viewer = useViewer();
  const q = usePhaseQuery(
    'finance-overview',
    (v) => api.financeOverview(v),
    () => SAMPLE_FINANCE,
  );
  const refunds = useRows('finance/refunds');
  const [chosenId, setChosenId] = useState<string | null>(null);
  return (
    <QueryState q={q}>
      {(f) => {
        const queue = (refunds.data ?? []).filter((r) => r.status === 'Waiting for approval');
        const waiting = (refunds.data ?? []).find((r) => r.id === chosenId) ?? queue[0];
        return (
          <>
            <PageHead
              title="Finance"
              meta={`${f.period} · All amounts in ${f.currency} · Ledger updated ${formatTime(f.ledgerUpdatedAt)} (your time)`}
              actions={
                <>
                  <Button disabled>Reports</Button>
                  <Button variant="primary" disabled>
                    Create invoice
                  </Button>
                </>
              }
            />
            {locked ? null : (
              <After>Reports and invoices open with the finance release. {LOCKED_NOTE}</After>
            )}
            <StatRow label="Finance figures">
              <StatTile
                label="Collected this month"
                value={short(f.collectedMinor, f.currency)}
                note={`${share(f.collectedShareBp)} of expected`}
                trend="good"
              />
              <StatTile
                label="Still to collect"
                value={short(f.toCollectMinor, f.currency)}
                note={`${f.toCollectStudents} students`}
              />
              <StatTile
                label="Overdue over 30 days"
                value={short(f.overdueMinor, f.currency)}
                note={`${f.overdueStudents} students`}
                trend="bad"
              />
              <StatTile
                label="Bank vs ledger"
                value={share(f.bankMatchBp)}
                note={`${f.notMatched} items not matched`}
                trend="warn"
              />
            </StatRow>
            <Columns
              main={
                <section className="app-group" aria-label="Needs your attention">
                  <SectionHead title="Needs your attention" right={`${f.attention.length} items`} />
                  <ul className="screen-attention">
                    {f.attention.map((a) => (
                      <li key={a.id}>
                        <StatusChip tone={KIND_TONE[a.kind]}>{a.kind}</StatusChip>
                        <span>
                          <strong>{a.title}</strong>
                          <span className="muted">{a.detail}</span>
                        </span>
                        <span className="muted">{a.action}</span>
                      </li>
                    ))}
                  </ul>
                  {queue.length > 1 ? (
                    <>
                      <SectionHead title="Refunds waiting for approval" right={`${queue.length}`} />
                      <ul className="screen-attention">
                        {queue.map((r) => (
                          <li key={r.id}>
                            <StatusChip tone="info">Approve</StatusChip>
                            <span>
                              <strong>
                                {formatMinor(
                                  String(r.amountMinor),
                                  String(r.currency ?? f.currency),
                                )}{' '}
                                to {String(r.student)}
                              </strong>
                              <span className="muted">
                                Requested by{' '}
                                {personLabel(String(r.requestedById ?? ''), viewer.personId)}
                              </span>
                            </span>
                            <button
                              type="button"
                              className="ivu-text-btn"
                              aria-pressed={waiting?.id === r.id}
                              onClick={() => setChosenId(r.id)}
                            >
                              Review
                            </button>
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : null}
                </section>
              }
              side={
                waiting ? (
                  <RefundPanel
                    key={waiting.id}
                    refund={waiting}
                    currency={f.currency}
                    onDecide={() => setChosenId(waiting.id)}
                  />
                ) : null
              }
            />
            <section className="app-group" aria-label="Latest payments">
              <SectionHead title="Latest payments" />
              <DataTable<FinancePayment & Record<string, unknown>>
                caption="Latest payments"
                rows={f.payments as (FinancePayment & Record<string, unknown>)[]}
                columns={[
                  { key: 'at', label: 'Time', render: (p) => `${formatTime(p.at)} (your time)` },
                  { key: 'student', label: 'Student' },
                  { key: 'method', label: 'Method' },
                  {
                    key: 'amountMinor',
                    label: 'Amount',
                    align: 'right',
                    render: (p) => (
                      <strong>
                        {formatMinor(p.amountMinor, f.currency).replace(`${f.currency} `, '')}
                      </strong>
                    ),
                  },
                  {
                    key: 'ledger',
                    label: 'Ledger',
                    render: (p) => (
                      <StatusChip tone={p.ledger === 'Posted' ? 'success' : 'warning'}>
                        {p.ledger}
                      </StatusChip>
                    ),
                  },
                ]}
              />
            </section>
          </>
        );
      }}
    </QueryState>
  );
}
