'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { useParams } from '@/lib/router';
import { AIBadge, Banner, Button, Select, StatusChip, TextArea, TextField } from '@/design-system';
import { After, Columns, PageHead, SectionHead } from '@/layouts/Screen';
import { useViewer } from '@/features/auth/useViewer';
import { LockedAction, useLaterPhaseMode } from '@/features/later-phase/LaterPhaseMode';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import {
  maxOf,
  totalOf,
  validateDecision,
  type DecisionErrors,
  type DecisionKind,
} from '@/lib/moderation';
import { QueryState } from '@/lib/QueryState';
import { useModerationItem, useModerationQueue } from '@/lib/useApi';
import { STATUS } from './status';

const KINDS = [
  { value: 'confirm', label: 'Confirmed the AI marks' },
  { value: 'adjust', label: 'Changed the marks' },
  { value: 'hold', label: 'Asked a colleague' },
];

/** Reasons for changing the AI's marks, as the design's list offers them; saved as words. */
const REASONS = [
  'The AI missed an error in the answer',
  'The AI did not credit a correct point',
  'The AI did not follow the rubric',
  'Other: explained in the feedback',
];

/** The answer's text with each stretch the AI credited marked, so the evidence is visible. */
function Answer({ text, evidence }: { text: string; evidence: string[] }) {
  const quotes = evidence
    .map((e) => e.replace(/^"|"$/g, ''))
    .filter((q) => q.length > 8 && text.includes(q));
  const parts: { text: string; credited: boolean }[] = [];
  let rest = text;
  for (const q of quotes) {
    const at = rest.indexOf(q);
    if (at < 0) continue;
    if (at > 0) parts.push({ text: rest.slice(0, at), credited: false });
    parts.push({ text: q, credited: true });
    rest = rest.slice(at + q.length);
  }
  if (rest) parts.push({ text: rest, credited: false });
  return (
    <div className="screen-answer">
      <p>
        {parts.map((p, i) =>
          p.credited ? (
            <mark key={i} className="screen-mark-ai">
              {p.text}
            </mark>
          ) : (
            <span key={i}>{p.text}</span>
          ),
        )}
      </p>
    </div>
  );
}

/**
 * Review an AI mark, laid out as 04-teacher-portal page 02 (AI-ASSESS-05, AI-ASSESS-07,
 * LMS-EXAM-06): why the item needs a person, the student's answer with the evidence the AI
 * credited, the marks by criterion with the person's own mark, the total worked out in code, the
 * feedback and the reason for any change. A changed mark needs a reason; "Ask a colleague" holds
 * the item for a second marker; a decision never releases a grade (HEF-09).
 */
export function ModerationDetailPage() {
  const { id = '' } = useParams();
  const q = useModerationItem(id);
  const queue = useModerationQueue();
  const viewer = useViewer();
  const { locked } = useLaterPhaseMode();
  const qc = useQueryClient();
  const keyFor = useIdempotencyKey();
  const [raw, setRaw] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errors, setErrors] = useState<DecisionErrors>({});

  const send = useMutation({
    mutationFn: (v: {
      kind: DecisionKind;
      reason: string;
      scores: Record<string, number>;
      feedback: string;
    }) => api.decide(id, v, viewer, keyFor([id, v])),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['moderation'] }),
  });

  return (
    <QueryState q={q}>
      {(m) => {
        const scores = Object.fromEntries(
          m.criteria.map((c) => [
            c.id,
            raw[c.id] === undefined || raw[c.id] === '' ? c.aiScore : Number(raw[c.id]),
          ]),
        );
        const [tone, label] = STATUS[m.status];
        // A held item is open to a second marker, never to the person who held it.
        const secondMarker = m.status === 'held' && m.decision?.byPersonId !== viewer.personId;
        const decided = secondMarker ? undefined : m.decision;
        const changed = m.criteria.some((c) => scores[c.id] !== c.aiScore);
        const items = queue.data ?? [];
        const at = items.findIndex((x) => x.id === m.id);
        const previous = at > 0 ? items[at - 1] : undefined;
        const next = at >= 0 && at < items.length - 1 ? items[at + 1] : undefined;
        const base = '/staff/moderation';
        const studentFeedback = feedback ?? m.criteria.map((c) => c.feedback).join(' ');
        const decide = (kind: DecisionKind) => {
          const why = kind === 'hold' ? reason || 'Asked a colleague for a second marking' : reason;
          const e = validateDecision({ kind, reason: why, criteria: m.criteria, scores });
          setErrors(e);
          if (Object.keys(e).length === 0)
            send.mutate({ kind, reason: why.trim(), scores, feedback: studentFeedback.trim() });
        };
        return (
          <>
            <PageHead
              title={`${m.assessment} · ${m.ref}`}
              meta={`${at >= 0 ? `Review ${at + 1} of ${items.length} · ` : ''}Names are hidden so marking stays fair · ${m.course}`}
              actions={
                <>
                  <Button
                    href={previous ? `${base}/${previous.id}` : undefined}
                    disabled={!previous}
                  >
                    Previous
                  </Button>
                  <Button href={next ? `${base}/${next.id}` : base}>Skip for now</Button>
                </>
              }
            />
            <Banner tone="warning" title="Why this needs you:">
              {m.flag === 'Low confidence'
                ? `the AI was not sure of its marks (confidence ${Math.round(m.confidence * 100)}%). Please decide the final mark.`
                : m.flag === 'High stakes'
                  ? 'this mark counts towards a final result, so a person always decides it.'
                  : m.flag === 'Student appeal'
                    ? 'the student appealed this mark.'
                    : 'the AI noticed an unusual pattern. Please decide the final mark.'}
            </Banner>
            <Columns
              even
              main={
                <section className="app-group" aria-label="Student's answer">
                  <SectionHead
                    title="Student's answer"
                    right={`AI marked ${formatDateTime(m.markedAt)}`}
                  />
                  <Answer text={m.excerpt} evidence={m.criteria.map((c) => c.evidence)} />
                  <p className="muted">
                    <mark className="screen-mark-ai">Evidence the AI credited</mark> · Model{' '}
                    {m.modelVersion} · <StatusChip tone={tone}>{label}</StatusChip>
                  </p>
                </section>
              }
              side={
                <section className="app-group" aria-label="Marks by criterion">
                  <SectionHead
                    title="Marks by criterion"
                    right={<AIBadge>AI suggestion · {m.rubricVersion}</AIBadge>}
                  />
                  {m.criteria.map((c) => (
                    <div className="screen-criterion" key={c.id}>
                      <div className="screen-criterion-head">
                        <strong>{c.name}</strong>
                        <TextField
                          label="Your mark"
                          type="number"
                          inputMode="numeric"
                          min={0}
                          max={c.max}
                          disabled={Boolean(decided) || locked}
                          value={
                            decided
                              ? String(decided.scores[c.id])
                              : (raw[c.id] ?? String(c.aiScore))
                          }
                          onChange={(e) => {
                            setRaw({ ...raw, [c.id]: e.target.value });
                            setErrors({});
                          }}
                        />
                        <span className="muted">/ {c.max}</span>
                      </div>
                      <span className="muted">{c.evidence}</span>
                      <span
                        style={{
                          color: scores[c.id] === c.aiScore ? 'var(--success)' : 'var(--warning)',
                          fontWeight: 600,
                        }}
                      >
                        AI gave {c.aiScore}
                        {!decided && scores[c.id] !== c.aiScore ? ' · you changed this' : ''}
                      </span>
                    </div>
                  ))}
                  {errors.scores ? <Banner tone="danger">{errors.scores}</Banner> : null}
                  {/* A decided item shows the server's mark, never a sum made here. */}
                  <div className="screen-total">
                    <strong>
                      {m.decision ? 'Final mark' : 'Final mark (worked out by the system)'}
                    </strong>
                    <span>
                      <span className="ivu-stat-value">
                        {m.decision ? m.decision.totalX100 / 100 : totalOf(m.criteria, scores)}
                      </span>{' '}
                      <span className="muted">
                        / {m.decision ? m.decision.maxX100 / 100 : maxOf(m.criteria)}
                      </span>
                    </span>
                  </div>
                  {decided ? (
                    <>
                      <Banner tone="success" title="Decision saved.">
                        {KINDS.find((k) => k.value === decided.kind)?.label}. Decided by{' '}
                        {decided.by}, {formatDateTime(decided.at)}.
                        {decided.reason ? ` Reason: ${decided.reason}` : ''}
                      </Banner>
                      {decided.byPersonId === viewer.personId ? (
                        <Banner tone="info" title="You cannot release this grade.">
                          A second authorised person releases it, so no one releases their own
                          decision. The student is told with an explanation.
                        </Banner>
                      ) : m.status === 'ready' &&
                        viewer.permissions.includes('assessment.grade.release') ? (
                        <p>
                          <a href="/staff/release">Go to grade release</a>
                        </p>
                      ) : null}
                      <Button variant="primary" href={next ? `${base}/${next.id}` : base}>
                        {next ? 'Next review' : 'Go back to the queue'}
                      </Button>
                    </>
                  ) : (
                    <>
                      <TextArea
                        label="Feedback the student will see"
                        value={studentFeedback}
                        onChange={setFeedback}
                      />
                      <Select
                        label="Reason for changing the AI's marks"
                        hint={changed ? undefined : 'Needed only when you change a mark.'}
                        value={reason}
                        error={errors.reason ?? errors.kind}
                        onChange={(v) => {
                          setReason(v);
                          setErrors({});
                        }}
                        options={REASONS.map((r) => ({ value: r, label: r }))}
                      />
                      {send.error ? (
                        <Banner tone="danger" title="We could not save your decision.">
                          {send.error instanceof ApiError
                            ? send.error.message
                            : 'Check your connection and try again. It will not be saved twice.'}
                        </Banner>
                      ) : null}
                      {locked ? (
                        <LockedAction labels={['Confirm mark and next', 'Ask a colleague']} />
                      ) : (
                        <div className="screen-actions">
                          <Button
                            variant="primary"
                            size="lg"
                            disabled={send.isPending}
                            onClick={() => decide(changed ? 'adjust' : 'confirm')}
                          >
                            {send.isPending ? 'Saving' : 'Confirm mark and next'}
                          </Button>
                          <Button disabled={send.isPending} onClick={() => decide('hold')}>
                            Ask a colleague
                          </Button>
                        </div>
                      )}
                      <After>
                        Your decision is saved with the AI version and rubric used, so it can always
                        be checked later. It does not release the grade.
                      </After>
                    </>
                  )}
                </section>
              }
            />
          </>
        );
      }}
    </QueryState>
  );
}
