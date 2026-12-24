'use client';

import type { UseQueryResult } from '@tanstack/react-query';
import { useState } from 'react';
import { Button, DataTable, Dialog, EmptyState, StatusChip, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import type { DsrRequest, LegalHold } from './model';
import { HqQueryState } from './shared';

const DSR_TONE = { open: 'warning', approved: 'success', rejected: 'neutral' } as const;
const HOLD_TONE = { active: 'warning', released: 'neutral' } as const;

type RunAction = (work: () => Promise<unknown>, message: string) => Promise<void>;

/** Data subject requests queue tab (task 47). */
export function DsrTab({
  q,
  busy,
  run,
}: {
  q: UseQueryResult<DsrRequest[]>;
  busy: boolean;
  run: RunAction;
}) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  return (
    <HqQueryState q={q}>
      {(rows) =>
        rows.length === 0 ? (
          <EmptyState title="No data subject requests" text="Open requests appear here." />
        ) : (
          <DataTable
            caption="Data subject requests"
            rows={rows.map((r) => ({ ...r }))}
            columns={[
              { key: 'kind', label: 'Request' },
              { key: 'subjectRef', label: 'Subject' },
              {
                key: 'requestedAt',
                label: 'Requested',
                render: (r) => formatDateTime(r.requestedAt),
              },
              {
                key: 'status',
                label: 'Status',
                render: (r) => <StatusChip tone={DSR_TONE[r.status]}>{r.status}</StatusChip>,
              },
              {
                key: 'id',
                label: 'Action',
                render: (r) =>
                  r.status === 'open' ? (
                    <span className="row">
                      <Button
                        disabled={busy}
                        onClick={() =>
                          void run(
                            () => api.decideDsr(viewer, r.id, 'approve', keyFor(['dsr-a', r.id])),
                            'Data request approved.',
                          )
                        }
                      >
                        Approve
                      </Button>
                      <Button
                        disabled={busy}
                        onClick={() =>
                          void run(
                            () => api.decideDsr(viewer, r.id, 'reject', keyFor(['dsr-r', r.id])),
                            'Data request rejected.',
                          )
                        }
                      >
                        Reject
                      </Button>
                    </span>
                  ) : (
                    'Decided'
                  ),
              },
            ]}
          />
        )
      }
    </HqQueryState>
  );
}

/** Legal holds tab with placement dialog (task 47). */
export function LegalHoldsTab({
  q,
  busy,
  run,
}: {
  q: UseQueryResult<LegalHold[]>;
  busy: boolean;
  run: RunAction;
}) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [addingHold, setAddingHold] = useState(false);
  const [subjectRef, setSubjectRef] = useState('');
  const [holdReason, setHoldReason] = useState('');

  return (
    <>
      <div>
        <Button variant="primary" onClick={() => setAddingHold(true)}>
          Place legal hold
        </Button>
      </div>
      <HqQueryState q={q}>
        {(rows) =>
          rows.length === 0 ? (
            <EmptyState title="No legal holds" text="Active legal holds appear here." />
          ) : (
            <DataTable
              caption="Legal holds"
              rows={rows.map((r) => ({ ...r }))}
              columns={[
                { key: 'subjectRef', label: 'Subject' },
                { key: 'reason', label: 'Reason' },
                {
                  key: 'placedAt',
                  label: 'Placed',
                  render: (r) => formatDateTime(r.placedAt),
                },
                {
                  key: 'status',
                  label: 'Status',
                  render: (r) => <StatusChip tone={HOLD_TONE[r.status]}>{r.status}</StatusChip>,
                },
                {
                  key: 'id',
                  label: 'Action',
                  render: (r) =>
                    r.status === 'active' ? (
                      <Button
                        disabled={busy}
                        onClick={() =>
                          void run(
                            () => api.releaseLegalHold(viewer, r.id, keyFor(['lh-rel', r.id])),
                            'Legal hold released.',
                          )
                        }
                      >
                        Release hold
                      </Button>
                    ) : (
                      'Released'
                    ),
                },
              ]}
            />
          )
        }
      </HqQueryState>

      <Dialog open={addingHold} title="Place legal hold" onClose={() => setAddingHold(false)}>
        <TextField
          label="Subject reference"
          value={subjectRef}
          onChange={(e) => setSubjectRef(e.target.value)}
        />
        <TextField
          label="Reason"
          value={holdReason}
          onChange={(e) => setHoldReason(e.target.value)}
        />
        <div className="row">
          <Button
            variant="primary"
            disabled={busy || !subjectRef.trim() || !holdReason.trim()}
            onClick={() =>
              void run(async () => {
                const res = await api.createLegalHold(
                  viewer,
                  { subjectRef, reason: holdReason },
                  keyFor(['lh-new', subjectRef, holdReason]),
                );
                setAddingHold(false);
                setSubjectRef('');
                setHoldReason('');
                return res;
              }, 'Legal hold placed.')
            }
          >
            Place hold
          </Button>
          <Button onClick={() => setAddingHold(false)}>Cancel</Button>
        </div>
      </Dialog>
    </>
  );
}
