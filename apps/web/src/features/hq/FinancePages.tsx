'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import {
  Banner,
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Select,
  StatTile,
  StatusChip,
  TextField,
} from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatDateTime, formatMinor } from '@/lib/format';
import { ApprovalQueue } from './ApprovalQueue';
import { PageHead } from '@/layouts/Screen';
import type { FeeScheduleVersion, MatchBody, UnmatchedLine } from './model';
import { HqQueryState, HubPage, useHqQuery } from './shared';

/** A calendar date from the API (`YYYY-MM-DD`), shown as that day wherever the reader is. */
const formatCalendarDate = (day: string): string =>
  /^\d{4}-\d{2}-\d{2}$/.test(day) ? formatDate(`${day}T00:00:00Z`, 'UTC') : '—';

/** Finance: the hub of fee approval, reconciliation and settlements (task 43). */
export function FinanceHub() {
  return (
    <HubPage
      title="Finance"
      intro="Prices and money that need a second person or a closer look."
      links={[
        {
          href: '/hq/finance/fees',
          label: 'Fee approval',
          text: 'New fee versions from headquarters and franchises. A price applies only once approved.',
        },
        {
          href: '/hq/finance/reconciliation',
          label: 'Reconciliation',
          text: 'Provider statement lines that no rule matched, and accounts that do not balance.',
        },
        {
          href: '/hq/settlements',
          label: 'Settlements',
          text: 'Royalty statements from each franchise.',
        },
      ]}
    />
  );
}

const FEE_KIND: Record<string, string> = {
  tuition: 'Tuition',
  application: 'Application fee',
  royalty: 'Royalty',
  marketing: 'Marketing',
  service: 'Service fee',
  initial: 'Initial fee',
  renewal: 'Renewal fee',
  per_student: 'Per-student charge',
};
const FEE_WORD = {
  submitted: 'Waiting for approval',
  approved: 'Approved',
  rejected: 'Rejected',
} as const;
const FEE_TONE = { submitted: 'warning', approved: 'success', rejected: 'neutral' } as const;

/**
 * Fee approval (task 18; CMS-FIN-01, FINF-01, DM-2): a fee schedule version, including a
 * franchise's local tuition, takes effect only after a second person approves it. Amounts are the
 * API's minor units, shown with their currency and never turned into floating point numbers.
 */
export function FeesPage() {
  const viewer = useViewer();
  const q = useHqQuery('fee-schedule-versions', (v) => api.feeScheduleVersions(v));
  return (
    <>
      <PageHead
        title="Fee approval"
        meta="A new price applies only after a second person approves it. Invoices already issued keep the price they were issued with."
      />
      <HqQueryState q={q}>
        {(page) => (
          <ApprovalQueue<FeeScheduleVersion & Record<string, unknown>>
            caption="Fee versions"
            more={page.nextCursor !== null}
            rows={page.items as (FeeScheduleVersion & Record<string, unknown>)[]}
            queryKey={['hq', 'fee-schedule-versions']}
            permission="finance.fee_schedule.approve"
            facts={(f) => ({
              requestedBy: f.requestedBy,
              requestedAt: f.requestedAt,
              aboutPersonId: null,
              pending: f.status === 'submitted',
            })}
            status={(f) => <StatusChip tone={FEE_TONE[f.status]}>{FEE_WORD[f.status]}</StatusChip>}
            eyebrow="Fee version"
            title={(f) => `${f.scheduleName}, version ${f.versionNo}`}
            details={(f) => [
              ['Set by', f.ownerName],
              ['Programme', f.programTitle],
              ['Applies from', formatCalendarDate(f.effectiveFrom)],
              ...f.items.map((i): [string, string] => [
                FEE_KIND[i.kind] ?? i.kind,
                formatMinor(i.amountMinor, i.currency),
              ]),
            ]}
            rule="Two different people: a new price applies only after a second person approves it. Invoices already issued keep the price they were issued with."
            columns={[
              { key: 'ownerName', label: 'Set by' },
              {
                key: 'effectiveFrom',
                label: 'Applies from',
                render: (f) => formatCalendarDate(f.effectiveFrom),
              },
              {
                key: 'items',
                label: 'Prices',
                render: (f) => (
                  <ul className="plain-list">
                    {f.items.map((i) => (
                      <li key={i.kind}>
                        {FEE_KIND[i.kind] ?? i.kind}: {formatMinor(i.amountMinor, i.currency)}
                      </li>
                    ))}
                  </ul>
                ),
              },
            ]}
            actions={[
              {
                id: 'approve',
                label: 'Approve fees',
                text: 'New invoices use these prices from the date shown. Invoices already issued do not change.',
                stepUp: true,
                done: 'Fees approved.',
              },
              {
                id: 'reject',
                label: 'Reject fees',
                text: 'The current prices stay. The person who submitted them is told.',
                done: 'Fees rejected.',
              },
            ]}
            run={(f, action, _reason, key) =>
              api.decideFeeScheduleVersion(
                viewer,
                f,
                action.id === 'approve' ? 'approve' : 'reject',
                key,
              )
            }
            emptyTitle="No fees waiting"
            emptyText="New fee versions appear here when someone submits them."
          />
        )}
      </HqQueryState>
    </>
  );
}

const LINE_KIND: Record<UnmatchedLine['kind'], string> = {
  charge: 'Payment',
  refund: 'Refund',
  fee: 'Provider fee',
  payout: 'Payout',
  dispute: 'Dispute',
  adjustment: 'Adjustment',
};
const LINE_WORD = {
  unmatched: 'Not matched',
  matched: 'Matched',
  investigating: 'Being checked',
} as const;
const LINE_TONE = { unmatched: 'warning', matched: 'success', investigating: 'info' } as const;

/** Matches one line by hand: what it is, by type and reference. The server checks the amount. */
function MatchDialog({ line, onClose }: { line: UnmatchedLine; onClose: () => void }) {
  const viewer = useViewer();
  const client = useQueryClient();
  const [matchedType, setType] = useState<MatchBody['matchedType'] | ''>('');
  const [matchedId, setId] = useState('');
  const [error, setError] = useState('');
  const keyFor = useIdempotencyKey();
  const send = useMutation({
    mutationFn: () => {
      const body = { matchedType: matchedType as MatchBody['matchedType'], matchedId };
      return api.matchStatementLine(viewer, line.id, body, keyFor([line.id, body]));
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['hq', 'reconciliation'] });
      onClose();
    },
  });
  const submit = () => {
    if (!matchedType || !/^[A-Za-z0-9_-]{3,64}$/.test(matchedId)) {
      setError(
        'Choose what the line is and enter its reference, like pay_0001 or a journal entry ID.',
      );
      return;
    }
    setError('');
    send.mutate();
  };
  return (
    <Dialog open title="Match this line" onClose={onClose}>
      <p>
        {line.statementRef}, line {line.lineNo}: {formatMinor(line.amountMinor, line.currency)}. We
        check that the amount and currency agree before the match is saved.
      </p>
      <Select
        label="What the line is"
        value={matchedType}
        onChange={(v) => setType(v as MatchBody['matchedType'] | '')}
        options={[
          { value: 'payment', label: 'A payment' },
          { value: 'refund', label: 'A refund' },
          { value: 'dispute', label: 'A dispute' },
          { value: 'payout', label: 'A payout' },
          { value: 'journal_entry', label: 'A journal entry, such as a provider fee' },
        ]}
      />
      <TextField
        label="Reference"
        value={matchedId}
        error={error}
        onChange={(e) => setId(e.target.value.trim())}
      />
      {send.error ? (
        <div role="alert">
          <Banner tone="danger" title="This was not saved.">
            {send.error instanceof ApiError ? send.error.message : 'Try again in a moment.'}
          </Banner>
        </div>
      ) : null}
      <div className="row">
        <Button variant="primary" disabled={send.isPending} onClick={submit}>
          {send.isPending ? 'Saving' : 'Match line'}
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}

/**
 * The reconciliation queue (task 32; FINF-04, FINF-05): statement lines no rule matched, for a
 * finance officer, and an alert when a provider clearing account does not net to zero.
 */
export function ReconciliationPage() {
  const viewer = useViewer();
  const client = useQueryClient();
  const q = useHqQuery('reconciliation', (v) => api.reconciliationQueue(v));
  const [matching, setMatching] = useState<UnmatchedLine | null>(null);
  // One idempotency key per line: a retried click reuses it (CMS-FIN-02).
  const keys = useRef(new Map<string, string>());
  const keyFor = (id: string) => {
    const key = keys.current.get(id) ?? crypto.randomUUID();
    keys.current.set(id, key);
    return key;
  };
  const investigate = useMutation({
    mutationFn: (line: UnmatchedLine) =>
      api.investigateStatementLine(viewer, line.id, keyFor(line.id)),
    onSuccess: () => client.invalidateQueries({ queryKey: ['hq', 'reconciliation'] }),
  });
  return (
    <>
      <PageHead
        title="Reconciliation"
        meta="Lines from payment provider statements that no rule matched. Match each one, or mark it to be checked."
      />
      <HqQueryState q={q}>
        {(queue) => {
          // The server decides the alert (task 32); the screen only shows it.
          const offBalance = queue.runs.filter((r) => r.alert);
          return (
            <>
              {offBalance.length > 0 ? (
                <Banner tone="warning" title="A clearing account does not balance.">
                  {offBalance
                    .map(
                      (r) =>
                        `${r.providerAccount}: ${formatMinor(r.clearingBalanceMinor, r.currency)}`,
                    )
                    .join('; ')}
                  . Match the open lines below; the alert stays until the account nets to zero.
                </Banner>
              ) : null}
              <section className="app-group" aria-label="Latest runs">
                <h2>Latest runs</h2>
                <div className="row">
                  {queue.runs.map((r) => (
                    <StatTile
                      key={r.id}
                      label={r.providerAccount}
                      value={`${r.unmatchedCount} not matched`}
                      note={`Clearing ${formatMinor(r.clearingBalanceMinor, r.currency)}, ${formatDateTime(r.runAt)}`}
                      trend={r.alert ? 'bad' : 'good'}
                    />
                  ))}
                </div>
              </section>
              {investigate.error ? (
                <div role="alert">
                  <Banner tone="danger" title="This was not saved.">
                    {investigate.error instanceof ApiError
                      ? investigate.error.message
                      : 'Try again in a moment.'}
                  </Banner>
                </div>
              ) : null}
              <section className="app-group" aria-label="Lines to match">
                <h2>Lines to match</h2>
                {queue.lines.items.length === 0 ? (
                  <EmptyState
                    title="Every line is matched"
                    text="New lines appear after each import."
                  />
                ) : (
                  <DataTable<UnmatchedLine & Record<string, unknown>>
                    caption="Statement lines to match"
                    rows={queue.lines.items as (UnmatchedLine & Record<string, unknown>)[]}
                    columns={[
                      {
                        key: 'statementRef',
                        label: 'Statement line',
                        render: (l) => (
                          <>
                            {l.statementRef}, line {l.lineNo}
                            <br />
                            <span className="muted">{l.providerRef}</span>
                          </>
                        ),
                      },
                      { key: 'kind', label: 'Type', render: (l) => LINE_KIND[l.kind] },
                      {
                        key: 'amountMinor',
                        label: 'Amount',
                        align: 'right',
                        render: (l) => formatMinor(l.amountMinor, l.currency),
                      },
                      {
                        key: 'bookedOn',
                        label: 'Booked',
                        render: (l) => formatCalendarDate(l.bookedOn),
                      },
                      {
                        key: 'status',
                        label: 'Status',
                        render: (l) => (
                          <StatusChip tone={LINE_TONE[l.status]}>{LINE_WORD[l.status]}</StatusChip>
                        ),
                      },
                      {
                        key: '_action',
                        label: 'Action',
                        render: (l) =>
                          l.status === 'matched' ? (
                            '—'
                          ) : (
                            <span className="row">
                              <Button onClick={() => setMatching(l)}>Match line</Button>
                              {l.status === 'unmatched' ? (
                                <Button
                                  disabled={investigate.isPending}
                                  onClick={() => investigate.mutate(l)}
                                >
                                  Mark to check
                                </Button>
                              ) : null}
                            </span>
                          ),
                      },
                    ]}
                  />
                )}
              </section>
            </>
          );
        }}
      </HqQueryState>
      {matching ? <MatchDialog line={matching} onClose={() => setMatching(null)} /> : null}
    </>
  );
}
