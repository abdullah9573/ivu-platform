'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Banner, Button, TextArea } from '@/design-system';
import { api } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import { QueryState } from '@/lib/QueryState';
import { useParams } from '@/lib/router';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { ApplicationTimeline } from './ApplicationTimeline';
import type { Application } from './contracts';
import { ErrorSummary } from './ErrorSummary';
import { APPEAL_OUTCOME, refusalFor } from './messages';
import { RegistrationNeeded } from './RegistrationNeeded';
import { needsRegistration, useMyApplication } from './useApplicant';

const MIN = 20;
const MAX = 4000;
const FIELD = 'appeal-grounds';

/**
 * The appeal page frame: the task on the left and "Your application" beside it, as the owner's
 * design draws the offer page ("2. Public site and sign-in", page 18).
 */
function Columns({ app, children }: { app: Application; children: ReactNode }) {
  return (
    <div className="applicant-columns">
      <section className="applicant-task">
        <p className="applicant-eyebrow">
          {app.programmeTitle} · Application {app.applicationNumber}
        </p>
        {children}
      </section>
      <aside className="applicant-side" aria-label="Your application">
        <section>
          <h2>Your application</h2>
          <ApplicationTimeline app={app} />
        </section>
        <section>
          <h2>Need help?</h2>
          <p>Talk to the admissions team before you appeal if anything is unclear.</p>
          <a href="/help">Contact admissions</a>
        </section>
      </aside>
    </div>
  );
}

/** The appeal form for one decision. Shown only when the server allows an appeal now. */
function AppealForm({ app }: { app: Application }) {
  const client = useQueryClient();
  const [grounds, setGrounds] = useState('');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ title: string; text: string } | null>(null);
  const [done, setDone] = useState(false);
  const keyFor = useIdempotencyKey();
  const doneHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (done) doneHeading.current?.focus();
  }, [done]);

  const refuse = (message: string) => {
    setError(message);
    setAttempt((n) => n + 1);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setFailed(null);
    const text = grounds.trim();
    if (text.length < MIN)
      return refuse(`Tell us why you think the decision is wrong, in at least ${MIN} characters.`);
    if (text.length > MAX) return refuse(`Shorten your reasons to at most ${MAX} characters.`);
    setError('');
    setBusy(true);
    try {
      await api.appealDecision(app.id, { grounds: text }, keyFor([app.id, text]));
      // Only the list: refreshing this page's own query would replace the confirmation.
      await client.invalidateQueries({ queryKey: ['applicant', 'applications'] });
      setDone(true);
    } catch (err) {
      const field =
        err instanceof ApiError ? err.fields.find((f) => f.path === 'grounds') : undefined;
      if (field)
        refuse(
          field.code === 'too_big'
            ? `Shorten your reasons to at most ${MAX} characters.`
            : `Tell us why you think the decision is wrong, in at least ${MIN} characters.`,
        );
      else
        setFailed(
          refusalFor(err instanceof ApiError ? err.code : undefined) ?? {
            title: 'Your appeal was not sent.',
            text: 'Check your connection and try again. Nothing was changed.',
          },
        );
    } finally {
      setBusy(false);
    }
  };

  if (done)
    return (
      <Columns app={app}>
        <h1 ref={doneHeading} tabIndex={-1} className="applicant-title">
          We have your appeal
        </h1>
        <p>
          A person from the admissions team reviews it. We will tell you the outcome and its reasons
          by email and on your applications page.
        </p>
        <div>
          <Button variant="primary" href="/application-status">
            Go to my applications
          </Button>
        </div>
      </Columns>
    );

  return (
    <Columns app={app}>
      <h1 className="applicant-title">Appeal the decision</h1>
      <p className="applicant-intro">
        If you think the decision is wrong, tell us why. A person from the admissions team reviews
        your appeal.
      </p>
      {app.decision ? (
        <section className="applicant-section" aria-labelledby="appeal-decision">
          <h2 id="appeal-decision">The reason for the decision</h2>
          <p>{app.decision.reason}</p>
        </section>
      ) : null}
      <ErrorSummary
        problems={error ? [{ fieldId: FIELD, message: error }] : []}
        attempt={attempt}
      />
      <form className="app-group" onSubmit={submit} noValidate>
        <TextArea
          id={FIELD}
          label="Why do you think the decision is wrong?"
          hint="Say what was missed or misread, and mention any document that shows it. Do not include anyone else's personal details."
          rows={8}
          value={grounds}
          error={error}
          onChange={(v) => {
            setGrounds(v);
            setError('');
          }}
        />
        {failed ? (
          <Banner tone="danger" title={failed.title}>
            {failed.text}
          </Banner>
        ) : null}
        <div>
          <Button variant="primary" type="submit" disabled={busy}>
            {busy ? 'Sending…' : 'Send my appeal'}
          </Button>
        </div>
      </form>
    </Columns>
  );
}

/** Route `/appeal/[ref]`: appeal the decision on one of the applicant's applications (CMS-ADM-04). */
export function AppealPage() {
  const { ref = '' } = useParams();
  const q = useMyApplication(ref);
  if (needsRegistration(q.error)) return <RegistrationNeeded next={`/appeal/${ref}`} />;
  return (
    <QueryState q={q}>
      {(app) =>
        app.allowedActions.includes('appeal') ? (
          <AppealForm app={app} />
        ) : (
          <Columns app={app}>
            <h1 className="applicant-title">Appeal the decision</h1>
            {app.appeal && (app.appeal.status === 'upheld' || app.appeal.status === 'rejected') ? (
              <Banner tone="info" title={APPEAL_OUTCOME[app.appeal.status]}>
                Reason: {app.appeal.outcomeReason ?? ''}
              </Banner>
            ) : (
              <Banner
                tone="info"
                title={
                  app.appeal ? 'We already have your appeal.' : 'There is no decision to appeal.'
                }
              >
                {app.appeal
                  ? 'We will tell you the outcome and its reasons by email and on your applications page.'
                  : 'You can appeal once we have told you a decision.'}
              </Banner>
            )}
            <div>
              <Button variant="primary" href="/application-status">
                Go to my applications
              </Button>
            </div>
          </Columns>
        )
      }
    </QueryState>
  );
}
