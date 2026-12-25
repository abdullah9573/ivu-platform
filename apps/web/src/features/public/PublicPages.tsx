'use client';

import { useState, type FormEvent } from 'react';
import { Banner, Button, EmptyState, StatusChip, TextField } from '@/design-system';
import { api, type CertificateResult } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { USE_MOCKS } from '@/lib/mode';
import { QueryState } from '@/lib/QueryState';
import { useCentres } from '@/lib/useApi';
import { PageHero } from './catalog/PageHero';

/** Public certificate check (CMS-AWARD-04). */
export function VerifyPage() {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CertificateResult | null>(null);

  const check = async (e: FormEvent) => {
    e.preventDefault();
    setResult(null);
    if (!/^IVU-[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(code.trim())) {
      setError('Enter the code exactly as printed, like IVU-XXXX-XXXX.');
      return;
    }
    setError('');
    setBusy(true);
    try {
      setResult(await api.checkCertificate(code));
    } catch {
      setError('We could not check this right now. Try again in a moment.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="app-group" style={{ maxWidth: '36rem' }}>
      <h1>Check a certificate</h1>
      <p className="hero-text">
        Employers and schools can confirm an IVU award. We show only what is needed.
      </p>
      <form className="app-group" onSubmit={check} noValidate>
        <TextField
          label="Certificate code"
          hint="Like IVU-XXXX-XXXX"
          placeholder="IVU-XXXX-XXXX"
          value={code}
          error={error}
          onChange={(e) => setCode(e.target.value)}
        />
        <div>
          <Button variant="primary" type="submit" disabled={busy}>
            {busy ? 'Checking' : 'Check this certificate'}
          </Button>
        </div>
      </form>
      <div role="status" aria-live="polite">
        {result?.state === 'valid' ? (
          <Banner tone="success" title="This certificate is valid.">
            {result.award}, awarded to {result.holder} on {formatDate(result.issued ?? '')}.
          </Banner>
        ) : null}
        {result?.state === 'revoked' ? (
          <Banner tone="danger" title="This certificate has been withdrawn.">
            Do not rely on it. Contact IVU support if you need to confirm the details.
          </Banner>
        ) : null}
        {result?.state === 'unknown' ? (
          <Banner tone="warning" title="We could not find this code.">
            Check the code for typing mistakes. If it is correct, contact IVU support.
          </Banner>
        ) : null}
      </div>
    </section>
  );
}

/** The verified centre directory (FMS-04). */
export function CentresPage() {
  const q = useCentres();
  return (
    <section className="app-group" style={{ maxWidth: '40rem' }}>
      <h1>Learning centres</h1>
      <p className="hero-text">
        Only centres that headquarters has approved are listed. If a centre is not here, it is not
        an IVU centre.
      </p>
      <QueryState q={q}>
        {(list) =>
          list.map((c) => (
            <div key={c.id} className="app-group" style={{ gap: 'var(--space-1)' }}>
              <h2>{c.name}</h2>
              <span>
                {c.city}, {c.country}
              </span>
              <span className="muted">{c.note}</span>
            </div>
          ))
        }
      </QueryState>
    </section>
  );
}

/**
 * The franchise models of FMS-02, as the franchise application form of task 19 offers them. The
 * country master partner is Phase 3 (SRS section 27): it is shown and marked "Coming later", not
 * hidden (owner decision 2026-12-22).
 */
const FRANCHISE_MODELS = [
  {
    name: 'Online support only',
    text: 'You recruit and support students. No building is needed.',
    later: false,
  },
  {
    name: 'Support centre',
    text: 'A place where students study, get help and sit approved exams.',
    later: false,
  },
  {
    name: 'Hybrid centre',
    text: 'Online support plus study rooms and an approved exam room.',
    later: false,
  },
  {
    name: 'Country master partner',
    text: 'Run several centres in one country, with IVU approval for each.',
    later: true,
  },
] as const;

/** Franchise opportunities: the static page of task 33 and task 39 (Decisions 17). */
export function FranchisePage() {
  return (
    <div className="pp-page">
      <PageHero
        crumbs={[{ label: 'Home', href: '/' }, { label: 'Run IVU in your country' }]}
        title="Run IVU in your country"
        lead="We work with education groups who share our standards. Applying starts a review. It does not promise approval."
      />
      <div className="pp-wrap pp-narrow pp-flow">
        <section aria-labelledby="models-title">
          <h2 id="models-title">Ways to work with IVU</h2>
          <ul className="pp-models">
            {FRANCHISE_MODELS.map((m) => (
              <li key={m.name} data-later={m.later ? 'true' : undefined}>
                <h3>
                  {m.name}
                  {m.later ? (
                    <>
                      {' '}
                      <StatusChip>Coming later</StatusChip>
                    </>
                  ) : null}
                </h3>
                <p>{m.text}</p>
                {m.later ? (
                  <p className="pp-note">
                    Not open to applications yet. It opens in a later phase.
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
        <section aria-labelledby="next-title">
          <h2 id="next-title">What happens next</h2>
          <ol className="steps3">
            <li>
              <span className="step-no">1</span>
              <h3>Tell us about your group</h3>
              <span className="muted">Your organisation, country and experience.</span>
            </li>
            <li>
              <span className="step-no">2</span>
              <h3>We check the details</h3>
              <span className="muted">
                Legal, financial and quality checks. This can take several weeks.
              </span>
            </li>
            <li>
              <span className="step-no">3</span>
              <h3>A decision</h3>
              <span className="muted">Headquarters decides and tells you why.</span>
            </li>
          </ol>
        </section>
        <Banner tone="warning" title="Please note.">
          We open new countries only after a full legal review. A centre may not advertise IVU
          programmes before IVU confirms they may be offered there.
        </Banner>
        <div>
          <Button variant="primary" href="/franchise-apply">
            Start an application
          </Button>
        </div>
      </div>
    </div>
  );
}

const HELP = [
  {
    href: '/application-status',
    label: 'Follow your application',
    text: 'Use the reference from your email.',
  },
  { href: '/reset-password', label: 'Reset your password', text: 'We send a link to your email.' },
  { href: '/policies', label: 'Read our policies', text: 'Fees, refunds, appeals and privacy.' },
  // Only services that exist today: the help desk (task 55) and the certificate check are later
  // phases, so this page promises neither (sample-data rule, decision log 2026-12-21).
  { href: '/login', label: 'Sign in to your portal', text: 'For students and staff.' },
] as const;

/** The public Help page: the Help link of the public header (Design README, Layout). */
export function PublicHelpPage() {
  return (
    <section className="app-group" style={{ maxWidth: '40rem' }}>
      <h1>Help</h1>
      <p className="hero-text">Find what you need to do next.</p>
      <ul className="schedule help-list">
        {HELP.map((h) => (
          <li key={h.href}>
            <a href={h.href}>{h.label}</a>
            <span className="muted">{h.text}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * University news. The articles come from the public website of task 33 (Payload); until it is
 * built there is nothing to show, and this page never shows invented news, not even in mock mode
 * (Decisions 23). TODO(M1-33): list the published news from the website API.
 */
export function NewsPage() {
  return (
    <div className="pp-page">
      <PageHero
        crumbs={[{ label: 'Home', href: '/' }, { label: 'News' }]}
        title="News"
        lead="Announcements from Imperial Virtual University."
      />
      <div className="pp-wrap pp-narrow">
        <EmptyState
          title="No news yet"
          text="University announcements will appear here once they are published."
        />
      </div>
    </div>
  );
}

const POLICIES = [
  'Admissions',
  'Fees and refunds',
  'Academic integrity and the use of AI',
  'Appeals and complaints',
  'Privacy',
  'Accessibility',
  'Safeguarding',
];

/**
 * University policies. Their text is published through the public website of task 33 (Payload,
 * with drafts and versions); until then each policy says it is not published yet, and no policy
 * text is typed into this page. TODO(M1-33): link each policy to its published version.
 */
export function PoliciesPage() {
  return (
    <div className="pp-page">
      <PageHero
        crumbs={[{ label: 'Home', href: '/' }, { label: 'Policies' }]}
        title="Policies"
        lead="The rules that apply to applicants and students. Read them before you pay."
      />
      <div className="pp-wrap pp-narrow">
        <ul className="schedule pp-policies">
          {POLICIES.map((p) => (
            <li key={p}>
              <span>{p}</span>
              <span className="muted">Not published yet</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// TODO(M1-37b): send the person to Keycloak's own reset once the realm allows self-service reset.
/**
 * Password reset. Passwords live in Keycloak, and the realm has no self-service reset yet
 * (`resetPasswordAllowed` is off; task 37b), so outside mock mode the page says how to get help
 * instead of pretending to send a link. Mock mode keeps the preview form, which sends nothing.
 */
export function ResetPasswordPage({ mocks = USE_MOCKS }: { mocks?: boolean } = {}) {
  if (!mocks)
    return (
      <section className="app-group" style={{ maxWidth: '30rem' }}>
        <h1>Reset your password</h1>
        <p>
          We reset passwords for you for now. Ask the help desk, and we will send you a link to set
          a new one.
        </p>
        <div>
          <Button variant="primary" href="/help">
            Get help signing in
          </Button>
        </div>
      </section>
    );
  return <PreviewResetPassword />;
}

/** The preview reset form, mock mode only: it sends nothing. */
function PreviewResetPassword() {
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      setError('Enter your email address, like name@example.com.');
      return;
    }
    setError('');
    setSent(true);
  };
  return (
    <section className="app-group" style={{ maxWidth: '30rem' }}>
      <h1>Reset your password</h1>
      {sent ? (
        <div role="status">
          <Banner tone="success" title="Check your email.">
            If an account uses that address, we sent a link. It works for one hour.
          </Banner>
        </div>
      ) : (
        <form className="app-group" onSubmit={submit} noValidate>
          <TextField
            label="Email"
            type="email"
            value={email}
            error={error}
            onChange={(e) => setEmail(e.target.value)}
          />
          <div>
            <Button variant="primary" type="submit">
              Send reset link
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
