'use client';

import type { ConfirmIdentityRequest, EligibilityView } from '@ivu/contracts';
import { useEffect, useState, type FormEvent } from 'react';
import { Banner, Button, RadioGroup, Select, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { PageHead } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useNavigate, useQueryParams } from '@/lib/router';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const METHOD: Record<ConfirmIdentityRequest['method'], string> = {
  document_check: 'Identity document',
  video_call: 'Video call',
  in_person: 'In person',
};

const NOT_CONFIRMED: { value: NonNullable<ConfirmIdentityRequest['reasonCode']>; label: string }[] =
  [
    { value: 'document_mismatch', label: 'The person does not match the document' },
    { value: 'document_unreadable', label: 'The document could not be read' },
    { value: 'applicant_unavailable', label: 'The applicant did not attend' },
    { value: 'other_concern', label: 'Another concern' },
  ];

/**
 * Identity checks (Decisions 51; task 26): the HQ admissions officer records how an applicant's
 * identity was checked and the result, which an offer needs. No route lists the applications
 * waiting for a check yet, so the officer opens one by the application reference the counsellor
 * passes on; the page says so. Applicants cannot upload identity documents yet (task 6 (e)), so a
 * check is by video call or in person.
 */
export function IdentityChecksPage() {
  const params = useQueryParams();
  const navigate = useNavigate();
  // The reference stays in the address, so the fresh sign-in a check asks for comes back to it.
  const ref = (params.get('application') ?? '').toLowerCase();
  const [id, setId] = useState(ref);
  const { view, setView, error, setError } = useApplication(ref);
  const open = (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setView(null);
    const next = id.trim().toLowerCase();
    if (!UUID.test(next))
      return setError('Enter the application reference the counsellor gave you.');
    navigate(`/hq/admissions/identity?application=${next}`);
  };
  return (
    <>
      <PageHead
        title="Identity checks"
        meta="An offer needs the applicant's identity confirmed by headquarters."
      />
      <Banner tone="info" title="A list of applications waiting for a check is coming.">
        For now, open one by the application reference the counsellor passes on.
      </Banner>
      <form className="app-group" onSubmit={open} noValidate style={{ maxWidth: '32rem' }}>
        <TextField
          label="Application reference"
          value={id}
          onChange={(e) => setId(e.target.value)}
        />
        <div>
          <Button type="submit">Open the application</Button>
        </div>
      </form>
      {error ? (
        <Banner tone="danger" title="Not opened.">
          {error}
        </Banner>
      ) : null}
      {view ? <IdentityPanel view={view} onChange={setView} /> : null}
    </>
  );
}

/** The application the address names, read again whenever the reference changes. */
function useApplication(ref: string) {
  const viewer = useViewer();
  const [view, setView] = useState<EligibilityView | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    setView(null);
    setError('');
    if (!UUID.test(ref)) return;
    let current = true;
    // An answer that arrives after the reference changed is dropped.
    api.hqEligibility(viewer, ref).then(
      (v) => {
        if (current) setView(v);
      },
      (err: unknown) => {
        if (current)
          setError(err instanceof ApiError ? err.message : 'We could not open this application.');
      },
    );
    return () => {
      current = false;
    };
    // Opens again only when the reference in the address changes.
  }, [ref]);
  return { view, setView, error, setError };
}

/** One application's identity checks, and recording a new one when the server allows it. */
function IdentityPanel({
  view,
  onChange,
}: {
  view: EligibilityView;
  onChange: (v: EligibilityView) => void;
}) {
  const viewer = useViewer();
  const mayConfirm = viewer.permissions.includes('admissions.identity.confirm');
  return (
    <section className="app-group" aria-labelledby="identity-app">
      <h2 id="identity-app">Application {view.applicationNumber}</h2>
      {view.identityConfirmations.length === 0 ? (
        <p className="muted">No identity check yet.</p>
      ) : (
        <ul className="schedule" aria-label="Identity checks">
          {[...view.identityConfirmations].reverse().map((c, k) => (
            <li key={c.id}>
              <span>
                {METHOD[c.method]}: {c.result === 'confirmed' ? 'confirmed' : 'not confirmed'}
              </span>
              <span className="muted">
                {formatDateTime(c.createdAt)}
                {k === 0 ? ' · the latest, which counts' : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
      {mayConfirm && view.allowedActions.includes('confirm_identity') ? (
        <ConfirmForm applicationId={view.applicationId} onDone={onChange} />
      ) : (
        <p className="muted">No identity check can be recorded on this application now.</p>
      )}
    </section>
  );
}

/** Records one check; each recorded check starts a new key, since a later check may repeat one. */
function ConfirmForm({
  applicationId,
  onDone,
}: {
  applicationId: string;
  onDone: (v: EligibilityView) => void;
}) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [method, setMethod] = useState<'video_call' | 'in_person'>('video_call');
  const [result, setResult] = useState<'confirmed' | 'not_confirmed'>('confirmed');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [recorded, setRecorded] = useState(0);
  const save = async () => {
    if (result === 'not_confirmed' && !reason) return setError('Choose why it was not confirmed.');
    const body: ConfirmIdentityRequest = {
      method,
      result,
      reasonCode:
        result === 'not_confirmed' ? (reason as ConfirmIdentityRequest['reasonCode']) : null,
      documentId: null,
    };
    setError('');
    try {
      onDone(
        await api.confirmIdentity(
          viewer,
          applicationId,
          body,
          keyFor([applicationId, recorded, body]),
        ),
      );
      setRecorded((n) => n + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not record this check.');
    }
  };
  return (
    <>
      <MethodField method={method} setMethod={setMethod} />
      <ResultFields result={result} setResult={setResult} reason={reason} setReason={setReason} />
      {error ? (
        <Banner tone="danger" title="The check was not recorded.">
          {error}
        </Banner>
      ) : null}
      <p className="muted">Recording a check may ask you to sign in again first.</p>
      <div>
        <Button variant="primary" onClick={() => void save()}>
          Record the check
        </Button>
      </div>
    </>
  );
}

/** The result of a check, and why when it was not confirmed. */
function ResultFields(p: {
  result: 'confirmed' | 'not_confirmed';
  setResult: (v: 'confirmed' | 'not_confirmed') => void;
  reason: string;
  setReason: (v: string) => void;
}) {
  return (
    <>
      <RadioGroup
        legend="Result"
        options={[
          { value: 'confirmed', label: 'The identity is confirmed' },
          { value: 'not_confirmed', label: 'It could not be confirmed' },
        ]}
        value={p.result}
        onChange={(v) => p.setResult(v as 'confirmed' | 'not_confirmed')}
      />
      {p.result === 'not_confirmed' ? (
        <Select label="Why not?" options={NOT_CONFIRMED} value={p.reason} onChange={p.setReason} />
      ) : null}
    </>
  );
}

/** How the identity was checked: a video call or in person (no applicant identity uploads yet). */
function MethodField(p: {
  method: 'video_call' | 'in_person';
  setMethod: (v: 'video_call' | 'in_person') => void;
}) {
  return (
    <RadioGroup
      legend="How did you check it?"
      options={[
        { value: 'video_call', label: 'Video call' },
        { value: 'in_person', label: 'In person' },
      ]}
      value={p.method}
      onChange={(v) => p.setMethod(v as 'video_call' | 'in_person')}
    />
  );
}
