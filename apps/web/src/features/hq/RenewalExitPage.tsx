'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, DataTable, Dialog, EmptyState, StatusChip, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { CheckRow, PageHead } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { formatCalendarDay, formatDateTime } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState, useHqQuery } from './shared';

const EXIT_TONE = {
  pending_approval: 'warning',
  approved: 'info',
  offboarding: 'info',
  closed: 'success',
} as const;

/** Franchise renewals, remediation, exit cases, offboarding and drill records (task 62). */
export function RenewalExitPage() {
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const renewalsQ = useHqQuery('renewal-cases', (v) => api.renewalCases(v));
  const exitsQ = useHqQuery('exit-cases', (v) => api.exitCases(v));

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [remediatingId, setRemediatingId] = useState<string | null>(null);
  const [remediationNote, setRemediationNote] = useState('');
  const [openingExit, setOpeningExit] = useState(false);
  const [exitTenant, setExitTenant] = useState('');
  const [exitReason, setExitReason] = useState('');

  const refresh = () => client.invalidateQueries({ queryKey: ['hq'] });

  const run = async (work: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setError('');
    try {
      await work();
      await refresh();
      setDone(message);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not save this. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHead
        title="Renewals, exit and offboarding"
        meta="Agreement renewal reminders, remediation plans, two-person exit approval and offboarding."
        actions={
          <Button variant="primary" onClick={() => setOpeningExit(true)}>
            Start exit case
          </Button>
        }
      />
      {done ? (
        <div role="status">
          <Banner tone="success" title={done}>
            Saved to the franchise record.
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

      <section className="app-group" aria-label="Renewals and remediation">
        <h2>Renewal reminders</h2>
        <HqQueryState q={renewalsQ}>
          {(rows) =>
            rows.length === 0 ? (
              <EmptyState title="No upcoming renewals" text="Renewal reminders appear here." />
            ) : (
              <DataTable
                caption="Renewal cases"
                rows={rows.map((r) => ({ ...r }))}
                columns={[
                  { key: 'franchiseName', label: 'Franchise' },
                  {
                    key: 'expiresOn',
                    label: 'Expires',
                    render: (r) => formatCalendarDay(r.expiresOn),
                  },
                  { key: 'status', label: 'Status' },
                  {
                    key: 'remediationNote',
                    label: 'Remediation',
                    render: (r) => r.remediationNote ?? 'None',
                  },
                  {
                    key: 'id',
                    label: 'Action',
                    render: (r) => (
                      <Button
                        disabled={busy}
                        onClick={() => {
                          setRemediationNote(r.remediationNote ?? '');
                          setRemediatingId(r.id);
                        }}
                      >
                        Add remediation
                      </Button>
                    ),
                  },
                ]}
              />
            )
          }
        </HqQueryState>
      </section>

      <section className="app-group" aria-label="Exit and offboarding cases">
        <h2>Exit and offboarding</h2>
        <HqQueryState q={exitsQ}>
          {(cases) =>
            cases.length === 0 ? (
              <EmptyState title="No exit cases" text="Franchise exit cases appear here." />
            ) : (
              cases.map((ex) => (
                <div key={ex.id} className="app-group">
                  <div className="row">
                    <h3>{ex.franchiseName}</h3>
                    <StatusChip tone={EXIT_TONE[ex.status]}>{ex.status.replaceAll('_', ' ')}</StatusChip>
                  </div>
                  <p className="muted">
                    {ex.reason} · {ex.drillRecordedAt ? `Drill recorded ${formatDateTime(ex.drillRecordedAt)}` : 'No drill recorded yet'}
                  </p>
                  <ul className="screen-checks">
                    {ex.checklist.map((c) => (
                      <CheckRow
                        key={c.id}
                        state={c.done ? 'done' : 'todo'}
                        title={c.title}
                        sub={c.done ? 'Complete' : 'Waiting'}
                        status={null}
                      />
                    ))}
                  </ul>
                  <div className="row">
                    {ex.status === 'pending_approval' && ex.requestedBy !== viewer.personId ? (
                      <Button
                        variant="primary"
                        disabled={busy}
                        onClick={() =>
                          void run(
                            () => api.approveExitCase(viewer, ex.id, keyFor(['exit-app', ex.id])),
                            'Exit case approved.',
                          )
                        }
                      >
                        Approve exit (step-up)
                      </Button>
                    ) : null}
                    {ex.status === 'offboarding' ? (
                      <>
                        {ex.checklist.map((c) => (
                          <Button
                            key={c.id}
                            disabled={busy}
                            onClick={() =>
                              void run(
                                () =>
                                  api.toggleOffboardingCheck(
                                    viewer,
                                    ex.id,
                                    c.id,
                                    keyFor(['chk', ex.id, c.id, c.done]),
                                  ),
                                'Offboarding check updated.',
                              )
                            }
                          >
                            {c.done ? `Reopen: ${c.title}` : `Complete: ${c.title}`}
                          </Button>
                        ))}
                        <Button
                          variant="primary"
                          disabled={
                            busy ||
                            ex.checklist.some((c) => !c.done) ||
                            ex.requestedBy === viewer.personId
                          }
                          onClick={() =>
                            void run(
                              () => api.reviewOffboarding(viewer, ex.id, keyFor(['rev', ex.id])),
                              'Independent offboarding review complete.',
                            )
                          }
                        >
                          Complete independent review
                        </Button>
                      </>
                    ) : null}
                    <Button
                      disabled={busy}
                      onClick={() =>
                        void run(
                          () => api.recordExitDrill(viewer, ex.id, keyFor(['drill', ex.id])),
                          'Exit drill recorded.',
                        )
                      }
                    >
                      Record drill
                    </Button>
                  </div>
                </div>
              ))
            )
          }
        </HqQueryState>
      </section>

      <Dialog
        open={Boolean(remediatingId)}
        title="Add remediation note"
        onClose={() => setRemediatingId(null)}
      >
        <TextField
          label="Remediation plan"
          value={remediationNote}
          onChange={(e) => setRemediationNote(e.target.value)}
        />
        <div className="row">
          <Button
            variant="primary"
            disabled={busy || !remediationNote.trim()}
            onClick={() =>
              remediatingId &&
              void run(
                async () => {
                  const res = await api.saveRemediation(
                    viewer,
                    remediatingId,
                    remediationNote,
                    keyFor(['rem', remediatingId, remediationNote]),
                  );
                  setRemediatingId(null);
                  return res;
                },
                'Remediation note saved.',
              )
            }
          >
            Save note
          </Button>
          <Button onClick={() => setRemediatingId(null)}>Cancel</Button>
        </div>
      </Dialog>

      <Dialog open={openingExit} title="Start exit case" onClose={() => setOpeningExit(false)}>
        <TextField
          label="Franchise tenant ID"
          value={exitTenant}
          onChange={(e) => setExitTenant(e.target.value)}
        />
        <TextField
          label="Reason for exit"
          value={exitReason}
          onChange={(e) => setExitReason(e.target.value)}
        />
        <div className="row">
          <Button
            variant="primary"
            disabled={busy || !exitTenant.trim() || !exitReason.trim()}
            onClick={() =>
              void run(
                async () => {
                  const res = await api.requestExitCase(
                    viewer,
                    { tenantId: exitTenant, reason: exitReason },
                    keyFor(['exit-new', exitTenant, exitReason]),
                  );
                  setOpeningExit(false);
                  setExitTenant('');
                  setExitReason('');
                  return res;
                },
                'Exit case started.',
              )
            }
          >
            Start case
          </Button>
          <Button onClick={() => setOpeningExit(false)}>Cancel</Button>
        </div>
      </Dialog>
    </>
  );
}
