'use client';

import { useEffect, useRef, useState } from 'react';
import { Banner, Skeleton, Button, ProgressBar, RadioGroup, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { storedIdempotencyKey } from '@/lib/useIdempotencyKey';
import { api } from '@/lib/api';
import { USE_MOCKS } from '@/lib/mode';
import { QueryState } from '@/lib/QueryState';
import { useParams } from '@/lib/router';
import { useExam } from '@/lib/useApi';
import type { Exam } from '@/mocks/fixtures';

interface Saved {
  answers: Record<string, string>;
  flagged: string[];
}

const clock = (s: number) =>
  `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

/** A timed exam with autosave (LMS-EXAM-02). */
export function ExamPage() {
  const { id = '' } = useParams();
  const q = useExam(id);
  return <QueryState q={q}>{(exam) => <Attempt key={exam.id} exam={exam} />}</QueryState>;
}

function Attempt({ exam }: { exam: Exam }) {
  // Saved per person, so the next user of a shared device never sees these answers.
  const { personId } = useViewer();
  const KEY = `ivu-exam-${personId}-${exam.id}`;
  // Autosave: answers survive a refresh or lost connection (LMS-EXAM-02). The server owns the clock.
  // The saved attempt is read after mount so the server and the browser render the same markup.
  const [answers, setAnswers] = useState<Saved['answers']>({});
  const [flagged, setFlagged] = useState<string[]>([]);
  const [endsAt, setEndsAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [ready, setReady] = useState(false);
  useEffect(() => {
    try {
      const s = JSON.parse(window.localStorage.getItem(KEY) ?? '') as Saved;
      setAnswers(s.answers);
      setFlagged(s.flagged);
    } catch {
      /* nothing saved yet */
    }
    setReady(true);
  }, [KEY]);
  // The server resumes an open attempt, so a new key per visit never restarts the clock.
  const attemptKey = useRef(crypto.randomUUID());
  const [startFailed, setStartFailed] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    setStartFailed(false);
    api.startAttempt(exam.id, attemptKey.current).then(
      (a) => {
        // Counted from the seconds the server says are left, so a wrong device clock cannot
        // end the exam early (LMS-EXAM-02).
        if (!live) return;
        const at = Date.now();
        setNow(at);
        setEndsAt(at + a.secondsLeft * 1000);
      },
      () => {
        if (live) setStartFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [exam.id, tries]);
  const left = endsAt === null ? exam.minutes * 60 : Math.max(0, Math.ceil((endsAt - now) / 1000));
  const [n, setN] = useState(0);
  const [reviewing, setReviewing] = useState(false);
  // The button pressed to open or leave the review step disappears with it, so focus moves to
  // the new step's start instead of falling back to the top of the page (WCAG 2.4.3).
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const questionArea = useRef<HTMLElement>(null);
  const reviewSeen = useRef(false);
  useEffect(() => {
    if (reviewing) {
      reviewSeen.current = true;
      reviewHeading.current?.focus();
    } else if (reviewSeen.current) questionArea.current?.focus();
  }, [reviewing]);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (done || !ready) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [done, ready]);

  useEffect(() => {
    // The device backup of answers holds only invented answers: exams are a later-phase page, which
    // renders only in mock mode (laterPhase.ts), and sign-out clears every `ivu-` key. A real
    // attempt never reaches browser storage in plain text (task 37); the encrypted backup (a
    // non-extractable key kept in memory) is part of the Phase 3 exam work.
    if (done || !ready || !USE_MOCKS) return;
    window.localStorage.setItem(KEY, JSON.stringify({ answers, flagged }));
  }, [KEY, answers, flagged, done, ready]);

  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const autoSent = useRef(false);

  // The saved attempt is only removed once the answers have arrived.
  const finish = async () => {
    setSending(true);
    setFailed(false);
    try {
      // Saved on the device, so a resend after a reload is not a second submission.
      const key = storedIdempotencyKey(`${KEY}-submit`, answers, window.localStorage);
      await api.submitExam(exam.id, answers, key);
      window.localStorage.removeItem(KEY);
      window.localStorage.removeItem(`${KEY}-submit`);
      setDone(true);
    } catch {
      setFailed(true);
    } finally {
      setSending(false);
    }
  };

  // When the time is over the answers are sent once without asking. The server owns the real clock.
  useEffect(() => {
    if (!ready || done || endsAt === null || left > 0 || autoSent.current) return;
    autoSent.current = true;
    void finish();
  });
  const q = exam.questions[n];
  const answered = Object.keys(answers).length;

  if (startFailed)
    return (
      <div className="exam-wrap" role="alert">
        <Banner tone="danger" title="The exam did not start.">
          Your saved answers are safe. Check your connection and try again.
        </Banner>
        <Button onClick={() => setTries((n) => n + 1)}>Try again</Button>
      </div>
    );
  if (endsAt === null && !done) return <Skeleton />;

  if (done)
    return (
      <div className="exam-wrap">
        <h1>You finished the exam</h1>
        <Banner tone="success" title="Your answers are sent.">
          Results appear in Grades after a person has checked them. You will get an email when they
          are ready.
        </Banner>
        <div>
          <Button variant="primary" href="/app/grades">
            Go to my grades
          </Button>
        </div>
      </div>
    );

  return (
    <div className="exam-wrap">
      <header className="live-bar">
        <div>
          <h1>{exam.title}</h1>
          <span className="muted">
            {answered} of {exam.questions.length} answered
          </span>
        </div>
        <div className="live-bar-right">
          <span role="timer" aria-label="Time left" className="exam-clock">
            {clock(left)}
          </span>
          <StatusChip tone="success">Saved automatically</StatusChip>
          {/* The clear way out of focus mode (Design README, Layout). It opens the review step,
              where the person sees what is unanswered before sending; it never sends by itself. */}
          {reviewing ? null : <Button onClick={() => setReviewing(true)}>Finish exam</Button>}
        </div>
      </header>
      <ProgressBar
        label="Progress"
        value={Math.round((answered / exam.questions.length) * 100)}
        valueText={`${answered} of ${exam.questions.length}`}
      />
      {/* A hint line, not a standing banner, so the one job (the question) stays first (Design
          principle 1). It still says what happens if the connection drops. */}
      <p className="muted">
        If you lose your connection, keep going: your answers are saved on this device and you can
        send them again. The clock keeps running.
      </p>

      {failed ? (
        <div role="alert">
          <Banner tone="danger" title="Your answers were not sent.">
            They are saved on this device. Check your connection and try again.
          </Banner>
          <Button onClick={() => void finish()}>Send again</Button>
        </div>
      ) : null}

      {reviewing ? (
        <section className="app-group">
          <h2 ref={reviewHeading} tabIndex={-1}>
            Review your answers
          </h2>
          <ul className="schedule">
            {exam.questions.map((x, i) => (
              <li key={x.id}>
                <span>Question {i + 1}</span>
                <span>
                  {answers[x.id] ? 'Answered' : <strong>Not answered</strong>}
                  {flagged.includes(x.id) ? ' · Flagged' : ''}
                </span>
              </li>
            ))}
          </ul>
          <div className="row">
            <Button onClick={() => setReviewing(false)}>Go back to questions</Button>
            <Button variant="primary" onClick={() => void finish()} disabled={sending}>
              {sending ? 'Sending' : 'Finish exam'}
            </Button>
          </div>
        </section>
      ) : !q ? null : (
        <div className="split exam-split">
          <section
            ref={questionArea}
            tabIndex={-1}
            className="app-group"
            aria-label={`Question ${n + 1}`}
          >
            <RadioGroup
              legend={`${n + 1}. ${q.text}`}
              options={q.options}
              value={answers[q.id]}
              onChange={(v) => setAnswers({ ...answers, [q.id]: v })}
            />
            <div className="row">
              <Button disabled={n === 0} onClick={() => setN(n - 1)}>
                Previous question
              </Button>
              {n < exam.questions.length - 1 ? (
                <Button variant="primary" onClick={() => setN(n + 1)}>
                  Next question
                </Button>
              ) : (
                <Button variant="primary" onClick={() => setReviewing(true)}>
                  Review my answers
                </Button>
              )}
              <Button
                onClick={() =>
                  setFlagged(
                    flagged.includes(q.id) ? flagged.filter((f) => f !== q.id) : [...flagged, q.id],
                  )
                }
              >
                {flagged.includes(q.id) ? 'Remove flag' : 'Flag for review'}
              </Button>
            </div>
          </section>
          <nav className="split-aside" aria-label="Questions">
            <h2>Questions</h2>
            <div className="exam-nav">
              {exam.questions.map((x, i) => (
                <button
                  key={x.id}
                  type="button"
                  className="exam-dot"
                  aria-current={i === n ? 'step' : undefined}
                  data-done={Boolean(answers[x.id])}
                  aria-label={`Question ${i + 1}${answers[x.id] ? ', answered' : ''}${flagged.includes(x.id) ? ', flagged' : ''}`}
                  onClick={() => setN(i)}
                >
                  {i + 1}
                </button>
              ))}
            </div>
            <p className="muted">
              Need extra time or another way to take this exam? <a href="/app/help">Ask for help</a>
              .
            </p>
          </nav>
        </div>
      )}
    </div>
  );
}
