'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Banner,
  Button,
  Dialog,
  RadioGroup,
  StatusChip,
  TextArea,
  useToast,
} from '@/design-system';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useParams } from '@/lib/router';
import { useAppeal } from '@/lib/useApi';

type Outcome = 'Upheld' | 'Adjusted' | 'Rejected';
const OPTIONS = [
  { value: 'Upheld', label: 'Uphold the appeal: the original result was wrong' },
  { value: 'Adjusted', label: 'Adjust: change the result in part' },
  { value: 'Rejected', label: 'Reject: the original result stands' },
];

/** One appeal; the marker cannot decide it (HEF-09). */
export function AppealDetailPage() {
  const { id = '' } = useParams();
  const q = useAppeal(id);
  const viewer = useViewer();
  const client = useQueryClient();
  const toast = useToast();
  const [outcome, setOutcome] = useState<Outcome | undefined>();
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<{ outcome?: string; reason?: string }>({});
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const keyFor = useIdempotencyKey();

  const review = () => {
    const e: typeof errors = {};
    if (!outcome) e.outcome = 'Choose an outcome.';
    if (reason.trim().length < 20)
      e.reason = 'Write at least a sentence so the student understands the decision.';
    setErrors(e);
    if (Object.keys(e).length === 0) setConfirm(true);
  };

  const send = async () => {
    if (!outcome) return;
    setBusy(true);
    setFailure('');
    try {
      const body = { outcome, reason };
      await api.decideAppeal(id, body, viewer, keyFor([id, body]));
      await client.invalidateQueries({ queryKey: ['appeal', id] });
      await client.invalidateQueries({ queryKey: ['rows', 'appeals'] });
      setConfirm(false);
      toast('Decision sent to the student.');
    } catch (err) {
      setFailure(
        err instanceof ApiError ? err.message : 'We could not save this. Try again in a moment.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <QueryState q={q}>
      {({ row, detail }) => {
        const decided = row.status === 'Decided';
        const conflict = detail.markedByPersonId === viewer.personId;
        return (
          <>
            <h1>Appeal: {detail.what}</h1>
            <p>
              <StatusChip tone={decided ? 'success' : 'info'} dot>
                {String(row.status)}
              </StatusChip>{' '}
              <span className="muted">Decide by {formatDateTime(String(row.due))}</span>
            </p>
            <div className="split">
              <section className="app-group">
                <h2>What the student says</h2>
                <p>{detail.studentSays}</p>
                <h2>Original result</h2>
                <p>
                  {detail.original}, marked by {detail.markedBy}
                </p>
                <h2>Evidence</h2>
                <ul>
                  {detail.evidence.map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              </section>
              <section className="app-group" aria-label="Your decision">
                <h2>Your decision</h2>
                {decided ? (
                  <Banner tone="success" title={`Decided: ${String(row.outcome)}`}>
                    {String(row.reason)}
                  </Banner>
                ) : conflict ? (
                  <Banner tone="warning" title="You marked this work.">
                    Another reviewer must decide this appeal. Ask your lead to assign it.
                  </Banner>
                ) : (
                  <>
                    <RadioGroup
                      legend="Outcome"
                      options={OPTIONS}
                      value={outcome}
                      onChange={(v) => setOutcome(v as Outcome)}
                    />
                    {errors.outcome ? <p role="alert">{errors.outcome}</p> : null}
                    <TextArea
                      label="Reason, shown to the student"
                      value={reason}
                      onChange={setReason}
                      error={errors.reason}
                    />
                    <div>
                      <Button variant="primary" onClick={review}>
                        Review decision
                      </Button>
                    </div>
                  </>
                )}
              </section>
            </div>
            <Dialog open={confirm} title="Send this decision?" onClose={() => setConfirm(false)}>
              <p>
                {outcome}: {reason}
              </p>
              <p className="muted">
                {/* An upheld or adjusted result changes the grade: a grade revision passes the
                    release gate again (AGENTS.md section 4; LMS-EXAM-06, HEF-09). */}
                {outcome && outcome !== 'Rejected'
                  ? 'The released grade does not change yet. The new mark goes through moderation and authorised release again, and the student is told when it is released.'
                  : 'The student is told the outcome straight away.'}{' '}
                You cannot change this decision here afterwards.
              </p>
              {failure ? (
                <div role="alert">
                  <Banner tone="danger" title="This was not sent.">
                    {failure}
                  </Banner>
                </div>
              ) : null}
              <div className="row">
                <Button variant="primary" onClick={send} disabled={busy}>
                  {busy ? 'Sending' : 'Send decision'}
                </Button>
                <Button onClick={() => setConfirm(false)}>Go back</Button>
              </div>
            </Dialog>
          </>
        );
      }}
    </QueryState>
  );
}
