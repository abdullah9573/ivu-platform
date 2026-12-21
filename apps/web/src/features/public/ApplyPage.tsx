'use client';

import { useEffect, useRef, useState } from 'react';
import { storedIdempotencyKey } from '@/lib/useIdempotencyKey';
import { useParams } from '@/lib/router';
import { Banner, Button, Checkbox, FileField, Select, Stepper, TextField } from '@/design-system';
import { api } from '@/lib/api';
import { formatDate, formatMinor } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useProgramme } from '@/lib/useApi';
import type { ApplicationInput } from '@/mocks/fixtures';

const STEPS = ['Your details', 'Documents', 'Consent', 'Review'];
const COUNTRIES = [
  'Pakistan',
  'United Arab Emirates',
  'United Kingdom',
  'Saudi Arabia',
  'Other',
].map((c) => ({ value: c, label: c }));

type Errors = Partial<Record<keyof ApplicationInput, string>>;
const empty = (programmeId: string): ApplicationInput => ({
  programmeId,
  fullName: '',
  email: '',
  country: '',
  birthDate: '',
  documents: [],
  altVerification: false,
  consent: false,
});

/** Each step checks only its own fields; messages say what to do (README: never blame the user). */
function validate(step: number, v: ApplicationInput): Errors {
  const e: Errors = {};
  if (step === 1) {
    if (v.fullName.trim().length < 3) e.fullName = 'Enter your full name as it appears on your ID.';
    if (!/^\S+@\S+\.\S+$/.test(v.email)) e.email = 'Enter an email address like name@example.com.';
    if (!v.country) e.country = 'Choose the country you live in.';
    if (!v.birthDate) e.birthDate = 'Enter your date of birth.';
  }
  if (step === 2 && v.documents.length === 0 && !v.altVerification)
    e.documents = 'Add at least one document, or choose the other way to verify below.';
  if (step === 3 && !v.consent)
    e.consent =
      'Tick the box to continue. We cannot process your application without your consent.';
  return e;
}

/** The application form (CMS-ADM-01). */
export function ApplyPage() {
  const { id = '' } = useParams();
  const prog = useProgramme(id);
  const draftKey = `ivu-application-draft-${id}`;
  const [step, setStep] = useState(1);
  const [v, setV] = useState<ApplicationInput>(() => empty(id));
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  // Draft is kept so a dropped connection never loses progress (LMS-CLASS-06 spirit).
  useEffect(() => {
    try {
      setV({ ...empty(id), ...JSON.parse(window.sessionStorage.getItem(draftKey) ?? '{}') });
    } catch {
      /* no draft */
    }
    setDraftLoaded(true);
  }, [id, draftKey]);
  useEffect(() => {
    if (!draftLoaded) return;
    // TODO(M1-40): no personal data in browser storage. Keep the draft on the server (or only in
    // memory) once the applicant signs in for real.
    window.sessionStorage.setItem(draftKey, JSON.stringify(v));
  }, [v, draftKey, draftLoaded]);
  useEffect(() => {
    heading.current?.focus();
  }, [step, done]);

  const set = <K extends keyof ApplicationInput>(k: K, val: ApplicationInput[K]) => {
    setV((p) => ({ ...p, [k]: val }));
    setErrors((p) => ({ ...p, [k]: undefined }));
  };
  const next = () => {
    const e = validate(step, v);
    setErrors(e);
    if (Object.keys(e).length === 0) setStep(step + 1);
  };
  const submit = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const r = await api.submitApplication(v, storedIdempotencyKey(`${draftKey}-key`, v));
      window.sessionStorage.removeItem(draftKey);
      window.sessionStorage.removeItem(`${draftKey}-key`);
      setDone(r.reference);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <QueryState q={prog}>
      {(p) =>
        done ? (
          <section className="form-narrow">
            <h1 ref={heading} tabIndex={-1}>
              We have your application
            </h1>
            <Banner tone="success" title={`Reference ${done}.`}>
              You will get an email confirmation. We will tell you the decision by email and in your
              portal.
            </Banner>
            <div>
              <Button href="/programmes">Go back to programmes</Button>
            </div>
          </section>
        ) : (
          <div className="split">
            <section className="form-narrow">
              <h1 ref={heading} tabIndex={-1}>
                Apply for {p.title}
              </h1>
              <Stepper steps={STEPS} current={step} label="Application steps" />
              {step === 1 && (
                <>
                  <TextField
                    label="Full name"
                    autoComplete="name"
                    value={v.fullName}
                    error={errors.fullName}
                    onChange={(e) => set('fullName', e.target.value)}
                  />
                  <TextField
                    label="Email"
                    type="email"
                    autoComplete="email"
                    value={v.email}
                    error={errors.email}
                    onChange={(e) => set('email', e.target.value)}
                  />
                  <Select
                    label="Country you live in"
                    options={COUNTRIES}
                    value={v.country}
                    error={errors.country}
                    onChange={(x) => set('country', x)}
                  />
                  <TextField
                    label="Date of birth"
                    type="date"
                    value={v.birthDate}
                    error={errors.birthDate}
                    onChange={(e) => set('birthDate', e.target.value)}
                  />
                </>
              )}
              {step === 2 && (
                <>
                  <FileField
                    label="Identity and education documents"
                    hint="ID, and certificates for the level you finished. PDF or photo."
                    files={v.documents}
                    error={errors.documents}
                    onChange={(f) => set('documents', f)}
                  />
                  <Checkbox
                    label="I cannot upload these documents"
                    hint="Choose this and an officer will help you verify another way."
                    checked={v.altVerification}
                    onChange={(c) => set('altVerification', c)}
                  />
                </>
              )}
              {step === 3 && (
                <>
                  <Banner tone="info" title="How we use your information.">
                    We use it only to process your application. An AI may summarise your documents,
                    and a person makes the decision.
                  </Banner>
                  <Checkbox
                    label="I agree to IVU processing my information for this application"
                    checked={v.consent}
                    error={errors.consent}
                    onChange={(c) => set('consent', c)}
                  />
                </>
              )}
              {step === 4 && (
                <>
                  <dl className="app-group">
                    {(
                      [
                        ['Programme', p.title],
                        ['Name', v.fullName],
                        ['Email', v.email],
                        ['Country', v.country],
                        ['Date of birth', v.birthDate],
                        [
                          'Documents',
                          v.documents.length
                            ? v.documents.join(', ')
                            : 'An officer will help you verify',
                        ],
                      ] as const
                    ).map(([k, val]) => (
                      <div className="list-row" key={k}>
                        <dt className="muted">{k}</dt>
                        <dd style={{ margin: 0 }}>{val}</dd>
                      </div>
                    ))}
                  </dl>
                  {failed ? (
                    <Banner tone="danger" title="We could not send your application.">
                      Your answers are saved. Check your connection and select Submit again. It will
                      not create a second application.
                    </Banner>
                  ) : null}
                </>
              )}
              <div className="row">
                {step > 1 && <Button onClick={() => setStep(step - 1)}>Previous step</Button>}
                {step < 4 ? (
                  <Button variant="primary" onClick={next}>
                    {/* Says where the button leads (Design voice): "Continue to documents". */}
                    Continue to {STEPS[step]?.toLowerCase()}
                  </Button>
                ) : (
                  <Button variant="primary" disabled={busy} onClick={submit}>
                    {busy ? 'Sending…' : 'Submit my application'}
                  </Button>
                )}
              </div>
            </section>
            <aside className="split-aside" aria-label="About this programme">
              <section className="app-group">
                <h2>Your programme</h2>
                <dl className="facts">
                  <div>
                    <dt>Programme</dt>
                    <dd>{p.title}</dd>
                  </div>
                  <div>
                    <dt>Level</dt>
                    <dd>{p.level}</dd>
                  </div>
                  <div>
                    <dt>Length</dt>
                    <dd>{p.duration}</dd>
                  </div>
                  <div>
                    <dt>Fee</dt>
                    <dd>{formatMinor(p.feeMinor, p.currency)}</dd>
                  </div>
                  <div>
                    <dt>Apply by</dt>
                    <dd>{formatDate(p.deadline)}</dd>
                  </div>
                </dl>
                <p className="muted">
                  You do not pay anything to apply. Your answers are saved as you go.
                </p>
              </section>
            </aside>
          </div>
        )
      }
    </QueryState>
  );
}
