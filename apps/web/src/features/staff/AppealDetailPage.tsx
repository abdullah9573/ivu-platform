'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, Checkbox, TextArea, TextField, useToast } from '@/design-system';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { useViewer } from '@/features/auth/useViewer';
import { LockedAction, useLaterPhaseMode } from '@/features/later-phase/LaterPhaseMode';
import { After, Columns, Facts, PageHead, Panel, SectionHead } from '@/layouts/Screen';
import { api, ApiError, type AppealBody } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useParams } from '@/lib/router';
import { useAppeal } from '@/lib/useApi';

type Outcome = Exclude<AppealBody['outcome'], 'Upheld'>;
const OPTIONS: { value: Outcome; label: string }[] = [
  { value: 'Rejected', label: 'Keep the original mark' },
  { value: 'Adjusted', label: 'Change the mark' },
  { value: 'Referred', label: 'Send to the academic board' },
];

const DECIDED: Record<string, string> = {
  Rejected: 'Original mark kept',
  Adjusted: 'Mark changed',
  Upheld: 'Appeal upheld',
  Referred: 'Sent to the academic board',
};

/**
 * One appeal, laid out as 04-teacher-portal page 04 (AI-ASSESS-09, HEF-09, LMS-EXAM-06): the
 * student's reason, the question and answer, the original decision with the rubric, and the
 * reviewer's decision. The person who marked the work never decides the appeal; a changed mark
 * does not change the released grade until it passes moderation and authorised release again.
 */
export function AppealDetailPage() {
  const { id = '' } = useParams();
  const q = useAppeal(id);
  const viewer = useViewer();
  const { locked } = useLaterPhaseMode();
  const client = useQueryClient();
  const toast = useToast();
  const keyFor = useIdempotencyKey();
  const [outcome, setOutcome] = useState<Outcome | undefined>();
  const [newMark, setNewMark] = useState('');
  const [reason, setReason] = useState('');
  const [tell, setTell] = useState(false);
  const [errors, setErrors] = useState<{ outcome?: string; reason?: string; mark?: string }>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');

  return (
    <QueryState q={q}>
      {({ row, detail }) => {
        const decided = row.status === 'Decided';
        const conflict = detail.markedByPersonId === viewer.personId;
        const max = detail.markMax ?? 10;

        const send = async () => {
          const e: typeof errors = {};
          if (!outcome) e.outcome = 'Choose an outcome.';
          if (outcome === 'Adjusted' && !/^\d+$/.test(newMark.trim()))
            e.mark = `Enter the new mark, from 0 to ${max}.`;
          else if (outcome === 'Adjusted' && Number(newMark) > max)
            e.mark = `Enter the new mark, from 0 to ${max}.`;
          if (reason.trim().length < 20)
            e.reason = 'Write at least a sentence so the student understands the decision.';
          setErrors(e);
          if (Object.keys(e).length > 0 || !outcome) return;
          setBusy(true);
          setFailure('');
          try {
            const body: AppealBody = {
              outcome,
              reason: reason.trim(),
              ...(outcome === 'Adjusted' ? { newMark: Number(newMark) } : {}),
              ...(tell ? { tellCourseTeam: true } : {}),
            };
            await api.decideAppeal(id, body, viewer, keyFor([id, body]));
            await client.invalidateQueries({ queryKey: ['appeal', id] });
            await client.invalidateQueries({ queryKey: ['rows', 'appeals'] });
            toast(
              outcome === 'Adjusted'
                ? 'Saved. The new mark goes to moderation and release before the student sees it.'
                : outcome === 'Referred'
                  ? 'Saved. The appeal goes to the academic board.'
                  : 'Decision sent to the student.',
            );
          } catch (err) {
            setFailure(
              err instanceof ApiError
                ? err.message
                : 'We could not save this. Try again in a moment.',
            );
          } finally {
            setBusy(false);
          }
        };

        return (
          <>
            <PageHead
              title={`Appeal: ${detail.what}`}
              meta={`${String(row.student)} · sent ${formatDateTime(String(row.filed ?? row.due))} · decide by ${formatDateTime(String(row.due))}`}
              aside={
                conflict ? (
                  <span style={{ color: 'var(--warning)' }}>You marked this work</span>
                ) : (
                  <span style={{ color: 'var(--success)' }}>You did not mark this work before</span>
                )
              }
            />
            <section className="app-group" aria-label="The student's reason">
              <p className="screen-eyebrow">The student&apos;s reason</p>
              <p className="screen-quote">&quot;{detail.studentSays}&quot;</p>
              {detail.reasonChosen ? (
                <p className="muted">Reason chosen: {detail.reasonChosen}</p>
              ) : null}
            </section>
            <Columns
              even
              main={
                <>
                  <section className="app-group" aria-label="Question and answer">
                    <SectionHead title="Question and answer" />
                    {detail.question ? <p>{detail.question}</p> : null}
                    {detail.answerCode ? (
                      <pre className="screen-code">{detail.answerCode}</pre>
                    ) : null}
                    {detail.sandbox ? (
                      <p style={{ color: 'var(--success)', fontWeight: 600 }}>{detail.sandbox}</p>
                    ) : null}
                    {detail.evidence.length ? (
                      <p className="muted">Evidence: {detail.evidence.join(' · ')}</p>
                    ) : null}
                  </section>
                  <section className="app-group" aria-label="The original decision">
                    <SectionHead title="The original decision" />
                    <Facts
                      rows={[
                        [
                          'Mark given',
                          detail.markGiven !== undefined
                            ? `${detail.markGiven} / ${max}`
                            : detail.original,
                        ],
                        ['Marked by', detail.markedByLine ?? detail.markedBy],
                        ...(detail.reasonRecorded
                          ? ([['Reason recorded', `"${detail.reasonRecorded}"`]] as [
                              string,
                              string,
                            ][])
                          : []),
                        ...(detail.rubricSays
                          ? ([['Rubric says', `"${detail.rubricSays}"`]] as [string, string][])
                          : []),
                      ]}
                    />
                  </section>
                </>
              }
              side={
                <Panel boxed title="Your decision" label="Your decision">
                  {decided ? (
                    <Banner
                      tone="success"
                      title={`Decided: ${DECIDED[String(row.outcome)] ?? String(row.outcome)}`}
                    >
                      {String(row.reason)}
                    </Banner>
                  ) : conflict ? (
                    <Banner tone="warning" title="You marked this work.">
                      Another reviewer must decide this appeal. Ask your lead to assign it.
                    </Banner>
                  ) : (
                    <>
                      <fieldset className="screen-choice">
                        <legend className="ivu-visually-hidden">Outcome</legend>
                        {OPTIONS.map((o) => (
                          <label key={o.value}>
                            <input
                              type="radio"
                              name="appeal-outcome"
                              value={o.value}
                              checked={outcome === o.value}
                              disabled={locked}
                              onChange={() => setOutcome(o.value)}
                            />
                            {o.label}
                          </label>
                        ))}
                      </fieldset>
                      {errors.outcome ? (
                        <span className="ivu-error" role="alert">
                          {errors.outcome}
                        </span>
                      ) : null}
                      {outcome === 'Adjusted' ? (
                        <TextField
                          label={`New mark (out of ${max})`}
                          inputMode="numeric"
                          value={newMark}
                          error={errors.mark}
                          onChange={(e) => setNewMark(e.target.value)}
                        />
                      ) : null}
                      <TextArea
                        label="Reason the student will read"
                        value={reason}
                        onChange={setReason}
                        error={errors.reason}
                      />
                      <Checkbox
                        label="Tell the course team the marking may need a clearer rubric"
                        checked={tell}
                        onChange={setTell}
                      />
                      {failure ? (
                        <div role="alert">
                          <Banner tone="danger" title="This was not sent.">
                            {failure}
                          </Banner>
                        </div>
                      ) : null}
                      {locked ? (
                        <LockedAction labels={['Send decision']} />
                      ) : (
                        <Button
                          variant="primary"
                          size="lg"
                          onClick={() => void send()}
                          disabled={busy}
                        >
                          {busy ? 'Sending' : 'Send decision'}
                        </Button>
                      )}
                      <After>
                        {/* A changed result changes the grade: a grade revision passes the release
                            gate again (AGENTS.md section 4; LMS-EXAM-06, HEF-09). */}
                        {outcome === 'Adjusted'
                          ? 'Both decisions are kept on record. The released grade does not change yet: the new mark goes through moderation and authorised release again, and the student is told when it is released.'
                          : outcome === 'Referred'
                            ? 'Both decisions are kept on record. The academic board decides, and the student is told that it went to the board.'
                            : 'Both decisions are kept on record. The student is told the outcome straight away.'}
                      </After>
                    </>
                  )}
                </Panel>
              }
            />
          </>
        );
      }}
    </QueryState>
  );
}
