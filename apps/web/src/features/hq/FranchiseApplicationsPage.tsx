'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, DataTable, EmptyState, StatusChip, TextArea } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { formatCalendarDay } from '@/lib/format';
import { api, ApiError } from '@/lib/api';
import { QueryState } from '@/lib/QueryState';
import { useDetail, useRows } from '@/lib/useApi';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { After, CheckRow, Columns, PageHead, Panel, type CheckState } from '@/layouts/Screen';
import type { ListRow } from '@/mocks/portal-data';

const STATUS_TONE: Record<string, 'warning' | 'neutral' | 'success'> = {
  'Checks in progress': 'warning',
  'Ready for decision': 'success',
};

/** A check's state from its word: passed, in progress, or not started. */
const stateOf = (value: string): CheckState =>
  value === 'Passed' ? 'done' : value === 'In progress' ? 'review' : 'todo';

const shortDay = formatCalendarDay;

/** The chosen application: its five checks and the decision (FMS-02; Decisions 9). */
function ApplicationPanel({ row }: { row: ListRow }) {
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const q = useDetail('application', row.id);
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async (action: 'approve' | 'decline') => {
    if (action === 'decline' && reason.trim().length < 20) {
      setError('Write at least one full sentence, 20 characters or more.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const body = action === 'decline' ? { reason: reason.trim() } : {};
      await api.runAction(
        'franchise-applications',
        row.id,
        action,
        body,
        viewer,
        keyFor([row.id, action, body]),
      );
      await client.invalidateQueries({ queryKey: ['rows', 'franchise-applications'] });
      setDone(action === 'approve' ? 'Contract offered.' : 'Application declined.');
    } catch (e) {
      setError(
        e instanceof ApiError ? e.message : 'We could not save this. Try again in a moment.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <QueryState q={q}>
      {(d) => {
        const passed = d.list.filter((c) => c.value === 'Passed').length;
        const mayOffer = row.allowedActions.includes('approve') && passed === d.list.length;
        return (
          <Panel
            eyebrow={[d.reference, d.appliedOn ? `applied ${shortDay(d.appliedOn)}` : null]
              .filter(Boolean)
              .join(' · ')}
            title={d.heading}
            subtitle={`${String(row.model)} · ${String(row.location ?? row.country)}`}
            label="Chosen application"
          >
            <ul className="screen-checks">
              {d.list.map((c) => (
                <CheckRow
                  key={c.label}
                  state={stateOf(c.value)}
                  title={c.label}
                  sub={c.detail}
                  status={null}
                />
              ))}
            </ul>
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
            {declining ? (
              <TextArea label="Reason for declining" value={reason} onChange={setReason} />
            ) : null}
            {mayOffer ? (
              <Banner tone="info" title="You will confirm it is you.">
                Offering a contract needs a fresh sign-in with your second step. If yours is not
                fresh, we take you to sign in again; then offer it once more.
              </Banner>
            ) : null}
            <Button
              variant="primary"
              disabled={!mayOffer || busy || declining}
              onClick={() => void run('approve')}
            >
              Offer a contract (after all {d.list.length} checks)
            </Button>
            <div className="screen-actions">
              {/* TODO(M1-42): asking the applicant for information comes with task 42's routes. */}
              <Button disabled>Ask for information</Button>
              {row.allowedActions.includes('decline') ? (
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() => (declining ? void run('decline') : setDeclining(true))}
                >
                  Decline
                </Button>
              ) : null}
            </div>
            <After>
              A contract is offered only after every check passes; a second HQ approver signs the
              agreement.
            </After>
          </Panel>
        );
      }}
    </QueryState>
  );
}

/**
 * Franchise applications, laid out as 07-franchise-and-hq page 07: the applicants, their checks
 * done and the chosen application's five checks with the decision. The server decides which
 * commands a person may run (`allowedActions`).
 */
export function FranchiseApplicationsPage() {
  const q = useRows('franchise-applications');
  const [chosenId, setChosenId] = useState<string | null>(null);
  return (
    <>
      <PageHead
        title="Franchise applications"
        meta="Every applicant goes through the same 5 checks before a contract can be offered."
      />
      <QueryState q={q}>
        {(rows) => {
          const chosen = rows.find((r) => r.id === chosenId) ?? rows[0];
          return rows.length === 0 ? (
            <EmptyState title="No applications" text="New applications appear here." />
          ) : (
            <Columns
              main={
                <DataTable<ListRow & Record<string, unknown>>
                  caption="Franchise applications"
                  rows={rows as (ListRow & Record<string, unknown>)[]}
                  columns={[
                    {
                      key: 'applicant',
                      label: 'Applicant',
                      render: (r) => (
                        <>
                          <button
                            type="button"
                            className="ivu-text-btn"
                            aria-pressed={chosen?.id === r.id}
                            onClick={() => setChosenId(r.id)}
                          >
                            <strong>{String(r.applicant)}</strong>
                          </button>
                          <br />
                          <span className="muted">{String(r.location ?? r.country)}</span>
                        </>
                      ),
                    },
                    { key: 'model', label: 'Type' },
                    { key: 'checks', label: 'Checks done' },
                    {
                      key: 'status',
                      label: 'Status',
                      render: (r) => (
                        <StatusChip tone={STATUS_TONE[String(r.status)] ?? 'neutral'}>
                          {String(r.status)}
                        </StatusChip>
                      ),
                    },
                  ]}
                />
              }
              side={chosen ? <ApplicationPanel key={chosen.id} row={chosen} /> : null}
            />
          );
        }}
      </QueryState>
    </>
  );
}
