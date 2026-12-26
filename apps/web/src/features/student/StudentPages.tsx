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
  TextField,
} from '@/design-system';
import { AppealDialog } from './AppealDialog';
import { firstDue } from './FeesPage';
import { showLaterPhaseData } from '@/features/later-phase/laterPhase';
import {
  formatDate,
  formatDateTime,
  formatDay,
  formatDayMonth,
  formatMinor,
  formatShortDay,
  formatTime,
  formatToday,
} from '@/lib/format';
import { useAuth } from '@/features/auth/AuthContext';
import { NO_NAME } from '@/features/auth/identity';
import { useNavigate } from '@/lib/router';
import { safeHref } from '@/lib/safeHref';
import { QueryState } from '@/lib/QueryState';
import type { Hold, StudentInvoice } from '@/lib/contracts/student';
import {
  useCourses,
  useEvents,
  useGrades,
  useInvoices,
  useMyHolds,
  useNotifications,
  useUpNext,
} from '@/lib/useApi';

/**
 * The Up next block from the student's real invoices, for the pilot, when learning is not built
 * yet: one job first on every home screen (Design principle 1). It takes the place of the design's
 * "Today" list, which is later-phase.
 */
function FeeNextStep({ invoices }: { invoices: StudentInvoice[] }) {
  const due = firstDue(invoices);
  return due ? (
    <NextStepCard
      title={`Pay ${formatMinor(due.balanceMinor, due.currency)} for ${due.description}`}
      meta={`Due ${formatDayMonth(due.dueOn)}. Payment opens on our payment partner's secure page.`}
      actionLabel="Pay or see your plan"
      href="/app/fees"
    />
  ) : (
    <NextStepCard title="Nothing is due right now" meta="Your next task will show here." />
  );
}

/** The first name to greet with, or empty when GET /v1/me gave no name. */
export function greetingName(displayName: string | undefined): string {
  if (!displayName || displayName === NO_NAME) return '';
  return displayName.trim().split(/\s+/)[0] ?? '';
}

/** Said in a later-phase home section outside mock mode, so the design's layout stays. */
function ComingHere({ text }: { text: string }) {
  return <p className="muted locked-note">{text}</p>;
}

/** The fees block of the home page (03-student-portal page 01, right column; phone 08-01). */
function HomeFees({ invoices, holds }: { invoices: StudentInvoice[]; holds: Hold[] }) {
  const due = firstDue(invoices);
  return (
    <section className="home-fees" aria-labelledby="home-fees-h">
      <h2 id="home-fees-h" className="desk-only">
        Fees
      </h2>
      {due ? (
        <>
          <p className="desk-only">
            {due.description}, <strong>{formatMinor(due.balanceMinor, due.currency)}</strong>, is
            due on {formatDayMonth(due.dueOn)}.
          </p>
          <p className="desk-only">
            <a href="/app/fees">Pay or see your plan</a>
          </p>
          <div className="phone-only home-fee-line">
            <span>
              <strong>
                {formatMinor(due.balanceMinor, due.currency)} due {formatShortDay(due.dueOn)}
              </strong>
              <span className="muted">{due.description}</span>
            </span>
            <a href="/app/fees">Pay</a>
          </div>
        </>
      ) : (
        <p>Nothing is due right now.</p>
      )}
      {holds.length > 0 ? (
        <p>
          <a href="/app/holds">
            {holds.length} {holds.length === 1 ? 'hold' : 'holds'} on your account
          </a>
        </p>
      ) : null}
    </section>
  );
}

/**
 * Student home (03-student-portal page 01; phone 08-01). Learning, the AI tutor, deadlines and
 * notices are later-phase: in mock mode they show sample data; outside it their sections keep the
 * design's place but load nothing, so no invented record sits next to the student's real invoices
 * (decision 9). The fees block is real.
 */
export function StudentHome({ laterPhase = showLaterPhaseData() }: { laterPhase?: boolean }) {
  const { user } = useAuth();
  const firstName = greetingName(user?.displayName);
  const next = useUpNext(laterPhase);
  const courses = useCourses(laterPhase);
  const events = useEvents(laterPhase);
  const notices = useNotifications(laterPhase);
  const invoices = useInvoices();
  const holds = useMyHolds();
  const navigate = useNavigate();
  const now = new Date();
  const classes = (events.data ?? []).filter((e) => e.kind === 'Class');
  const due = (events.data ?? []).filter((e) => e.kind !== 'Class');
  return (
    <>
      <header className="home-head">
        <div>
          <p className="muted">
            <span className="desk-only">{formatToday(now)}</span>
            <span className="phone-only">{formatToday(now, true)}</span>
          </p>
          {/* The name is the person's display name from GET /v1/me (the record holds no name). */}
          <h1>
            <span className="desk-only">Good morning{firstName ? ', ' : ''}</span>
            <span className="phone-only">Hi{firstName ? ' ' : ''}</span>
            {firstName}
          </h1>
        </div>
        {laterPhase && events.data ? (
          <p className="muted desk-only">
            {due.length} {due.length === 1 ? 'thing' : 'things'} due this week ·{' '}
            {classes.length > 0 ? 1 : 0} class today
          </p>
        ) : null}
      </header>
      <div className="home-grid">
        <div className="home-main">
          {laterPhase ? (
            <section className="home-today" aria-labelledby="today-h">
              <h2 id="today-h">
                <span className="desk-only">Today</span>
                <span className="phone-only">Up next</span>
              </h2>
              <ul>
                <QueryState q={next}>
                  {(n) => (
                    <li className="today-row today-first">
                      <time className="today-time" dateTime={classes[0]?.at}>
                        {classes[0] ? formatTime(classes[0].at) : ''}
                      </time>
                      <span>
                        <strong>{n.title}</strong>
                        <span className="muted">{n.meta}</span>
                      </span>
                      <Button variant="primary" href={safeHref(n.href)} className="today-action">
                        {n.actionLabel}
                      </Button>
                    </li>
                  )}
                </QueryState>
                {classes.slice(1, 3).map((e) => (
                  <li key={e.id} className="today-row desk-only">
                    <time className="today-time" dateTime={e.at}>
                      {formatTime(e.at)}
                    </time>
                    <span>
                      <a href={safeHref(e.href)}>
                        <strong>{e.title}</strong>
                      </a>
                      <span className="muted">{formatDay(e.at)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : (
            <QueryState q={invoices}>{(inv) => <FeeNextStep invoices={inv} />}</QueryState>
          )}

          <section className="home-ask desk-only" aria-labelledby="ask-h">
            <h2 id="ask-h">Stuck on something?</h2>
            {laterPhase ? (
              <>
                <form
                  className="ask-row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    navigate('/app/tutor');
                  }}
                >
                  <input
                    className="ivu-input"
                    aria-label="Your question for the AI tutor"
                    placeholder="Ask your AI tutor, in your own words"
                  />
                  <Button type="submit" variant="ai">
                    Ask
                  </Button>
                </form>
                <p className="muted">
                  <AIBadge /> Your tutor is an AI. Answers come from your approved course notes,
                  with the source shown.
                </p>
              </>
            ) : (
              <ComingHere text="The AI tutor is coming. It will answer from your course notes, with the source shown." />
            )}
          </section>

          <section className="home-courses desk-only" aria-labelledby="courses-h">
            <div className="section-head">
              <h2 id="courses-h">My courses</h2>
              <span className="section-links">
                <a href="/app/enrolment">Enrolment</a>
                <a href="/app/courses/library">Library</a>
                <a href="/app/courses">All courses</a>
              </span>
            </div>
            {laterPhase ? (
              <QueryState q={courses}>
                {(list) => (
                  <ul>
                    {list.map((c) => (
                      <li key={c.id} className="course-row">
                        <span>
                          <span>
                            <a href={`/app/courses/${encodeURIComponent(c.id)}`}>
                              <strong>{c.title}</strong>
                            </a>{' '}
                            <span className="muted">{c.code}</span>
                          </span>
                          <span className="muted">
                            {c.professor} <AIBadge />
                          </span>
                        </span>
                        <ProgressBar
                          label="Progress"
                          value={c.progress}
                          valueText={`${c.progress}% done`}
                        />
                      </li>
                    ))}
                  </ul>
                )}
              </QueryState>
            ) : (
              <ComingHere text="Your courses and progress show here when learning opens. You can already choose your courses under Enrolment." />
            )}
          </section>
        </div>

        <aside className="home-side" aria-label="This week">
          <section className="home-due" aria-labelledby="due-h">
            <div className="section-head">
              <h2 id="due-h">
                <span className="desk-only">Due</span>
                <span className="phone-only">Due soon</span>
              </h2>
              {laterPhase ? <a href="/app/timetable">See all</a> : null}
            </div>
            {laterPhase ? (
              <ul>
                {due.slice(0, 3).map((e) => (
                  <li key={e.id} className="due-row">
                    <span className="due-date" aria-hidden="true">
                      <small>{formatShortDay(e.at).split(' ')[1]}</small>
                      <strong>{formatShortDay(e.at).split(' ')[0]}</strong>
                    </span>
                    <span>
                      <a href={safeHref(e.href)}>
                        <strong>{e.title}</strong>
                      </a>
                      <span className="muted">{formatDateTime(e.at)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <ComingHere text="Deadlines and exams show here when learning opens." />
            )}
          </section>

          {laterPhase ? (
            <a className="phone-only home-tutor-card" href="/app/tutor">
              <strong>Ask your AI tutor</strong>
              <span className="muted">Stuck? Ask in your own words</span>
              <AIBadge />
            </a>
          ) : null}

          <QueryState q={invoices}>
            {(inv) => <HomeFees invoices={inv} holds={holds.data ?? []} />}
          </QueryState>

          <section className="home-notices desk-only" aria-labelledby="notices-h">
            <h2 id="notices-h">Notices</h2>
            {laterPhase ? (
              <QueryState q={notices}>
                {(list) => (
                  <ul>
                    {list.slice(0, 2).map((n) => (
                      <li key={n.id} className="notice-row">
                        <a href={safeHref(n.href)}>
                          <strong>{n.title}</strong>
                        </a>
                        <span className="muted">{formatDay(n.at)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </QueryState>
            ) : (
              <ComingHere text="Notices from the registry and your centre show here." />
            )}
          </section>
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
