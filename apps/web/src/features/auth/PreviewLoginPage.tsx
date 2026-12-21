'use client';

import { useState, type FormEvent } from 'react';
import { Banner, Button, Icon, TextField } from '@/design-system';
import { useAuth } from './AuthContext';
import { BUILDING_ICON, OrDivider, SECOND_CHECK_NOTE } from './SignInFrame';

/**
 * "Prototype only: open a portal" (sign-in design, page 14): each chip opens a portal as one
 * preview person. Teacher opens the staff portal as the registrar, who moderates grades.
 */
const PORTAL_CHIPS = [
  { label: 'Student', personId: 'p-student' },
  { label: 'Teacher', personId: 'p-staff' },
  { label: 'Staff', personId: 'p-finance' },
  { label: 'Centre', personId: 'p-franchise' },
  { label: 'HQ', personId: 'p-hq' },
];

/**
 * The preview sign-in form. Mock mode only: LoginPage loads this module only when the build has
 * mocks, so a production build never contains it (scripts/check-no-mocks.mjs). It takes any
 * password of 8 or more characters for a preview email, and any 6 numbers as the second check.
 */
export function PreviewLoginPage() {
  const { signIn, verify, previewOpen } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'password' | 'code'>('password');
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState<{ email?: string; password?: string }>({});
  const [busy, setBusy] = useState(false);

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

  const open = async (personId: string) => {
    setError('');
    if (!(await previewOpen(personId))) setError('We could not open that portal. Try again.');
  };

  if (step === 'code')
    return (
      <form onSubmit={submit} className="sign-in-form" noValidate>
        <h1>Check it is you</h1>
        <p className="sign-in-lead">Type the 6-digit code from the app on your phone.</p>
        {error ? (
          <Banner tone="danger" title="We could not sign you in.">
            {error}
          </Banner>
        ) : null}
        <TextField
          label="6-digit code"
          inputMode="numeric"
          autoComplete="one-time-code"
          value={code}
          hint="The preview accepts any 6 numbers."
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
        />
        <Button type="submit" variant="primary" size="lg" disabled={busy}>
          {busy ? 'Checking…' : 'Confirm code'}
        </Button>
        <Button
          onClick={() => {
            setStep('password');
            setError('');
          }}
        >
          Go back
        </Button>
      </form>
    );

  return (
    <>
      <form onSubmit={submit} className="sign-in-form" noValidate>
        <h1>Welcome back</h1>
        <p className="sign-in-lead">
          Students, teachers, staff and centres all sign in here. We will take you to the right
          place.
        </p>
        {error ? (
          <Banner tone="danger" title="We could not sign you in.">
            {error}
          </Banner>
        ) : null}
        <TextField
          label="University email"
          type="email"
          autoComplete="username"
          value={email}
          error={fieldErr.email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <div className="sign-in-password">
          <TextField
            label="Password"
            type="password"
            autoComplete="current-password"
            value={password}
            error={fieldErr.password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <a className="sign-in-forgot" href="/reset-password">
            Forgot password?
          </a>
        </div>
        <Button type="submit" variant="primary" size="lg" disabled={busy}>
          {busy ? 'Checking…' : 'Sign in'}
        </Button>
        <OrDivider />
        <Button
          size="lg"
          onClick={() =>
            setError(
              'Signing in with your organisation is not in the preview. Open a portal below.',
            )
          }
        >
          <Icon name={BUILDING_ICON} />
          Sign in with my organisation (SSO)
        </Button>
        <p className="sign-in-note">{SECOND_CHECK_NOTE}</p>
      </form>
      <section className="sign-in-preview" aria-labelledby="preview-portals">
        <h2 id="preview-portals">Prototype only: open a portal</h2>
        <div className="sign-in-chips">
          {PORTAL_CHIPS.map((chip) => (
            <button key={chip.label} type="button" onClick={() => void open(chip.personId)}>
              {chip.label}
            </button>
          ))}
        </div>
      </section>
    </>
  );
}
