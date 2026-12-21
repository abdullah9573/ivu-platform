'use client';

import { useState, type FormEvent } from 'react';
import { useParams } from '@/lib/router';
import {
  Banner,
  Button,
  EmptyState,
  SegmentedControl,
  StatusChip,
  TextField,
} from '@/design-system';
import type { Programme } from '@/mocks/fixtures';
import { api, type CertificateResult } from '@/lib/api';
import { formatDate, formatMinor } from '@/lib/format';
import { USE_MOCKS } from '@/lib/mode';
import { QueryState } from '@/lib/QueryState';
import { useCentres, useProgramme, useProgrammes } from '@/lib/useApi';

function ProgrammeRows({ list }: { list: Programme[] }) {
  return (
    <div role="list">
      {list.map((p) => (
        <div className="prog-row" role="listitem" key={p.id}>
          <div>
            <h3>
              <a href={`/programmes/${p.id}`}>{p.title}</a>
            </h3>
            <span className="muted">
              {p.level} · {p.mode}
            </span>
          </div>
          <span>{p.duration}</span>
          <span>
            <strong>{formatMinor(p.feeMinor, p.currency)}</strong>
            <br />
            <span className="muted">Apply by {formatDate(p.deadline)}</span>
          </span>
          <Button href={`/apply/${p.id}`}>Apply</Button>
        </div>
      ))}
    </div>
  );
}

/** The public programme list. */
export function ProgrammesPage() {
  const q = useProgrammes();
  const [level, setLevel] = useState('All');
  return (
    <section className="app-group">
      <h1>Programmes</h1>
      <p className="hero-text">Every programme shows its fee, length and deadline up front.</p>
      <SegmentedControl
        label="Level"
        options={['All', 'Undergraduate', 'Postgraduate', 'Microcredential']}
        onChange={setLevel}
      />
      <QueryState q={q}>
        {(list) => {
          const shown = level === 'All' ? list : list.filter((p) => p.level === level);
          return shown.length === 0 ? (
            <EmptyState title="No programmes match" text="Try another level." />
          ) : (
            <ProgrammeRows list={shown} />
          );
        }}
      </QueryState>
    </section>
  );
}

/** One programme with fees, deadline and outcomes. */
export function ProgrammeDetailPage() {
  const { id = '' } = useParams();
  const q = useProgramme(id);
  return (
    <QueryState q={q}>
      {(p) => (
        <section className="app-group">
          <h1>{p.title}</h1>
          <div className="row">
            <StatusChip tone="info">{p.level}</StatusChip>
            <StatusChip>{p.duration}</StatusChip>
          </div>
          <p>
            Fee: <strong>{formatMinor(p.feeMinor, p.currency)}</strong>. Apply by{' '}
            {formatDate(p.deadline)}.
          </p>
          <h2>What you will learn</h2>
          <ul>
            {p.outcomes.map((o) => (
              <li key={o}>{o}</li>
            ))}
          </ul>
          <Banner tone="info" title="Before you pay.">
            Ask us which body awards this programme and whether its recognition has limits.
          </Banner>
          <div>
            <Button variant="primary" size="lg" href={`/apply/${p.id}`}>
              Start my application
            </Button>
          </div>
        </section>
      )}
    </QueryState>
  );
}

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

/** Franchise opportunities. */
export function FranchisePage() {
  return (
    <section className="app-group" style={{ maxWidth: '40rem' }}>
      <h1>Run IVU in your country</h1>
      <p className="hero-text">
        We work with education groups who share our standards. Applying starts a review. It does not
        promise approval.
      </p>
      <h2>What happens next</h2>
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
      <div>
        <Button variant="primary" href="/login">
          Start an application
        </Button>
      </div>
    </section>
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

/** University news. */
export function NewsPage() {
  return (
    <section className="app-group" style={{ maxWidth: '40rem' }}>
      <h1>News</h1>
      <EmptyState
        title="No news yet"
        text="University announcements will appear here once they are published."
      />
    </section>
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

/** University policies. */
export function PoliciesPage() {
  return (
    <section className="app-group" style={{ maxWidth: '40rem' }}>
      <h1>Policies</h1>
      <p className="hero-text">
        The rules that apply to applicants and students. Read them before you pay.
      </p>
      <ul className="schedule">
        {POLICIES.map((p) => (
          <li key={p}>
            <span>{p}</span>
            <span className="muted">Not published yet</span>
          </li>
        ))}
      </ul>
    </section>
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
