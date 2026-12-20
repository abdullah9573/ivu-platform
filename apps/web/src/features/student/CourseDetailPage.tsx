'use client';

import { useState } from 'react';
import { useParams } from '@/lib/router';
import { SubmitWorkDialog } from './SubmitWorkDialog';
import {
  AIBadge,
  Banner,
  Button,
  EmptyState,
  NextStepCard,
  ProgressBar,
  StatusChip,
  Tabs,
} from '@/design-system';
import { formatDateTime } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useCourse } from '@/lib/useApi';

const LESSON = {
  done: ['success', 'Done'],
  resume: ['info', 'Resume here'],
  todo: ['neutral', 'Not started'],
} as const;
const DUE = {
  submitted: ['success', 'Submitted'],
  'due-soon': ['warning', 'Due soon'],
  todo: ['neutral', 'Not started'],
} as const;
const TABS = [
  { id: 'lessons', label: 'Lessons' },
  { id: 'assignments', label: 'Assignments' },
  { id: 'materials', label: 'Materials' },
];

/** One course: lessons, assignments and materials. */
export function CourseDetailPage() {
  const { id = '' } = useParams();
  const q = useCourse(id);
  const [tab, setTab] = useState('lessons');
  const [submitting, setSubmitting] = useState<{ id: string; title: string } | null>(null);
  return (
    <QueryState q={q}>
      {(c) => (
        <>
          <h1>
            {c.code} {c.title}
          </h1>
          <p>
            {c.summary} <span className="muted">Taught by {c.professor}</span> <AIBadge />
          </p>
          <ProgressBar
            label="Your progress"
            value={c.progress}
            tone={c.progress > 75 ? 'good' : 'default'}
          />
          {c.resumeAt ? (
            <NextStepCard
              title="Carry on where you stopped"
              meta={c.resumeAt}
              actionLabel="Resume lesson"
              href={`/app/courses/${c.id}/lessons/l3`}
            />
          ) : null}
          <Tabs label="Course sections" tabs={TABS} current={tab} onChange={setTab} />
          {tab === 'lessons' && (
            <section aria-label="Lessons">
              {c.lessons.map((l) => (
                <div className="lesson-row" key={l.id}>
                  <div>
                    <strong>
                      Week {l.week}: {l.title}
                    </strong>
                    <br />
                    <span className="muted">
                      {l.kind} · {l.minutes} min
                    </span>
                  </div>
                  <div className="row" style={{ gap: 'var(--space-3)', alignItems: 'center' }}>
                    <StatusChip tone={LESSON[l.status][0]} dot>
                      {LESSON[l.status][1]}
                    </StatusChip>
                    <Button
                      variant={l.status === 'resume' ? 'primary' : 'secondary'}
                      href={`/app/courses/${c.id}/lessons/${l.id}`}
                    >
                      {l.status === 'resume' ? 'Resume' : l.status === 'done' ? 'Review' : 'Start'}
                    </Button>
                  </div>
                </div>
              ))}
              <Banner tone="info" title="Low internet?">
                Every video has a transcript. You can switch to text only on the lesson page.
              </Banner>
            </section>
          )}
          {tab === 'assignments' &&
            (c.assignments.length === 0 ? (
              <EmptyState
                title="No assignments yet"
                text="New work will appear here when your professor sets it."
              />
            ) : (
              <section aria-label="Assignments">
                {c.assignments.map((a) => (
                  <div className="lesson-row" key={a.id}>
                    <div>
                      <strong>{a.title}</strong>
                      <br />
                      <span className="muted">
                        Due {formatDateTime(a.dueAt)} · counts for {a.weight}
                      </span>
                    </div>
                    <div className="row">
                      <StatusChip tone={DUE[a.status][0]} dot>
                        {DUE[a.status][1]}
                      </StatusChip>
                      {a.status !== 'submitted' ? (
                        <Button
                          variant="primary"
                          onClick={() => setSubmitting({ id: a.id, title: a.title })}
                        >
                          Submit my work
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </section>
            ))}
          <SubmitWorkDialog
            courseId={c.id}
            assignment={submitting}
            onClose={() => setSubmitting(null)}
          />
          {tab === 'materials' &&
            (c.materials.length === 0 ? (
              <EmptyState title="No materials yet" />
            ) : (
              <section aria-label="Materials">
                {c.materials.map((m) => (
                  <div className="lesson-row" key={m.id}>
                    <div>
                      <strong>{m.name}</strong>
                      <br />
                      <span className="muted">
                        {m.type} · {m.size}
                      </span>
                    </div>
                    <Button>Download</Button>
                  </div>
                ))}
              </section>
            ))}
        </>
      )}
    </QueryState>
  );
}
