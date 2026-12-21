'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Banner, Button, TextField } from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { safeNext } from '@/features/auth/portals';
import { SignInFrame } from '@/features/auth/SignInFrame';
import { api } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import { useNavigate, useQueryParams } from '@/lib/router';
import { ErrorSummary, type FormProblem } from './ErrorSummary';

type Field = 'givenName' | 'familyName';
const IDS: Record<Field, string> = {
  givenName: 'register-given-name',
  familyName: 'register-family-name',
};
const LABELS: Record<Field, string> = {
  givenName: 'Enter your given name, as on your identity document.',
  familyName: 'Enter your family name, as on your identity document.',
};
const TOO_LONG = 'This name is too long. Use at most 100 characters.';

/**
 * The navy half of the register page: what happens after registering (applicant journey,
 * CMS-ADM-02 and CMS-ADM-04), in place of the sign-in promises.
 */
const AFTER_REGISTERING = [
  'Choose a programme and apply in about 20 minutes',
  'Save your answers and come back at any time',
  'A person checks every document and decision',
  'Follow each step and reply to your offer here',
] as const;

/**
 * Finishes the applicant's account (task 2, `POST /v1/registrations`): their names only. The email
 * comes from the verified sign-in, never from this form (IDN-3, Decisions 17), so there is no
 * email field. A repeat answers the same person, so a second click creates nothing.
 */
export function RegisterPage() {
  const { user } = useAuth();
  const params = useQueryParams();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [names, setNames] = useState<Record<Field, string>>({ givenName: '', familyName: '' });
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const [done, setDone] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (done) heading.current?.focus();
  }, [done]);

  const check = (): Partial<Record<Field, string>> => {
    const found: Partial<Record<Field, string>> = {};
    for (const f of ['givenName', 'familyName'] as const) {
      const v = names[f].trim();
      if (!v) found[f] = LABELS[f];
      else if (v.length > 100) found[f] = TOO_LONG;
    }
    return found;
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setFailed('');
    const found = check();
    setErrors(found);
    setAttempt((n) => n + 1);
    if (Object.keys(found).length) return;
    setBusy(true);
    try {
      await api.register({
        givenName: names.givenName.trim(),
        familyName: names.familyName.trim(),
      });
      await client.invalidateQueries({ queryKey: ['applicant'] });
      setDone(true);
    } catch (err) {
      if (err instanceof ApiError && err.fields.length) {
        const server: Partial<Record<Field, string>> = {};
        for (const f of err.fields)
          if (f.path === 'givenName' || f.path === 'familyName')
            server[f.path] =
              f.code === 'too_big'
                ? TOO_LONG
                : 'This name has a character we cannot use. Check it and try again.';
        setErrors(server);
        setAttempt((n) => n + 1);
      } else {
        setFailed(err instanceof ApiError ? err.message : 'Check your connection and try again.');
      }
    } finally {
      setBusy(false);
    }
  };

  const next = user ? safeNext(params.get('next'), user) : '/application-status';

  const problems: FormProblem[] = (Object.keys(errors) as Field[])
    .filter((f) => errors[f])
    .map((f) => ({ fieldId: IDS[f], message: errors[f] ?? '' }));

  return (
    <SignInFrame
      panelLine="What happens after you create your account"
      promises={AFTER_REGISTERING}
      panelLabel="What happens next"
    >
      {done ? (
        <section className="sign-in-form" role="status">
          <h1 ref={heading} tabIndex={-1}>
            Your account is ready
          </h1>
          <p className="sign-in-lead">
            You can now apply. We send every message about your application to the email address of
            your sign-in account.
          </p>
          <Button variant="primary" size="lg" onClick={() => navigate(next)}>
            Continue
          </Button>
        </section>
      ) : (
        <section className="sign-in-form">
          <h1>Create your account</h1>
          <p className="sign-in-lead">
            Tell us your name as it appears on your identity document. We use it on your
            application.
          </p>
          <ErrorSummary problems={problems} attempt={attempt} />
          <form className="app-group" onSubmit={submit} noValidate>
            <TextField
              id={IDS.givenName}
              label="Given name"
              autoComplete="given-name"
              value={names.givenName}
              error={errors.givenName}
              onChange={(e) => setNames((p) => ({ ...p, givenName: e.target.value }))}
            />
            <TextField
              id={IDS.familyName}
              label="Family name"
              autoComplete="family-name"
              value={names.familyName}
              error={errors.familyName}
              onChange={(e) => setNames((p) => ({ ...p, familyName: e.target.value }))}
            />
            {failed ? (
              <Banner tone="danger" title="We could not create your account.">
                {failed}
              </Banner>
            ) : null}
            <Button variant="primary" size="lg" type="submit" disabled={busy}>
              {busy ? 'Saving…' : 'Save my name'}
            </Button>
          </form>
          <p className="sign-in-note">
            Your email is the one you confirmed when you signed up. You do not type it here. To
            change it, change it in your sign-in account.
          </p>
        </section>
      )}
    </SignInFrame>
  );
}
