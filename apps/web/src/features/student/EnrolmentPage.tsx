'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import {
  AIBadge,
  Banner,
  Button,
  Dialog,
  EmptyState,
  ProgressBar,
  StatusChip,
  Stepper,
  useToast,
} from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';
import type {
  CourseEnrolment,
  CourseKind,
  EnrolmentSession,
  EnrolmentView,
  Hold,
} from '@/lib/contracts/student';
import { formatDateTime, formatDayMonth } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { OWN_KEY, useMyEnrolment, useMyHolds } from '@/lib/useApi';
import { showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { COURSE_STATUS, RECORDS_STAY_OPEN } from './labels';

const STEPS = ['Check your details', 'Choose courses', 'Fees and plan', 'Confirm'];

/**
 * One course of the open session, whether the student takes it already or could add it. Whether it
 * may change is the server's answer (`allowedActions`); the page only records the wish.
 */
export interface CourseRow {
  offeringId: string;
  code: string;
  title: string;
  credits: number;
  kind: CourseKind;
  meta: string;
  liveClassesPerWeek: number;
  /** The enrollment id when the student takes it already. */
  enrolmentId: string | null;
  status: CourseEnrolment['status'] | null;
  canAdd: boolean;
  canDrop: boolean;
  reason: string | null;
  adviserNote: string | null;
}

/** The courses of one session as rows, taken ones first, from the server's answer. */
export function rowsFor(view: EnrolmentView, sessionId: string): CourseRow[] {
  const taken: CourseRow[] = view.enrolled
    .filter((e) => e.sessionId === sessionId)
    .map((e) => ({
      offeringId: e.offeringId,
      code: e.courseCode,
      title: e.courseTitle,
      credits: e.credits,
      kind: e.kind,
      meta: `${e.courseCode} · ${e.schedule} · ${e.delivery}`,
      liveClassesPerWeek: e.liveClassesPerWeek,
      enrolmentId: e.id,
      status: e.status,
      canAdd: false,
      canDrop: e.allowedActions.includes('drop'),
      reason: null,
      adviserNote: null,
    }));
  const open: CourseRow[] = view.offerings
    .filter((o) => o.sessionId === sessionId)
    .map((o) => ({
      offeringId: o.id,
      code: o.courseCode,
      title: o.courseTitle,
      credits: o.credits,
      kind: o.kind,
      meta: `${o.courseCode} · ${o.schedule} · ${o.delivery}`,
      liveClassesPerWeek: o.liveClassesPerWeek,
      enrolmentId: null,
      status: null,
      canAdd: o.allowedActions.includes('add'),
      canDrop: false,
      reason: o.notOpenReason,
      adviserNote: o.adviserNote,
    }));
  return [...taken, ...open];
}

/** Whether a row counts as chosen: what the server says, changed by the student's wish if any. */
const chosen = (row: CourseRow, wish: Record<string, boolean>): boolean =>
  wish[row.offeringId] ?? row.status === 'enrolled';

/** A course whose choice the student may change now. */
const changeable = (row: CourseRow) =>
  row.status === 'enrolled' ? row.canDrop : row.status === null && row.canAdd;

/** The adds and drops the wishes ask for, adds first so a swap never leaves a gap. */
export function changesFor(rows: CourseRow[], wish: Record<string, boolean>) {
  const adds = rows.filter((r) => r.status === null && chosen(r, wish));
  const drops = rows.filter((r) => r.status === 'enrolled' && !chosen(r, wish));
  return { adds, drops };
}

/** One row of the required list: a tick box with the course, its meta line and its credits. */
function RequiredRow({
  row,
  wish,
  setWish,
}: {
  row: CourseRow;
  wish: Record<string, boolean>;
  setWish: (w: Record<string, boolean>) => void;
}) {
  const id = `course-${row.offeringId}`;
  const locked = !changeable(row);
  return (
    <li className="course-choice" data-locked={locked || undefined}>
      <input
        id={id}
        type="checkbox"
        checked={chosen(row, wish)}
        disabled={locked}
        onChange={(e) => setWish({ ...wish, [row.offeringId]: e.target.checked })}
      />
      <label htmlFor={id}>
        <strong>{row.title}</strong>
        <span className="muted">{row.meta}</span>
        {row.status && row.status !== 'enrolled' ? (
          <StatusChip tone={COURSE_STATUS[row.status].tone}>
            {COURSE_STATUS[row.status].label}
          </StatusChip>
        ) : null}
        {row.reason ? <span className="choice-reason">Not available: {row.reason}</span> : null}
      </label>
      <span className="course-credits">{row.credits} credits</span>
    </li>
  );
}

/** The elective group: one choice, as radio cards. */
function ElectiveGroup({
  rows,
  wish,
  setWish,
}: {
  rows: CourseRow[];
  wish: Record<string, boolean>;
  setWish: (w: Record<string, boolean>) => void;
}) {
  const current = rows.find((r) => chosen(r, wish));
  // Another elective may be chosen only if the current one can be dropped.
  const canSwitch = !current || current.status !== 'enrolled' || current.canDrop;
  const pick = (row: CourseRow) => {
    const next: Record<string, boolean> = { ...wish };
    for (const r of rows) next[r.offeringId] = r.offeringId === row.offeringId;
    setWish(next);
  };
  return (
    <fieldset className="course-electives">
      <legend className="ivu-visually-hidden">Choose 1 elective</legend>
      <ul>
        {rows.map((row) => {
          const id = `course-${row.offeringId}`;
          const isChosen = chosen(row, wish);
          const locked = !isChosen && (!canSwitch || !changeable(row));
          return (
            <li
              key={row.offeringId}
              className="course-choice"
              data-checked={isChosen || undefined}
              data-locked={locked || undefined}
            >
              <input
                id={id}
                type="radio"
                name="elective"
                checked={isChosen}
                disabled={locked}
                onChange={() => pick(row)}
              />
              <label htmlFor={id}>
                <strong>{row.title}</strong>
                {row.reason ? (
                  <span className="choice-reason">Not available: {row.reason}</span>
                ) : row.adviserNote && showLaterPhaseData() ? (
                  <span className="muted">
                    {row.adviserNote} <AIBadge />
                  </span>
                ) : (
                  <span className="muted">{row.meta}</span>
                )}
                {row.status && row.status !== 'enrolled' ? (
                  <StatusChip tone={COURSE_STATUS[row.status].tone}>
                    {COURSE_STATUS[row.status].label}
                  </StatusChip>
                ) : null}
              </label>
              <span className="course-credits">{row.credits} credits</span>
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}

/** The semester summary beside the lists. Credits are whole numbers from the server. */
function YourSemester({
  session,
  rows,
  wish,
  view,
  onContinue,
}: {
  session: EnrolmentSession;
  rows: CourseRow[];
  wish: Record<string, boolean>;
  view: EnrolmentView;
  onContinue: () => void;
}) {
  const picked = rows.filter((r) => chosen(r, wish));
  const credits = picked.reduce((sum, r) => sum + r.credits, 0);
  const live = picked.reduce((sum, r) => sum + r.liveClassesPerWeek, 0);
  // A planning estimate only; the record's credits come from the server's versioned rules
  // (CMS-SIS-04).
  const after = view.programCredits.earned + credits;
  return (
    <aside className="enrol-side" aria-labelledby="your-semester">
      <h2 id="your-semester">Your semester</h2>
      <ProgressBar
        label="Credits chosen"
        value={(credits / session.creditsMax) * 100}
        valueText={`${credits} of ${session.creditsMin} to ${session.creditsMax}`}
      />
      <dl className="facts">
        <div>
          <dt>Live classes per week</dt>
          <dd>{live}</dd>
        </div>
        <div>
          <dt>Timetable clashes</dt>
          <dd>Checked when you confirm</dd>
        </div>
        <div>
          <dt>If you pass these</dt>
          <dd>
            About {after} of {view.programCredits.required} credits
          </dd>
        </div>
      </dl>
      <Button variant="primary" size="lg" className="full-width" onClick={onContinue}>
        Continue to fees
      </Button>
      <div className="adviser-box">
        <strong>Not sure what to choose?</strong>
        <p>Ask the AI adviser, or book 15 minutes with a human adviser.</p>
        {/* The adviser features come later; their buttons are shown locked. */}
        <Button variant="ai" disabled>
          Ask the AI adviser
        </Button>
        <Button disabled>Book an adviser</Button>
        <p className="muted">Advisers can be booked through Help for now.</p>
      </div>
    </aside>
  );
}

/** The confirm step: sends each change once, with its own idempotency key, and shows each result. */
function ConfirmStep({
  rows,
  wish,
  onBack,
  onDone,
}: {
  rows: CourseRow[];
  wish: Record<string, boolean>;
  onBack: () => void;
  onDone: () => void;
}) {
  const viewer = useViewer();
  const client = useQueryClient();
  const toast = useToast();
  // One key per change, kept across retries of Confirm, so a change the server already made is
  // answered as a replay instead of done twice (AGENTS.md section 4, "Retries are safe").
  const keys = useRef(new Map<string, string>());
  const keyOf = (name: string) => {
    const known = keys.current.get(name);
    if (known) return known;
    const made = crypto.randomUUID();
    keys.current.set(name, made);
    return made;
  };
  const { adds, drops } = changesFor(rows, wish);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const confirm = async () => {
    setBusy(true);
    const failed: string[] = [];
    for (const r of adds) {
      try {
        await api.addCourse(r.offeringId, viewer, keyOf(`add:${r.offeringId}`));
      } catch (e) {
        failed.push(`${r.code}: ${e instanceof ApiError ? e.message : 'not added. Try again.'}`);
      }
    }
    // A drop is sent only when every add went through, so a swap never leaves the student with
    // neither course.
    if (failed.length > 0 && drops.length > 0)
      failed.push('Your drops were not sent, so you keep those courses. Try again.');
    for (const r of failed.length > 0 ? [] : drops) {
      try {
        await api.changeCourse(r.enrolmentId ?? '', 'drop', viewer, keyOf(`drop:${r.enrolmentId}`));
      } catch (e) {
        failed.push(`${r.code}: ${e instanceof ApiError ? e.message : 'not dropped. Try again.'}`);
      }
    }
    // Fees and holds may follow from a change, so they are read again too.
    await client.invalidateQueries({ queryKey: [OWN_KEY, viewer.personId] });
    setBusy(false);
    setErrors(failed);
    if (failed.length === 0) {
      toast('Your courses are saved.');
      onDone();
    }
  };

  return (
    <section className="app-group" aria-labelledby="confirm-h">
      <h2 id="confirm-h">Confirm your courses</h2>
      {adds.length + drops.length === 0 ? (
        <p>You have not changed any courses.</p>
      ) : (
        <ul className="link-list">
          {adds.map((r) => (
            <li key={r.offeringId}>
              Add {r.code} {r.title}, {r.credits} credits
            </li>
          ))}
          {drops.map((r) => (
            <li key={r.offeringId}>
              Drop {r.code} {r.title}. It is removed from your record.
            </li>
          ))}
        </ul>
      )}
      {errors.length > 0 ? (
        <Banner tone="danger" title="Some changes were not made.">
          {errors.join(' ')}
        </Banner>
      ) : null}
      <div className="row">
        <Button
          variant="primary"
          onClick={() => void confirm()}
          disabled={busy || adds.length + drops.length === 0}
        >
          Confirm my courses
        </Button>
        <Button onClick={onBack}>Back to courses</Button>
      </div>
    </section>
  );
}

/** A hold that stops new course choices, said before the lists (FINF-07). */
function HoldNotice({ holds }: { holds: Hold[] }) {
  if (!holds.some((h) => h.blocks.registration)) return null;
  return (
    <Banner tone="warning" title="A hold stops new course choices.">
      You can still see and keep your current courses. {RECORDS_STAY_OPEN}{' '}
      <a href="/app/holds">See your holds</a>
    </Banner>
  );
}

/** Withdrawal from a course in progress, after its drop deadline: confirmed, then sent once. */
function WithdrawDialog({
  enrolment,
  onClose,
}: {
  enrolment: CourseEnrolment;
  onClose: () => void;
}) {
  const viewer = useViewer();
  const client = useQueryClient();
  const toast = useToast();
  const keyFor = useIdempotencyKey();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    setBusy(true);
    setError('');
    try {
      await api.changeCourse(enrolment.id, 'withdraw', viewer, keyFor({ withdraw: enrolment.id }));
      await client.invalidateQueries({ queryKey: [OWN_KEY, viewer.personId] });
      toast(`You withdrew from ${enrolment.courseCode}.`);
      onClose();
    } catch (e) {
      setError(
        e instanceof ApiError ? e.message : 'We could not save this. Try again in a moment.',
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open title={`Withdraw from ${enrolment.courseCode}`} onClose={onClose}>
      <div className="app-group">
        <p>
          <strong>
            {enrolment.courseCode} {enrolment.courseTitle}
          </strong>
        </p>
        <p>
          You leave the class. Your record shows W for this course, and fees may still be charged
          under the refund rules.
        </p>
        {error ? (
          <Banner tone="danger" title="We could not make this change.">
            {error}
          </Banner>
        ) : null}
        <div className="row">
          <Button variant="danger" onClick={() => void confirm()} disabled={busy}>
            Withdraw from course
          </Button>
          <Button onClick={onClose}>Keep things as they are</Button>
        </div>
      </div>
    </Dialog>
  );
}

/** Courses in sessions whose choices are closed, with withdrawal while the server allows it. */
function InProgress({ view }: { view: EnrolmentView }) {
  const [withdrawing, setWithdrawing] = useState<CourseEnrolment | null>(null);
  const closed = view.sessions.filter((s) => !s.addOpen);
  const list = view.enrolled.filter((e) => closed.some((s) => s.id === e.sessionId));
  if (list.length === 0) return null;
  return (
    <section className="app-group" aria-labelledby="progress-h">
      <h2 id="progress-h">Courses in progress</h2>
      {closed.map((s) => (
        <p key={s.id} className="muted">
          {s.name}: you can withdraw until {formatDateTime(s.withdrawUntil)}. Your record then shows
          W.
        </p>
      ))}
      <ul className="course-list">
        {list.map((e) => (
          <li key={e.id} className="course-choice">
            <span>
              <strong>
                {e.courseCode} {e.courseTitle}
              </strong>
              <StatusChip tone={COURSE_STATUS[e.status].tone}>
                {COURSE_STATUS[e.status].label}
              </StatusChip>
            </span>
            {e.allowedActions.includes('withdraw') ? (
              <Button onClick={() => setWithdrawing(e)}>Withdraw from {e.courseCode}</Button>
            ) : null}
          </li>
        ))}
      </ul>
      {withdrawing ? (
        <WithdrawDialog enrolment={withdrawing} onClose={() => setWithdrawing(null)} />
      ) : null}
    </section>
  );
}

/** The four steps for the session open for choices (03-student-portal page 09). */
function EnrolFlow({ session, view }: { session: EnrolmentSession; view: EnrolmentView }) {
  const [step, setStep] = useState(2);
  const [wish, setWish] = useState<Record<string, boolean>>({});
  const rows = rowsFor(view, session.id);
  const required = rows.filter((r) => r.kind === 'required');
  const electives = rows.filter((r) => r.kind === 'elective');
  return (
    <>
      <div className="enrol-steps">
        <Stepper steps={STEPS} current={step} label="Enrolment steps" />
      </div>
      {step === 2 ? (
        <div className="enrol-grid">
          <div className="enrol-main">
            <section className="course-group" aria-labelledby="req-h">
              <div className="course-group-head">
                <h2 id="req-h">Required courses</h2>
                <span className="muted">Required for your programme</span>
              </div>
              <ul>
                {required.map((r) => (
                  <RequiredRow key={r.offeringId} row={r} wish={wish} setWish={setWish} />
                ))}
              </ul>
            </section>
            {electives.length > 0 ? (
              <section className="course-group" aria-labelledby="ele-h">
                <div className="course-group-head">
                  <h2 id="ele-h">Choose 1 elective</h2>
                  {/* The AI adviser is later-phase: its line shows only with its sample data. */}
                  {showLaterPhaseData() && electives.some((e) => e.adviserNote) ? (
                    <span className="muted">
                      The AI adviser marked the best fits for your goals <AIBadge />
                    </span>
                  ) : null}
                </div>
                <ElectiveGroup rows={electives} wish={wish} setWish={setWish} />
              </section>
            ) : null}
          </div>
          <YourSemester
            session={session}
            rows={rows}
            wish={wish}
            view={view}
            onContinue={() => setStep(3)}
          />
        </div>
      ) : step === 3 ? (
        <section className="app-group" aria-labelledby="fees-h">
          <h2 id="fees-h">Fees and plan</h2>
          <p>
            The finance team adds the fees for your courses to your invoices. You can see what you
            owe and your payment plan on <a href="/app/fees">Fees and payments</a>.
          </p>
          <div className="row">
            <Button variant="primary" onClick={() => setStep(4)}>
              Continue to confirm
            </Button>
            <Button onClick={() => setStep(2)}>Back to courses</Button>
          </div>
        </section>
      ) : (
        <ConfirmStep
          rows={rows}
          wish={wish}
          onBack={() => setStep(2)}
          onDone={() => {
            setWish({});
            setStep(2);
          }}
        />
      )}
    </>
  );
}

/**
 * Enrolment (03-student-portal page 09): choose the courses of the open session in four steps, and
 * withdraw from courses in progress (CMS-SIS-03). The server decides what may change; deadlines,
 * prerequisites, seats and holds come with its answer.
 */
export function EnrolmentPage() {
  const q = useMyEnrolment();
  const holds = useMyHolds();
  return (
    <QueryState q={q}>
      {(view) => {
        const open = view.sessions.find((s) => s.addOpen);
        return (
          <>
            <header className="page-head">
              <h1>{open ? `Enrol for ${open.name}` : 'Enrolment'}</h1>
              <p className="page-sub">
                {open
                  ? `${open.name} · enrolment closes ${formatDayMonth(open.addUntil)} · takes about 10 minutes`
                  : 'Enrolment is closed for now. The next window shows here when it opens.'}
              </p>
            </header>
            {holds.data ? <HoldNotice holds={holds.data} /> : null}
            {open ? (
              <EnrolFlow session={open} view={view} />
            ) : view.enrolled.length === 0 ? (
              <EmptyState title="No courses to show" text="Courses open for enrolment show here." />
            ) : null}
            <InProgress view={view} />
          </>
        );
      }}
    </QueryState>
  );
}
