'use client';

import { useEffect, useRef, useState, type DragEvent } from 'react';
import {
  Banner,
  Button,
  Checkbox,
  RadioGroup,
  Select,
  Skeleton,
  StatusChip,
  TextField,
} from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { api } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import { formatDateTime, formatMinor, formatTime } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useParams } from '@/lib/router';
import { countryChoices } from './countries';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { usePublicCatalogEntry } from '@/lib/useApi';
import type { PublicCatalogEntryDetail } from '@ivu/contracts';
import {
  canApply,
  CLOSED_REASON,
  formatDuration,
  LEVEL_LABEL,
  tuitionOf,
} from '@/features/public/catalog/labels';
import {
  DOCUMENT_TYPES,
  type Application,
  type ApplicationDocument,
  type DocumentKind,
  type FormAnswers,
} from './contracts';
import { ErrorSummary, type FormProblem } from './ErrorSummary';
import {
  applyFieldError,
  DOCUMENT_KINDS,
  refusalFor,
  REJECTIONS,
  UNKNOWN_REFUSAL,
} from './messages';
import { RegistrationNeeded } from './RegistrationNeeded';
import {
  needsRegistration,
  nextPollDelay,
  POLL,
  scanRunning,
  useConsentNotice,
  useMyApplications,
} from './useApplicant';

/**
 * The steps of the owner's design ("2. Public site and sign-in", page 17), cut to this task's
 * scope: the person, their documents with identity and permission on one page, then checking and
 * sending. The programme comes from the page that was chosen.
 */
const STEPS = ['About you', 'Documents and identity', 'Check and send'];

/**
 * Countries the form offers, by ISO code, plus "Another country" (`ZZ`, the ISO code for an
 * unknown country), so every applicant reaches the server's answer. Whether IVU may enrol there is
 * the server's decision (REG-01, country policies of task 1); the screen never filters by it.
 * The programme's own market is added in front (`countryChoices`).
 * TODO(M1-24): take the choices from the server's form choices once task 24 defines them.
 */
export const COUNTRIES = [
  { value: 'PK', label: 'Pakistan' },
  { value: 'AE', label: 'United Arab Emirates' },
  { value: 'GB', label: 'United Kingdom' },
  { value: 'SA', label: 'Saudi Arabia' },
  { value: 'QA', label: 'Qatar' },
  { value: 'ZZ', label: 'Another country' },
];

/** The largest document the form sends; the server keeps its own limit (task 6). */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/**
 * The kinds an applicant may upload. `admissions.evidence` is academic evidence only (task 6,
 * decision (e)): identity documents are sensitive and wait for a sensitive purpose with D15
 * access, which task 6 adds for task 24 (owner decision 2026-12-22, identity confirmation).
 * TODO(M1-24): add `id` back once a sensitive identity purpose exists for applicant uploads.
 */
const KINDS: DocumentKind[] = ['transcript', 'english_test', 'other'];
const KIND_OPTIONS = KINDS.map((k) => ({ value: k, label: DOCUMENT_KINDS[k] }));

/**
 * How documents are checked (page 17, "Confirm your identity"). Uploading is one way; the
 * accessible alternatives of CMS-ADM-02 and task 26 are the others, and each is equally accepted.
 */
const CHECK_OPTIONS = [
  {
    value: 'upload',
    label: 'I will upload my documents',
    hint: 'Use the table above. A person checks each one.',
  },
  {
    value: 'video_call',
    label: 'Video call with an admissions officer',
    hint: 'For anyone who cannot upload, for any reason.',
  },
  {
    value: 'post',
    label: 'Send copies by post',
    hint: 'An officer tells you where to send them.',
  },
];

const CONSENT_MISSING =
  'Tick the box to continue. We cannot process your application without your permission.';

const emptyAnswers = (): FormAnswers => ({
  countryOfResidence: '',
  birthDate: '',
  highestQualification: '',
  alternativeVerification: null,
});

async function sha256Hex(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A document's check state as a word (Design principle 5). */
function DocumentState({ doc }: { doc: ApplicationDocument }) {
  if (doc.status === 'rejected') return <StatusChip tone="danger">Not accepted</StatusChip>;
  if (doc.status === 'available' && doc.scanStatus === 'clean')
    return <StatusChip tone="success">Checked</StatusChip>;
  if (doc.status === 'awaiting_upload')
    return <StatusChip tone="warning">Upload not finished</StatusChip>;
  return <StatusChip tone="info">Uploaded, waiting for check</StatusChip>;
}

/** The step bar of page 17: a rule over each step, with "Step 2 · Done" above its name. */
function StepBar({ current }: { current: number }) {
  return (
    <ol className="applicant-steps" aria-label="Application steps">
      {STEPS.map((name, i) => {
        const n = i + 1;
        const state = n < current ? 'done' : n === current ? 'now' : 'next';
        return (
          <li key={name} data-state={state} aria-current={state === 'now' ? 'step' : undefined}>
            <span className="step-state">
              Step {n}
              {state === 'done' ? ' · Done' : state === 'now' ? ' · Now' : ''}
            </span>
            {name}
          </li>
        );
      })}
    </ol>
  );
}

/** The quiet side column of page 17: the programme, then help. */
function SideColumn({ programme }: { programme: PublicCatalogEntryDetail }) {
  const tuition = tuitionOf(programme);
  return (
    <aside className="applicant-side" aria-label="About this application">
      <section>
        <h2>Your programme</h2>
        <dl className="facts">
          <div>
            <dt>Level</dt>
            <dd>{LEVEL_LABEL[programme.program.level]}</dd>
          </div>
          <div>
            <dt>Length</dt>
            <dd>{formatDuration(programme.durationMonths)}</dd>
          </div>
          {tuition ? (
            <div>
              <dt>Fee</dt>
              <dd>
                {formatMinor(tuition.amountMinor, tuition.currency)}{' '}
                <span className="muted">({tuition.description.toLowerCase()})</span>
              </dd>
            </div>
          ) : null}
          <div>
            <dt>Apply by</dt>
            <dd>{formatDateTime(programme.intake.applicationDeadline)}</dd>
          </div>
        </dl>
        <p>You do not pay anything to apply.</p>
      </section>
      <section>
        <h2>Studied in another country?</h2>
        <p>
          We consider qualifications from other countries. An admissions officer compares yours
          through our equivalence process.
        </p>
      </section>
      <section>
        <h2>Need help?</h2>
        <p>Contact the admissions team with any question about your application.</p>
        <a href="/help">Contact admissions</a>
      </section>
      <section>
        <h2>Need an adjustment?</h2>
        <p>
          Tell the admissions team about a disability or a need. You can already choose a video call
          or post instead of uploading.
        </p>
        <a href="/help">Ask the admissions team about an adjustment</a>
      </section>
    </aside>
  );
}

/** Props of ApplyForm. */
interface ApplyFormProps {
  programme: PublicCatalogEntryDetail;
  draft: Application | undefined;
}

/**
 * The application form (CMS-ADM-02): details, documents with the virus check, identity and
 * permission, then submission. The draft lives only on the server (task 24) and in this page's
 * memory: nothing is written to `sessionStorage` or `localStorage` (Decisions 17). The server
 * decides what is missing, who may enrol and the next status; the checks here only save a round
 * trip.
 */
function ApplyForm({ programme, draft }: ApplyFormProps) {
  const { user } = useAuth();
  const [app, setApp] = useState<Application | undefined>(draft);
  const [step, setStep] = useState(1);
  const [answers, setAnswers] = useState<FormAnswers>(draft?.formAnswers ?? emptyAnswers());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problems, setProblems] = useState<FormProblem[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [refusal, setRefusal] = useState<{ title: string; text: string } | null>(null);
  const [failed, setFailed] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Application | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [kind, setKind] = useState<string>('');
  const [dragOver, setDragOver] = useState(false);
  const [consentTicked, setConsentTicked] = useState(Boolean(draft?.consent));
  const notice = useConsentNotice(step === 2 ? app?.id : undefined);
  const startKey = useIdempotencyKey();
  const saveKey = useIdempotencyKey();
  const uploadKey = useIdempotencyKey();
  const consentKey = useIdempotencyKey();
  const submitKey = useIdempotencyKey();
  const removeKey = useIdempotencyKey();
  // A new upload after a finished one or a removal is a new request, never a replay (review D1).
  const [uploadRound, setUploadRound] = useState(0);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const doneHeading = useRef<HTMLHeadingElement>(null);
  const refusalBox = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const firstRender = useRef(true);

  // Focus follows the step, so a screen reader hears where the person is (WCAG 2.4.3).
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    stepHeading.current?.focus();
  }, [step]);
  useEffect(() => {
    if (done) doneHeading.current?.focus();
  }, [done]);
  useEffect(() => {
    if (refusal) refusalBox.current?.focus();
  }, [refusal]);

  // While a document is in its virus check, ask the server again, backing off, for at most two
  // minutes; any error stops the poll (security review: no unbounded client loop, OWASP API4).
  const running = scanRunning(app);
  const appId = app?.id;
  const [pollStopped, setPollStopped] = useState(false);
  useEffect(() => {
    if (!running || !appId) return;
    let wait = POLL.firstMs;
    let spent = 0;
    let timer: ReturnType<typeof setTimeout>;
    let live = true;
    const tick = () => {
      api.myApplication(appId).then(
        (fresh) => {
          if (!live) return;
          setApp((current) => (current ? { ...current, documents: fresh.documents } : fresh));
          spent += wait;
          wait = nextPollDelay(wait);
          if (spent >= POLL.limitMs) setPollStopped(true);
          else timer = setTimeout(tick, wait);
        },
        () => {
          if (live) setPollStopped(true);
        },
      );
    };
    setPollStopped(false);
    timer = setTimeout(tick, wait);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [running, appId]);

  const fail = (found: Record<string, string>) => {
    setErrors(found);
    setProblems(Object.entries(found).map(([fieldId, message]) => ({ fieldId, message })));
    setAttempt((n) => n + 1);
  };
  const clearProblems = () => {
    setErrors({});
    setProblems([]);
    setRefusal(null);
    setFailed('');
  };

  /** Turns a refusal from the server into words next to the fields, or a banner. */
  const handle = (err: unknown) => {
    if (!(err instanceof ApiError)) {
      setFailed('Check your connection and try again. Your saved answers are kept.');
      return;
    }
    const known = refusalFor(err.code);
    if (known) {
      setRefusal(known);
      return;
    }
    const places = err.fields.map(applyFieldError).filter((p) => p !== undefined);
    if (places.length) {
      const found: Record<string, string> = {};
      for (const p of places) found[p.fieldId] = p.message;
      setErrors(found);
      setProblems(
        places.map((p) => ({
          fieldId: p.fieldId,
          message: p.message,
          onSelect: () => setStep(p.step),
        })),
      );
      setAttempt((n) => n + 1);
      return;
    }
    // A refusal the screen does not know (no field to fix) is never shown as "check your answers":
    // it may be an enrolment block named differently by the backend task (review D4). Only 403 and
    // 422 are refusals; 400, 413, 415 and 429 keep their own message (a file too large, a wrong
    // type, too many requests).
    if (err.status === 403 || err.status === 422) {
      setRefusal(UNKNOWN_REFUSAL);
      return;
    }
    setFailed(err.message);
  };

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setFailed('');
    setRefusal(null);
    try {
      await work();
    } catch (err) {
      handle(err);
    } finally {
      setBusy(false);
    }
  };

  /** Starts the draft on the server the first time, then saves the answers into it. */
  const save = async (next: FormAnswers): Promise<Application> => {
    const current = app ?? (await api.startDraft(programme.id, startKey(['start', programme.id])));
    const saved = await api.saveDraft(
      current.id,
      { formAnswers: next, rowVersion: current.rowVersion },
      saveKey([current.id, current.rowVersion, next]),
    );
    setApp(saved);
    setSavedAt(new Date().toISOString());
    return saved;
  };

  const set = <K extends keyof FormAnswers>(k: K, v: FormAnswers[K], fieldId: string) => {
    setAnswers((p) => ({ ...p, [k]: v }));
    setErrors((p) => ({ ...p, [fieldId]: '' }));
  };

  const continueDetails = () => {
    clearProblems();
    const found: Record<string, string> = {};
    if (!answers.countryOfResidence) found['apply-country'] = 'Choose the country you live in.';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(answers.birthDate))
      found['apply-birth-date'] = 'Enter your date of birth, like 2004-05-06.';
    if (!answers.highestQualification.trim())
      found['apply-qualification'] = 'Enter the highest qualification you have finished.';
    if (Object.keys(found).length) return fail(found);
    void run(async () => {
      await save(answers);
      setStep(2);
    });
  };

  /** Sends one file: asks for the upload, sends the bytes, then says they are sent (task 6). */
  const upload = (file: File | undefined, chosenKind: string) => {
    clearProblems();
    const found: Record<string, string> = {};
    if (!chosenKind) found['apply-document-kind'] = 'Choose what this document is.';
    if (!file) found['apply-document-file'] = 'Choose a file to upload.';
    else if (!(DOCUMENT_TYPES as readonly string[]).includes(file.type))
      found['apply-document-file'] = 'Upload a PDF, PNG or JPEG file.';
    else if (file.size > MAX_UPLOAD_BYTES)
      found['apply-document-file'] = 'This file is larger than 10 MB. Choose a smaller file.';
    if (Object.keys(found).length || !file || !app) {
      if (fileInput.current) fileInput.current.value = '';
      return fail(found);
    }
    void run(async () => {
      const doc = {
        kind: chosenKind as DocumentKind,
        file,
        contentType: file.type as (typeof DOCUMENT_TYPES)[number],
        sha256: await sha256Hex(file),
      };
      const meta = { kind: doc.kind, type: doc.contentType, size: file.size, sha256: doc.sha256 };
      try {
        setApp(await api.attachDocument(app.id, doc, uploadKey([app.id, uploadRound, meta])));
      } catch (e) {
        // A failed round (an expired upload link, say) is retried as a new round, not replayed.
        setUploadRound((n) => n + 1);
        throw e;
      }
      setUploadRound((n) => n + 1);
      setKind('');
      setSavedAt(new Date().toISOString());
      if (fileInput.current) fileInput.current.value = '';
    });
  };

  const remove = (doc: ApplicationDocument) => {
    if (!app) return;
    void run(async () => {
      setApp(await api.removeDocument(app.id, doc.id, removeKey([app.id, doc.id])));
      setUploadRound((n) => n + 1);
    });
  };

  /** A row's Upload button: remembers the kind and opens the file chooser. */
  const uploadFor = (k: DocumentKind) => {
    setKind(k);
    setErrors((p) => ({ ...p, 'apply-document-kind': '' }));
    fileInput.current?.click();
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    // One upload at a time, as the button and the file chooser (security review note).
    if (!busy) upload(e.dataTransfer.files[0], kind);
  };

  const continueDocuments = () => {
    clearProblems();
    const docs = app?.documents.filter((d) => d.status !== 'rejected') ?? [];
    const found: Record<string, string> = {};
    if (docs.some((d) => d.status === 'awaiting_upload'))
      found['apply-document-file'] =
        'An upload did not finish. Remove it and upload the file again.';
    else if (docs.some((d) => d.scanStatus === 'pending'))
      found['apply-document-file'] = 'Wait until every document has passed the virus check.';
    else if (!answers.alternativeVerification && !docs.some((d) => d.status === 'available'))
      found['apply-document-file'] =
        'Add at least one document that has passed the check, or choose another way to check them.';
    if (!consentTicked) found['apply-consent'] = CONSENT_MISSING;
    if (Object.keys(found).length) return fail(found);
    const version = notice.data?.noticeVersionId;
    if (!version) return;
    void run(async () => {
      const saved = await save(answers);
      if (saved.consent?.noticeVersionId !== version)
        setApp(
          await api.giveConsent(
            saved.id,
            version,
            saved.rowVersion,
            consentKey([saved.id, version, saved.rowVersion]),
          ),
        );
      setStep(3);
    });
  };

  const submit = () => {
    clearProblems();
    if (!app) return;
    void run(async () => {
      setDone(await api.submitApplication(app.id, submitKey([app.id, app.rowVersion])));
    });
  };

  if (done)
    return (
      <div className="applicant-columns">
        <section className="applicant-task">
          <p className="applicant-eyebrow">
            {programme.title} · {done.intakeLabel} intake
          </p>
          <h1 ref={doneHeading} tabIndex={-1} className="applicant-title">
            We have your application
          </h1>
          <Banner tone="success" title={`Application ${done.applicationNumber ?? ''}.`}>
            You will get an email confirmation. A person reviews every application, and we will tell
            you the decision by email and on your applications page.
          </Banner>
          <div>
            <Button variant="primary" href="/application-status">
              Go to my applications
            </Button>
          </div>
        </section>
        <SideColumn programme={programme} />
      </div>
    );

  const docs = app?.documents ?? [];
  const choices = countryChoices(programme.countryCode, COUNTRIES);
  const country = choices.find((c) => c.value === answers.countryOfResidence)?.label ?? '';
  const intro = [
    'Tell us about yourself. You can save and come back at any time.',
    'Upload clear photos or scans. We check every document for viruses, then a person checks it by hand.',
    'Check your answers. When you send your application, a person reviews it.',
  ][step - 1];

  return (
    <div className="applicant-columns">
      <section className="applicant-task">
        <StepBar current={step} />
        <div>
          <p className="applicant-eyebrow">
            {programme.title} · {LEVEL_LABEL[programme.program.level]}
          </p>
          <h1 ref={stepHeading} tabIndex={-1} className="applicant-title">
            {STEPS[step - 1]}
          </h1>
        </div>
        <p className="applicant-intro">{intro}</p>
        <ErrorSummary problems={problems} attempt={attempt} />
        {refusal ? (
          <div ref={refusalBox} tabIndex={-1}>
            <Banner tone="danger" title={refusal.title}>
              {refusal.text}
            </Banner>
          </div>
        ) : null}
        {step === 1 && (
          <div className="applicant-section">
            <p className="muted">
              Applying as {user?.displayName || 'you'}. We use the email address of your sign-in
              account; you do not type it here.
            </p>
            <Select
              id="apply-country"
              label="Country you live in"
              options={choices}
              value={answers.countryOfResidence}
              error={errors['apply-country']}
              onChange={(v) => set('countryOfResidence', v, 'apply-country')}
            />
            <TextField
              id="apply-birth-date"
              label="Date of birth"
              type="date"
              autoComplete="bday"
              value={answers.birthDate}
              error={errors['apply-birth-date']}
              onChange={(e) => set('birthDate', e.target.value, 'apply-birth-date')}
            />
            <TextField
              id="apply-qualification"
              label="Highest qualification you have finished"
              hint="For example: secondary school certificate, or a bachelor's degree."
              value={answers.highestQualification}
              error={errors['apply-qualification']}
              onChange={(e) => set('highestQualification', e.target.value, 'apply-qualification')}
            />
          </div>
        )}
        {step === 2 && (
          <>
            <table className="applicant-docs">
              <caption className="ivu-visually-hidden">Your documents and their checks</caption>
              <thead>
                <tr>
                  <th scope="col">Document</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span className="ivu-visually-hidden">Action</span>
                  </th>
                </tr>
              </thead>
              <tbody aria-live="polite">
                {KINDS.flatMap((k) => {
                  const ofKind = docs.filter((d) => d.kind === k);
                  if (!ofKind.length)
                    return [
                      <tr key={k}>
                        <td>{DOCUMENT_KINDS[k]}</td>
                        <td>
                          <StatusChip tone="neutral">Not added</StatusChip>
                        </td>
                        <td>
                          <Button onClick={() => uploadFor(k)} disabled={busy || !app}>
                            Upload <span className="ivu-visually-hidden">{DOCUMENT_KINDS[k]}</span>
                          </Button>
                        </td>
                      </tr>,
                    ];
                  return ofKind.map((d) => (
                    <tr key={d.id}>
                      <td>
                        {DOCUMENT_KINDS[k]}
                        <span className="doc-file">{d.fileName}</span>
                      </td>
                      <td>
                        <DocumentState doc={d} />
                        {d.rejectionReason ? (
                          <span className="doc-note">{REJECTIONS[d.rejectionReason]}</span>
                        ) : null}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="ivu-text-btn"
                          onClick={() => remove(d)}
                          disabled={busy}
                        >
                          Remove <span className="ivu-visually-hidden">{d.fileName}</span>
                        </button>
                      </td>
                    </tr>
                  ));
                })}
              </tbody>
            </table>
            {pollStopped && running ? (
              <Banner tone="warning" title="The virus check is taking longer than usual.">
                Your documents are saved. Refresh the page in a few minutes to see the result.
              </Banner>
            ) : null}
            <div
              className="applicant-drop"
              data-over={dragOver}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={onDrop}
            >
              <h3>Drop files here, or choose from your phone or computer</h3>
              <p className="muted" style={{ margin: 0 }}>
                PDF, JPG or PNG, up to 10 MB each. Files are checked for viruses before anyone opens
                them.
              </p>
              <Select
                id="apply-document-kind"
                label="What is this document?"
                options={KIND_OPTIONS}
                value={kind}
                error={errors['apply-document-kind']}
                onChange={(v) => {
                  setKind(v);
                  setErrors((p) => ({ ...p, 'apply-document-kind': '' }));
                }}
              />
              <div className="ivu-field">
                <label className="ivu-label" htmlFor="apply-document-file">
                  Choose a file
                </label>
                <input
                  ref={fileInput}
                  id="apply-document-file"
                  className="ivu-input ivu-file"
                  type="file"
                  accept={DOCUMENT_TYPES.join(',')}
                  disabled={busy || !app}
                  aria-invalid={errors['apply-document-file'] ? true : undefined}
                  aria-describedby={
                    errors['apply-document-file'] ? 'apply-document-file-error' : undefined
                  }
                  onChange={(e) => upload(e.target.files?.[0], kind)}
                />
                {errors['apply-document-file'] ? (
                  <span className="ivu-error" id="apply-document-file-error" role="alert">
                    {errors['apply-document-file']}
                  </span>
                ) : null}
              </div>
              {busy ? <p role="status">Uploading…</p> : null}
            </div>
            <section className="applicant-section" aria-labelledby="apply-identity">
              <h2 id="apply-identity">Confirm your identity</h2>
              <p className="applicant-intro">
                Do not upload a passport or identity card here. The admissions team will tell you
                how to confirm your identity.
              </p>
            </section>
            <div className="applicant-section applicant-choice">
              <RadioGroup
                id="apply-check"
                legend="How we check your documents"
                options={CHECK_OPTIONS}
                value={answers.alternativeVerification ?? 'upload'}
                onChange={(v) =>
                  set(
                    'alternativeVerification',
                    v === 'video_call' || v === 'post' ? v : null,
                    'apply-check',
                  )
                }
              />
            </div>
            <section className="applicant-section" aria-labelledby="apply-permission">
              <h2 id="apply-permission">Your permission</h2>
              <Checkbox
                id="apply-consent"
                label="I have read and accept the privacy notice."
                checked={consentTicked}
                error={errors['apply-consent']}
                onChange={(c) => {
                  setConsentTicked(c);
                  setErrors((p) => ({ ...p, 'apply-consent': '' }));
                }}
              />
              <QueryState q={notice}>
                {(n) => (
                  <details className="applicant-notice" open>
                    <summary>Read the privacy notice</summary>
                    <h3>{n.title}</h3>
                    <p className="muted">Version {n.versionNo}</p>
                    {n.text
                      .split(/\n\s*\n/)
                      .map((para) => para.trim())
                      .filter(Boolean)
                      .map((para, k) => (
                        <p key={k}>{para}</p>
                      ))}
                  </details>
                )}
              </QueryState>
            </section>
          </>
        )}
        {step === 3 && app && (
          <dl className="app-group">
            {(
              [
                [
                  'Programme',
                  `${programme.title}${app.intakeLabel ? `, ${app.intakeLabel} intake` : ''}`,
                ],
                ['Name', user?.displayName ?? ''],
                ['Email', 'The email address of your sign-in account'],
                ['Country you live in', country],
                ['Date of birth', answers.birthDate],
                ['Highest qualification', answers.highestQualification],
                [
                  'Documents',
                  answers.alternativeVerification
                    ? `An officer will check them ${answers.alternativeVerification === 'post' ? 'by post' : 'in a video call'}`
                    : docs
                        .filter((d) => d.status === 'available')
                        .map((d) => `${d.fileName} (${DOCUMENT_KINDS[d.kind]})`)
                        .join(', '),
                ],
                [
                  'Permission',
                  app.consent ? `Given on ${formatDateTime(app.consent.givenAt)}` : 'Not given',
                ],
              ] as const
            ).map(([k, v]) => (
              <div className="list-row" key={k}>
                <dt className="muted">{k}</dt>
                <dd style={{ margin: 0 }}>{v}</dd>
              </div>
            ))}
          </dl>
        )}
        {failed ? (
          <Banner tone="danger" title="That did not work.">
            {failed}
          </Banner>
        ) : null}
        <div className="applicant-actions">
          {step > 1 && (
            <Button onClick={() => setStep(step - 1)} disabled={busy}>
              Back
            </Button>
          )}
          {step === 1 && (
            <Button variant="primary" onClick={continueDetails} disabled={busy}>
              Save and continue
            </Button>
          )}
          {step === 2 && (
            <Button variant="primary" onClick={continueDocuments} disabled={busy || !notice.data}>
              Save and continue
            </Button>
          )}
          {step === 3 && (
            <Button variant="primary" onClick={submit} disabled={busy}>
              {busy ? 'Sending…' : 'Send my application'}
            </Button>
          )}
          {savedAt ? (
            <span className="applicant-saved" role="status">
              Saved at {formatTime(savedAt)}
            </span>
          ) : null}
        </div>
      </section>
      <SideColumn programme={programme} />
    </div>
  );
}

/**
 * Route `/apply/[id]`: the catalog entry chosen on its programme page (task 39), and the
 * applicant's draft started from that entry (`catalogEntryId`) if there is one. An entry the catalog shows as not open offers
 * no new form (Decisions 16), but a saved draft always opens; the server still checks every gate
 * when the application is sent.
 */
export function ApplyPage() {
  const { id = '' } = useParams();
  const entry = usePublicCatalogEntry(id);
  const mine = useMyApplications();
  if (needsRegistration(mine.error)) return <RegistrationNeeded next={`/apply/${id}`} />;
  if (mine.isLoading) return <Skeleton />;
  // A saved draft stays the applicant's own, whatever the public catalog shows now: the server's
  // answers decide what may happen to it (task 24), not the catalog page.
  const draft = (mine.data ?? []).find((a) => a.catalogEntryId === id && a.status === 'draft');
  if (draft && entry.error instanceof ApiError && entry.error.status === 404)
    return (
      <section className="applicant-task">
        <h1 className="applicant-title">{draft.programmeTitle}</h1>
        <Banner tone="info" title="This programme is no longer listed.">
          Your saved draft is kept. <a href="/application-status">See your applications</a>
        </Banner>
      </section>
    );
  return (
    <QueryState q={entry}>
      {(p) => {
        if (!canApply(p) && !draft)
          return (
            <section className="applicant-task">
              <h1 className="applicant-title">{p.title}</h1>
              <Banner tone="info" title="Applications for this programme are not open.">
                {p.closedReason
                  ? CLOSED_REASON[p.closedReason]
                  : CLOSED_REASON.authorization_not_current}{' '}
                <a href={`/programmes/${p.id}`}>Back to the programme page</a>
              </Banner>
            </section>
          );
        // Whether the person may start an application is the server's answer to `startDraft`.
        return <ApplyForm programme={p} draft={draft} />;
      }}
    </QueryState>
  );
}
