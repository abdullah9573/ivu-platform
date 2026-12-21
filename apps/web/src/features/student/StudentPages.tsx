'use client';

import { useState } from 'react';
import {
  AIBadge,
  Avatar,
  Banner,
  Button,
  Card,
  DataTable,
  EmptyState,
  NextStepCard,
  ProgressBar,
  StatTile,
  StatusChip,
  TextField,
} from '@/design-system';
import { AppealDialog } from './AppealDialog';
import { showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { formatDate, formatDateTime, formatMinor } from '@/lib/format';
import { safeHref } from '@/lib/safeHref';
import { QueryState } from '@/lib/QueryState';
import type { Invoice } from '@/mocks/fixtures';
import {
  useCourses,
  useEvents,
  useGrades,
  useInvoices,
  useStudentProfile,
  useUpNext,
} from '@/lib/useApi';

const TONE = { paid: 'success', 'due-soon': 'warning', overdue: 'danger' } as const;
const LABEL = { paid: 'Paid', 'due-soon': 'Due soon', overdue: 'Overdue' } as const;

/**
 * The Up next block from the student's real invoices, for the pilot, when learning is not built
 * yet: one job first on every home screen (Design principle 1). The first unpaid invoice is the
 * job; with none, the block says so and offers no action.
 */
function FeeNextStep({ invoices }: { invoices: Invoice[] }) {
  const due = invoices.find((i) => i.status !== 'paid');
  return due ? (
    <NextStepCard
      title={`Pay ${formatMinor(due.amountMinor, due.currency)} for ${due.description}`}
      meta={`Due ${formatDate(due.dueAt)}. Payment opens on our payment partner's secure page.`}
      actionLabel="Go to fees and payments"
      href="/app/fees"
    />
  ) : (
    <NextStepCard title="Nothing is due right now" meta="Your next task will show here." />
  );
}

/** Student home: the next thing to do, then courses and dates. */
export function StudentHome({ laterPhase = showLaterPhaseData() }: { laterPhase?: boolean }) {
  // Learning, grades and the timetable are later-phase: outside mock mode their widgets neither
  // load nor show, so no invented record sits next to the student's real invoices (decision 9).
  const me = useStudentProfile();
  const next = useUpNext(laterPhase);
  const courses = useCourses(laterPhase);
  const invoices = useInvoices();
  const events = useEvents(laterPhase);
  return (
    <>
      <QueryState q={me}>{(m) => <h1>Good morning, {m.name.split(' ')[0]}</h1>}</QueryState>
      <div className="split">
        <div className="app-group" style={{ gap: 'var(--space-8)' }}>
          {laterPhase ? (
            <>
              <QueryState q={next}>
                {(n) => (
                  <NextStepCard
                    title={n.title}
                    meta={n.meta}
                    actionLabel={n.actionLabel}
                    href={safeHref(n.href)}
                  />
                )}
              </QueryState>
              <section className="app-group">
                <h2>My courses</h2>
                <QueryState q={courses}>
                  {(list) =>
                    list.map((c) => (
                      <div key={c.id} className="app-group" style={{ gap: 'var(--space-2)' }}>
                        <a href={`/app/courses/${c.id}`}>
                          <strong>
                            {c.code} {c.title}
                          </strong>
                        </a>
                        {/* The professor is an AI, so the name carries the AI badge (principle 7). */}
                        <span className="muted">
                          {c.professor} <AIBadge />
                        </span>
                        <ProgressBar
                          label="Progress"
                          value={c.progress}
                          tone={c.progress > 75 ? 'good' : 'default'}
                        />
                      </div>
                    ))
                  }
                </QueryState>
              </section>
              <section className="app-group">
                <h2>Ask your AI tutor</h2>
                <p>Stuck on something? Get an answer from your course material, with sources.</p>
                <div>
                  <Button variant="ai" href="/app/tutor">
                    Ask the tutor
                  </Button>
                </div>
              </section>
            </>
          ) : (
            <QueryState q={invoices}>{(inv) => <FeeNextStep invoices={inv} />}</QueryState>
          )}
        </div>
        <aside className="split-aside" aria-label="This week">
          <section className="app-group">
            <h2>This week</h2>
            {laterPhase ? (
              <QueryState q={me}>
                {(m) => (
                  <StatTile
                    label="Cumulative GPA"
                    value={(m.cgpaX100 / 100).toFixed(2)}
                    note={`${m.cgpaChangeX100 >= 0 ? 'Up' : 'Down'} ${(Math.abs(m.cgpaChangeX100) / 100).toFixed(2)} this term`}
                    trend={m.cgpaChangeX100 >= 0 ? 'good' : 'warn'}
                  />
                )}
              </QueryState>
            ) : null}
            <QueryState q={invoices}>
              {(inv) => {
                const due = inv.find((i) => i.status !== 'paid');
                return due ? (
                  <StatTile
                    label="Next payment"
                    value={formatMinor(due.amountMinor, due.currency)}
                    note={`Due ${formatDate(due.dueAt)}`}
                    trend="warn"
                  />
                ) : (
                  <StatTile label="Next payment" value="None due" />
                );
              }}
            </QueryState>
          </section>
          {laterPhase ? (
            <section className="app-group">
              <h2>Coming up</h2>
              <QueryState q={events}>
                {(list) => (
                  <ul className="schedule">
                    {list.slice(0, 4).map((e) => (
                      <li key={e.id}>
                        <time dateTime={e.at}>{formatDateTime(e.at)}</time>
                        <span>
                          <a href={safeHref(e.href)}>{e.title}</a>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </QueryState>
            </section>
          ) : null}
        </aside>
      </div>
    </>
  );
}

/** Courses of this term. */
export function CoursesPage() {
  const q = useCourses();
  return (
    <>
      <h1>My courses</h1>
      <div>
        <span className="row">
          <Button href="/app/enrolment">Add or drop courses</Button>
          <Button href="/app/courses/discussions">Open discussions</Button>
          <Button href="/app/courses/labs">Open virtual labs</Button>
          <Button href="/app/courses/library">Open the library</Button>
        </span>
      </div>
      <QueryState q={q}>
        {(list) =>
          list.length === 0 ? (
            <EmptyState
              title="You are not enrolled yet"
              text="Choose your courses to get started."
              actionLabel="Choose courses"
              href="/app/enrolment"
            />
          ) : (
            <section className="app-group">
              {list.map((c) => (
                <div className="list-row" key={c.id}>
                  <h3>
                    <a href={`/app/courses/${c.id}`}>
                      {c.code} {c.title}
                    </a>
                  </h3>
                  <span className="muted">
                    {c.credits} credits · {c.professor} <AIBadge />
                  </span>
                  {c.nextClass ? <span>Next class: {formatDateTime(c.nextClass)}</span> : null}
                  <ProgressBar label="Progress" value={c.progress} />
                </div>
              ))}
            </section>
          )
        }
      </QueryState>
    </>
  );
}

/** Released grades only (LMS-EXAM-06). */
export function GradesPage() {
  const q = useGrades();
  const [appealing, setAppealing] = useState<string | null>(null);
  return (
    <>
      <h1>Grades</h1>
      <Banner tone="info" title="Only released grades show here.">
        A person checks marks before you see them. If you disagree, you can appeal.
      </Banner>
      <QueryState q={q}>
        {(rows) => (
          <DataTable
            caption="Released grades"
            rows={rows as unknown as Record<string, unknown>[]}
            columns={[
              { key: 'course', label: 'Course' },
              { key: 'assessment', label: 'Assessment' },
              {
                key: 'score',
                label: 'Score',
                align: 'right',
                render: (r) => `${r.score} / ${r.outOf}`,
              },
              {
                key: 'checkedBy',
                label: 'Checked by',
                render: (r) =>
                  r.aiMarked ? <AIBadge checkedBy={String(r.checkedBy)} /> : String(r.checkedBy),
              },
              {
                key: 'releasedAt',
                label: 'Released',
                render: (r) => formatDate(String(r.releasedAt)),
              },
              {
                key: 'appeal',
                label: 'Appeal',
                render: (r) => (
                  <Button onClick={() => setAppealing(`${r.course}, ${r.assessment}`)}>
                    Appeal this grade
                  </Button>
                ),
              },
            ]}
          />
        )}
      </QueryState>
      <AppealDialog subject={appealing} onClose={() => setAppealing(null)} />
    </>
  );
}

/** Invoices and what is due (CMS-FIN-01). */
export function FeesPage() {
  const q = useInvoices();
  return (
    <>
      <h1>Fees and payments</h1>
      <QueryState q={q}>
        {(rows) => (
          <>
            <DataTable
              caption="Invoices"
              rows={rows as unknown as Record<string, unknown>[]}
              columns={[
                { key: 'description', label: 'For' },
                {
                  key: 'amountMinor',
                  label: 'Amount',
                  align: 'right',
                  render: (r) => formatMinor(String(r.amountMinor), String(r.currency)),
                },
                { key: 'dueAt', label: 'Due', render: (r) => formatDate(String(r.dueAt)) },
                {
                  key: 'status',
                  label: 'Status',
                  render: (r) => (
                    <StatusChip tone={TONE[r.status as keyof typeof TONE]}>
                      {LABEL[r.status as keyof typeof LABEL]}
                    </StatusChip>
                  ),
                },
              ]}
            />
            <p className="muted">
              Payment opens on our payment partner&apos;s secure page. You will get an email
              receipt.
            </p>
            {rows
              .filter((r) => r.status === 'due-soon')
              .slice(0, 1)
              .map((r) => (
                <div key={r.id}>
                  <Button variant="primary" size="lg">
                    Pay {formatMinor(r.amountMinor, r.currency)}
                  </Button>
                </div>
              ))}
          </>
        )}
      </QueryState>
    </>
  );
}

/** The AI tutor, always labelled as AI. */
export function TutorPage() {
  const [asked, setAsked] = useState(false);
  return (
    <>
      <h1>Ask your AI tutor</h1>
      <Banner tone="info" title="You are talking to an AI.">
        Answers come from your course material, with sources. You can ask for a person at any time.
      </Banner>
      <Card>
        <div style={{ display: 'flex', gap: 'var(--space-3)' }}>
          <Avatar initials="SK" name="You" />
          <p>How does a hash table handle two keys that land in the same slot?</p>
        </div>
        {asked ? (
          <div style={{ display: 'flex', gap: 'var(--space-3)', marginTop: 'var(--space-4)' }}>
            <Avatar initials="A" name="AI tutor" ai />
            {/* An AI answer sits on ai-soft with the AI badge (Design README, Colour). */}
            <div className="ai-answer" role="group" aria-label="Answer from the AI tutor">
              <p>
                <AIBadge />
              </p>
              <p>
                It stores both keys in that slot, usually in a short list. This is called chaining.
              </p>
              <p className="muted">Source: Data Structures, week 6, page 4.</p>
            </div>
          </div>
        ) : null}
      </Card>
      <div className="row">
        <TextField label="Your question" placeholder="Type your question" />
      </div>
      <div className="row">
        <Button variant="ai" onClick={() => setAsked(true)}>
          Ask the tutor
        </Button>
        <Button>Ask a person instead</Button>
      </div>
    </>
  );
}

/** Ways to reach a person. */
export function HelpPage() {
  return (
    <>
      <h1>Help</h1>
      <EmptyState
        title="No open requests"
        text="Questions about fees, courses or access go to our support team."
        actionLabel="Contact support"
        href="/app/help"
      />
    </>
  );
}
