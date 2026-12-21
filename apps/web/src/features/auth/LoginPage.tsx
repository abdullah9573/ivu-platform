'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate, useQueryParams } from '@/lib/router';
import { Banner, Button, TextField } from '@/design-system';
import { api } from '@/lib/api';
import { useAuth } from './AuthContext';
import { safeNext } from './portals';
import { USE_MOCKS } from '@/lib/mode';

/** The preview sign-in form. */
export function LoginPage() {
  const { user, signIn, verify } = useAuth();
  const params = useQueryParams();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'password' | 'code'>('password');
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState<{ email?: string; password?: string }>({});
  const [busy, setBusy] = useState(false);

  const [emails, setEmails] = useState<string[]>([]);
  useEffect(() => {
    void api.previewEmails().then(setEmails);
  }, []);

  useEffect(() => {
    if (user) navigate(safeNext(params.get('next'), user));
  }, [user, params, navigate]);
  if (user) return null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    if (step === 'password') {
      const fe: typeof fieldErr = {};
      if (!/^\S+@\S+\.\S+$/.test(email))
        fe.email = 'Enter your email address, like name@example.com.';
      if (!password) fe.password = 'Enter your password.';
      setFieldErr(fe);
      if (Object.keys(fe).length) return;
      setBusy(true);
      const r = await signIn(email, password);
      setBusy(false);
      if (r.status === 'mfa') setStep('code');
      else if (r.status === 'error') setError(r.message);
    } else {
      setBusy(true);
      const r = await verify(code);
      setBusy(false);
      if (!r.ok)
        setError(r.message ?? 'That code did not work. Type the 6 numbers from your app again.');
    }
  };

  return (
    <section className="form-narrow">
      <h1>{step === 'password' ? 'Sign in' : 'Check it is you'}</h1>
      <form onSubmit={submit} className="form-narrow" noValidate>
        {error ? (
          <Banner tone="danger" title="We could not sign you in.">
            {error}
          </Banner>
        ) : null}
        {step === 'password' ? (
          <>
            <TextField
              label="Email"
              type="email"
              autoComplete="username"
              value={email}
              error={fieldErr.email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <TextField
              label="Password"
              type="password"
              autoComplete="current-password"
              value={password}
              error={fieldErr.password}
              hint="Staff, franchise and headquarters accounts also need a second step from Keycloak."
              onChange={(e) => setPassword(e.target.value)}
            />
          </>
        ) : (
          <TextField
            label="6-digit code"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            hint="The preview accepts any 6 numbers."
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          />
        )}
        <div className="row">
          <Button type="submit" variant="primary" size="lg" disabled={busy}>
            {busy ? 'Checking…' : step === 'password' ? 'Sign in' : 'Confirm code'}
          </Button>
          {step === 'code' ? (
            <Button
              onClick={() => {
                setStep('password');
                setError('');
              }}
            >
              Go back
            </Button>
          ) : (
            <a href="/reset-password" style={{ alignSelf: 'center' }}>
              Forgot your password?
            </a>
          )}
        </div>
      </form>
      {USE_MOCKS ? (
        <Banner tone="info" title="Preview mode.">
          This form is for the preview only; the real sign-in happens on the Keycloak page. Use any
          password of 8 or more characters with one of these emails: {emails.join(', ')}. For the
          second step type any 6 numbers.
        </Banner>
      ) : null}
    </section>
  );
}
