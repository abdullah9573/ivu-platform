'use client';

import type { UseQueryResult } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Select,
  StatusChip,
  TextField,
} from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import type { AccessReviewItem, SafeguardingCase } from './model';
import { HqQueryState } from './shared';

const REVIEW_TONE = { pending: 'warning', approved: 'success', rejected: 'danger' } as const;
const SG_TONE = { open: 'danger', assigned: 'warning', resolved: 'success' } as const;

type RunAction = (work: () => Promise<unknown>, message: string) => Promise<void>;

/** Break-glass and bulk-export review queue tab (task 57 / 63). */
export function AccessReviewsTab({
  q,
  busy,
  run,
}: {
  q: UseQueryResult<AccessReviewItem[]>;
  busy: boolean;
  run: RunAction;
}) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  return (
    <HqQueryState q={q}>
      {(rows) =>
        rows.length === 0 ? (
          <EmptyState
            title="No access reviews"
            text="Break-glass and bulk-export checks appear here."
          />
        ) : (
          <DataTable
            caption="Access and export reviews"
            rows={rows.map((r) => ({ ...r }))}
            columns={[
              { key: 'kind', label: 'Type' },
              { key: 'scope', label: 'Scope' },
              { key: 'reason', label: 'Reason' },
              {
                key: 'status',
                label: 'Status',
                render: (r) => <StatusChip tone={REVIEW_TONE[r.status]}>{r.status}</StatusChip>,
              },
              {
                key: 'id',
                label: 'Action',
                render: (r) =>
                  r.status === 'pending' && r.actorId !== viewer.personId ? (
                    <span className="row">
                      <Button
                        disabled={busy}
                        onClick={() =>
                          void run(
                            () =>
                              api.decideAccessReview(
                                viewer,
                                r.id,
                                'approve',
                                keyFor(['ar-a', r.id]),
                              ),
                            'Access review approved.',
                          )
                        }
                      >
                        Approve
                      </Button>
                      <Button
                        disabled={busy}
                        onClick={() =>
                          void run(
                            () =>
                              api.decideAccessReview(
                                viewer,
                                r.id,
                                'reject',
                                keyFor(['ar-r', r.id]),
                              ),
                            'Access review rejected.',
                          )
                        }
                      >
                        Reject
                      </Button>
                    </span>
                  ) : (
                    r.status
                  ),
              },
            ]}
          />
        )
      }
    </HqQueryState>
  );
}

/** Safeguarding officer queue tab with log-case dialog (task 47). */
export function SafeguardingTab({
  q,
  busy,
  run,
}: {
  q: UseQueryResult<SafeguardingCase[]>;
  busy: boolean;
  run: RunAction;
}) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [reportingSg, setReportingSg] = useState(false);
  const [sgCentre, setSgCentre] = useState('');
  const [sgSummary, setSgSummary] = useState('');
  const [sgSeverity, setSgSeverity] = useState<'high' | 'medium'>('high');

  return (
    <>
      <div>
        <Button variant="primary" onClick={() => setReportingSg(true)}>
          Log safeguarding case
        </Button>
      </div>
      <HqQueryState q={q}>
        {(rows) =>
          rows.length === 0 ? (
            <EmptyState title="No safeguarding cases" text="Reported concerns appear here." />
          ) : (
            <DataTable
              caption="Safeguarding cases"
              rows={rows.map((r) => ({ ...r }))}
              columns={[
                { key: 'centreName', label: 'Centre' },
                { key: 'summary', label: 'Concern' },
                { key: 'severity', label: 'Severity' },
                {
                  key: 'status',
                  label: 'Status',
                  render: (r) => <StatusChip tone={SG_TONE[r.status]}>{r.status}</StatusChip>,
                },
                {
                  key: 'id',
                  label: 'Action',
                  render: (r) =>
                    r.status !== 'resolved' ? (
                      <span className="row">
                        {r.status === 'open' ? (
                          <Button
                            disabled={busy}
                            onClick={() =>
                              void run(
                                () =>
                                  api.updateSafeguardingCase(
                                    viewer,
                                    r.id,
                                    { action: 'assign' },
                                    keyFor(['sg-as', r.id]),
                                  ),
                                'Safeguarding case assigned.',
                              )
                            }
                          >
                            Assign
                          </Button>
                        ) : null}
                        <Button
                          disabled={busy}
                          onClick={() =>
                            void run(
                              () =>
                                api.updateSafeguardingCase(
                                  viewer,
                                  r.id,
                                  { action: 'resolve' },
                                  keyFor(['sg-res', r.id]),
                                ),
                              'Safeguarding case resolved.',
                            )
                          }
                        >
                          Resolve
                        </Button>
                      </span>
                    ) : (
                      'Resolved'
                    ),
                },
              ]}
            />
          )
        }
      </HqQueryState>

      <Dialog
        open={reportingSg}
        title="Log safeguarding case"
        onClose={() => setReportingSg(false)}
      >
        <TextField
          label="Centre"
          value={sgCentre}
          onChange={(e) => setSgCentre(e.target.value)}
        />
        <TextField
          label="Summary"
          value={sgSummary}
          onChange={(e) => setSgSummary(e.target.value)}
        />
        <Select
          label="Severity"
          value={sgSeverity}
          onChange={(v) => setSgSeverity(v as 'high' | 'medium')}
          options={[
            { value: 'high', label: 'High' },
            { value: 'medium', label: 'Medium' },
          ]}
        />
        <div className="row">
          <Button
            variant="primary"
            disabled={busy || !sgCentre.trim() || !sgSummary.trim()}
            onClick={() =>
              void run(async () => {
                const res = await api.reportSafeguarding(
                  viewer,
                  { centreName: sgCentre, summary: sgSummary, severity: sgSeverity },
                  keyFor(['sg-new', sgCentre, sgSummary, sgSeverity]),
                );
                setReportingSg(false);
                setSgCentre('');
                setSgSummary('');
                return res;
              }, 'Safeguarding case logged.')
            }
          >
            Save case
          </Button>
          <Button onClick={() => setReportingSg(false)}>Cancel</Button>
        </div>
      </Dialog>
    </>
  );
}
