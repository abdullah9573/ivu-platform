'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { useParams } from '@/lib/router';
import {
  AIBadge,
  Banner,
  Button,
  Breadcrumb,
  RadioGroup,
  StatusChip,
  TextArea,
  TextField,
} from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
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
import { useModerationItem } from '@/lib/useApi';
import { STATUS } from './status';

const KINDS = [
  { value: 'confirm', label: 'Confirm the AI marks' },
  { value: 'adjust', label: 'Change the marks' },
  { value: 'hold', label: 'Hold for a second marker' },
];

/** One AI-marked item for a human decision (AI-ASSESS-07). */
export function ModerationDetailPage() {
  const { id = '' } = useParams();
  const q = useModerationItem(id);
  const viewer = useViewer();
  const qc = useQueryClient();
  const keyFor = useIdempotencyKey();
  const [raw, setRaw] = useState<Record<string, string>>({});
  const [kind, setKind] = useState<DecisionKind | ''>('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<DecisionErrors>({});

  const send = useMutation({
    mutationFn: (v: { kind: DecisionKind; reason: string; scores: Record<string, number> }) =>
      api.decide(id, v, viewer, keyFor([id, v])),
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
        const submit = () => {
          const e = validateDecision({ kind, reason, criteria: m.criteria, scores });
          setErrors(e);
          if (Object.keys(e).length === 0 && kind)
            send.mutate({ kind, reason: reason.trim(), scores });
        };
        return (
          <>
            <Breadcrumb
              items={[{ label: 'Grade moderation', href: '/staff/moderation' }, { label: m.ref }]}
            />
            <h1>{m.assessment}</h1>
            <p>
              {m.course} · {m.ref} ·{' '}
              <StatusChip tone={tone} dot>
                {label}
              </StatusChip>
            </p>
            <Banner tone="info" title="The student's name is hidden.">
              You mark the work, not the person. High-stakes marks always need a person.
            </Banner>

            <div className="split">
              <div className="app-group" style={{ gap: 'var(--space-8)' }}>
                <section className="app-group">
                  <h2>Student's work</h2>
                  <blockquote className="excerpt">{m.excerpt}</blockquote>
                </section>
                <section className="app-group">
                  <h2>
                    Marks by criterion <AIBadge>AI proposed</AIBadge>
                  </h2>
                  {m.criteria.map((c) => (
                    <div className="crit" key={c.id}>
                      <div>
                        <strong>{c.name}</strong> <span className="muted">out of {c.max}</span>
                        <p className="crit-evidence">
                          <span className="muted">Evidence: </span>
                          {c.evidence}
                        </p>
                        <p className="muted" style={{ margin: 0 }}>
                          Feedback for the student: {c.feedback}
                        </p>
                      </div>
                      <div className="crit-mark">
                        <div className="muted">AI gave {c.aiScore}</div>
                        <TextField
                          label="Your mark"
                          type="number"
                          inputMode="numeric"
                          min={0}
                          max={c.max}
                          disabled={Boolean(decided)}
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
                      </div>
                    </div>
                  ))}
                  {errors.scores ? <Banner tone="danger">{errors.scores}</Banner> : null}
                </section>
              </div>

              <aside className="split-aside" aria-label="Your decision">
                <section className="app-group">
                  {/* A decided item shows the server's mark, never a sum made here. */}
                  <h2>{m.decision ? 'Recorded total' : 'Preview total'}</h2>
                  <p className="stat-big">
                    {m.decision ? m.decision.totalX100 / 100 : totalOf(m.criteria, scores)}{' '}
                    <span className="muted">
                      / {m.decision ? m.decision.maxX100 / 100 : maxOf(m.criteria)}
                    </span>
                  </p>
                  <p className="muted">
                    AI total: {totalOf(m.criteria, {})} / {maxOf(m.criteria)}. The total is added up
                    by the system, not by the AI.
                  </p>
                </section>
                <section className="app-group">
                  <h2>How it was marked</h2>
                  <dl className="facts">
                    <div>
                      <dt>AI confidence</dt>
                      <dd>{Math.round(m.confidence * 100)}%</dd>
                    </div>
                    <div>
                      <dt>Why it is here</dt>
                      <dd>{m.flag}</dd>
                    </div>
                    <div>
                      <dt>Model</dt>
                      <dd>{m.modelVersion}</dd>
                    </div>
                    <div>
                      <dt>Rubric</dt>
                      <dd>{m.rubricVersion}</dd>
                    </div>
                    <div>
                      <dt>AI marked</dt>
                      <dd>{formatDateTime(m.markedAt)}</dd>
                    </div>
                  </dl>
                </section>
                {decided ? (
                  <section className="app-group">
                    <h2>{decided.byPersonId === viewer.personId ? 'Your decision' : 'Decision'}</h2>
                    <Banner tone="success" title="Decision saved.">
                      {KINDS.find((k) => k.value === decided.kind)?.label}. Decided by {decided.by},{' '}
                      {formatDateTime(decided.at)}.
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
                    <div>
                      <Button variant="primary" href="/staff/moderation">
                        Back to the queue
                      </Button>
                    </div>
                  </section>
                ) : (
                  <section className="app-group">
                    <h2>Your decision</h2>
                    <RadioGroup
                      legend="What do you want to do?"
                      options={KINDS}
                      value={kind || undefined}
                      onChange={(v) => {
                        setKind(v as DecisionKind);
                        setErrors({});
                      }}
                    />
                    {errors.kind ? (
                      <span className="ivu-error" role="alert">
                        {errors.kind}
                      </span>
                    ) : null}
                    <TextArea
                      label="Reason"
                      hint="Needed if you change the marks or hold the item. It is saved with the decision."
                      value={reason}
                      error={errors.reason}
                      onChange={(v) => {
                        setReason(v);
                        setErrors({});
                      }}
                    />
                    {send.error ? (
                      <Banner tone="danger" title="We could not save your decision.">
                        {send.error instanceof ApiError
                          ? send.error.message
                          : 'Check your connection and try again. It will not be saved twice.'}
                      </Banner>
                    ) : null}
                    <div>
                      <Button
                        variant="primary"
                        size="lg"
                        disabled={send.isPending}
                        onClick={submit}
                      >
                        {send.isPending ? 'Saving…' : 'Send decision'}
                      </Button>
                    </div>
                  </section>
                )}
              </aside>
            </div>
          </>
        );
      }}
    </QueryState>
  );
}
