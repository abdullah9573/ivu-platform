'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, DataTable, Dialog, EmptyState, Select, StatusChip, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { PageHead } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import type { LetterRequest } from '@/features/hq/model';
import { HqQueryState, useHqQuery } from '@/features/hq/shared';

const EQ_TONE = { pending: 'warning', approved: 'success', refused: 'danger' } as const;
const LTR_TONE = { requested: 'warning', approved: 'success', rejected: 'neutral' } as const;

/** Foreign credential equivalence queue (task 56 / 63) on `/staff/applications`. */
export function EquivalenceQueuePage() {
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const q = useHqQuery('equivalence-queue', (v) => api.equivalenceQueue(v));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const decide = async (id: string, decision: 'approve' | 'refuse') => {
    setBusy(true);
    setError('');
    try {
      await api.decideEquivalence(viewer, id, decision, keyFor(['eq', id, decision]));
      await client.invalidateQueries({ queryKey: ['hq', 'equivalence-queue'] });
      setDone(decision === 'approve' ? 'Equivalence approved.' : 'Equivalence refused.');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not save this. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHead
        title="Applications and equivalence"
        meta="Foreign credential equivalence checks before an applicant can receive an offer."
        actions={<Button href="/staff/letters">Enrolment letters</Button>}
      />
      {done ? (
        <div role="status">
          <Banner tone="success" title={done}>
            Saved to the application record.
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
      <HqQueryState q={q}>
        {(rows) =>
          rows.length === 0 ? (
            <EmptyState title="No equivalence checks" text="Pending foreign credentials appear here." />
          ) : (
            <DataTable
              caption="Equivalence cases"
              rows={rows.map((r) => ({ ...r }))}
              columns={[
                { key: 'applicationNumber', label: 'Application' },
                { key: 'applicantName', label: 'Applicant' },
                { key: 'countryCode', label: 'Country' },
                { key: 'credentialTitle', label: 'Credential' },
                {
                  key: 'status',
                  label: 'Status',
                  render: (r) => <StatusChip tone={EQ_TONE[r.status]}>{r.status}</StatusChip>,
                },
                {
                  key: 'id',
                  label: 'Action',
                  render: (r) =>
                    r.status === 'pending' ? (
                      <span className="row">
                        <Button disabled={busy} onClick={() => void decide(r.id, 'approve')}>
                          Approve
                        </Button>
                        <Button disabled={busy} onClick={() => void decide(r.id, 'refuse')}>
                          Refuse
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
    </>
  );
}

/** Enrolment letter requests and approvals (task 58 / 63) on `/staff/letters`. */
export function EnrolmentLettersPage() {
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const q = useHqQuery('letter-requests', (v) => api.letterRequests(v));
  const [adding, setAdding] = useState(false);
  const [studentNumber, setStudentNumber] = useState('');
  const [kind, setKind] = useState<LetterRequest['kind']>('Enrolment letter');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const canRequest = viewer.permissions.includes('sis.letter.request');
  const canApprove = viewer.permissions.includes('sis.letter.approve');

  const run = async (work: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setError('');
    try {
      await work();
      await client.invalidateQueries({ queryKey: ['hq', 'letter-requests'] });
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
        title="Enrolment letters"
        meta="Requests for official enrolment and confirmation-of-study letters."
        actions={
          canRequest ? (
            <Button variant="primary" onClick={() => setAdding(true)}>
              Request letter
            </Button>
          ) : null
        }
      />
      {done ? (
        <div role="status">
          <Banner tone="success" title={done}>
            Saved to the student record.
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
      <HqQueryState q={q}>
        {(rows) =>
          rows.length === 0 ? (
            <EmptyState title="No letter requests" text="Requested letters appear here." />
          ) : (
            <DataTable
              caption="Enrolment letter requests"
              rows={rows.map((r) => ({ ...r }))}
              columns={[
                { key: 'studentNumber', label: 'Student ID' },
                { key: 'studentName', label: 'Student' },
                { key: 'kind', label: 'Document' },
                {
                  key: 'requestedAt',
                  label: 'Requested',
                  render: (r) => formatDateTime(r.requestedAt),
                },
                {
                  key: 'status',
                  label: 'Status',
                  render: (r) => <StatusChip tone={LTR_TONE[r.status]}>{r.status}</StatusChip>,
                },
                {
                  key: 'id',
                  label: 'Action',
                  render: (r) =>
                    r.status === 'requested' && canApprove ? (
                      <span className="row">
                        <Button
                          disabled={busy}
                          onClick={() =>
                            void run(
                              () =>
                                api.decideLetter(viewer, r.id, 'approve', keyFor(['ltr-a', r.id])),
                              'Enrolment letter approved.',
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
                                api.decideLetter(viewer, r.id, 'reject', keyFor(['ltr-r', r.id])),
                              'Enrolment letter rejected.',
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

      <Dialog open={adding} title="Request enrolment letter" onClose={() => setAdding(false)}>
        <TextField
          label="Student number"
          value={studentNumber}
          onChange={(e) => setStudentNumber(e.target.value)}
        />
        <Select
          label="Letter type"
          value={kind}
          onChange={(v) => setKind(v as LetterRequest['kind'])}
          options={[
            { value: 'Enrolment letter', label: 'Enrolment letter' },
            { value: 'Confirmation of study', label: 'Confirmation of study' },
          ]}
        />
        <div className="row">
          <Button
            variant="primary"
            disabled={busy || !studentNumber.trim()}
            onClick={() =>
              void run(
                async () => {
                  const res = await api.requestLetter(
                    viewer,
                    { studentNumber, kind },
                    keyFor(['ltr-new', studentNumber, kind]),
                  );
                  setAdding(false);
                  setStudentNumber('');
                  return res;
                },
                'Letter request submitted.',
              )
            }
          >
            Submit request
          </Button>
          <Button onClick={() => setAdding(false)}>Cancel</Button>
        </div>
      </Dialog>
    </>
  );
}
