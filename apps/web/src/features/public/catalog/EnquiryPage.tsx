'use client';

import type { PublicCatalogEntryDetail } from '@ivu/contracts';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Banner, Button, Checkbox, Skeleton, TextArea, TextField } from '@/design-system';
import { ErrorSummary, type FormProblem } from '@/features/applicant/ErrorSummary';
import { api } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import { USE_MOCKS } from '@/lib/mode';
import { useQueryParams } from '@/lib/router';
import { usePublicCatalogEntry } from '@/lib/useApi';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { INQUIRY_MESSAGE_MAX, INQUIRY_NAME_MAX, type InquiryRequest } from '../inquiry';
import { countryName } from './labels';
import { PageHero } from './PageHero';

const IDS = {
  givenName: 'enquiry-given-name',
  familyName: 'enquiry-family-name',
  email: 'enquiry-email',
  phone: 'enquiry-phone',
  message: 'enquiry-message',
  consentGiven: 'enquiry-consent',
} as const;
type Field = keyof typeof IDS;

const MESSAGES: Record<Field, string> = {
  givenName: 'Enter your given name.',
  familyName: 'Enter your family name.',
  email: 'Enter your email address, like name@example.com.',
  phone: 'Enter the phone number with its country code, like +10000000000, or leave it empty.',
  message: `Write your question in ${INQUIRY_MESSAGE_MAX} characters or fewer.`,
  consentGiven: 'Tick the box so that our admissions team may reply to you.',
};

interface Values {
  givenName: string;
  familyName: string;
  email: string;
  phone: string;
  message: string;
  consentGiven: boolean;
}

const empty = (): Values => ({
  givenName: '',
  familyName: '',
  email: '',
  phone: '',
  message: '',
  consentGiven: false,
});

/** The checks the server makes too, so a person learns of a slip without a round trip. */
function check(v: Values): Field[] {
  const bad: Field[] = [];
  if (!v.givenName.trim() || v.givenName.length > INQUIRY_NAME_MAX) bad.push('givenName');
  if (!v.familyName.trim() || v.familyName.length > INQUIRY_NAME_MAX) bad.push('familyName');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email.trim())) bad.push('email');
  if (v.phone.trim() && !/^\+[1-9][0-9]{6,14}$/.test(v.phone.trim())) bad.push('phone');
  if (v.message.length > INQUIRY_MESSAGE_MAX) bad.push('message');
  if (!v.consentGiven) bad.push('consentGiven');
  return bad;
}

/** The form itself, once the programme it is about has loaded. */
function EnquiryForm({ entry }: { entry: PublicCatalogEntryDetail }) {
  const [values, setValues] = useState<Values>(empty);
  const [bad, setBad] = useState<Field[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const [reference, setReference] = useState('');
  const keyFor = useIdempotencyKey();
  const done = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (reference) done.current?.focus();
  }, [reference]);

  const set = <K extends Field>(field: K, value: Values[K]) =>
    setValues((v) => ({ ...v, [field]: value }));
  const errorOf = (field: Field) => (bad.includes(field) ? MESSAGES[field] : undefined);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setFailed('');
    const found = check(values);
    setBad(found);
    setAttempt((n) => n + 1);
    if (found.length) return;
    const phone = values.phone.trim();
    const body: InquiryRequest = {
      catalogEntryId: entry.id,
      givenName: values.givenName.trim(),
      familyName: values.familyName.trim(),
      email: values.email.trim(),
      ...(phone ? { phone } : {}),
      message: values.message.trim(),
      consentGiven: values.consentGiven,
    };
    setBusy(true);
    try {
      const receipt = await api.sendInquiry(body, keyFor(body));
      setReference(receipt.reference);
    } catch (err) {
      const fields =
        err instanceof ApiError
          ? err.fields.map((f) => f.path).filter((p): p is Field => p in IDS)
          : [];
      if (fields.length) {
        setBad(fields);
        setAttempt((n) => n + 1);
      } else
        setFailed(
          err instanceof ApiError && err.status === 429
            ? 'Too many questions were sent from here. Wait a few minutes and try again.'
            : 'We could not send your question. Check your connection and try again.',
        );
    } finally {
      setBusy(false);
    }
  };

  if (reference)
    return (
      <div className="pp-form-done" role="status">
        <h2 ref={done} tabIndex={-1}>
          We have your question
        </h2>
        <p>
          Your reference is <strong>{reference}</strong>. A member of our admissions team, a person,
          replies by email.
        </p>
        <p>
          <a href={`/programmes/${entry.id}`}>Back to {entry.title}</a>
        </p>
      </div>
    );

  const problems: FormProblem[] = bad.map((f) => ({ fieldId: IDS[f], message: MESSAGES[f] }));
  return (
    <form className="pp-form" onSubmit={submit} noValidate>
      <ErrorSummary problems={problems} attempt={attempt} />
      <div className="pp-form-row">
        <TextField
          id={IDS.givenName}
          label="Given name"
          autoComplete="given-name"
          maxLength={INQUIRY_NAME_MAX}
          value={values.givenName}
          error={errorOf('givenName')}
          onChange={(e) => set('givenName', e.target.value)}
        />
        <TextField
          id={IDS.familyName}
          label="Family name"
          autoComplete="family-name"
          maxLength={INQUIRY_NAME_MAX}
          value={values.familyName}
          error={errorOf('familyName')}
          onChange={(e) => set('familyName', e.target.value)}
        />
      </div>
      <TextField
        id={IDS.email}
        label="Email"
        type="email"
        autoComplete="email"
        maxLength={320}
        value={values.email}
        error={errorOf('email')}
        onChange={(e) => set('email', e.target.value)}
      />
      <TextField
        id={IDS.phone}
        label="Phone (optional)"
        hint="With the country code, like +10000000000."
        type="tel"
        autoComplete="tel"
        maxLength={16}
        value={values.phone}
        error={errorOf('phone')}
        onChange={(e) => set('phone', e.target.value)}
      />
      <TextArea
        id={IDS.message}
        label="Your question (optional)"
        hint={`Up to ${INQUIRY_MESSAGE_MAX} characters. Please do not include passwords or bank details.`}
        rows={5}
        value={values.message}
        error={errorOf('message')}
        onChange={(v) => set('message', v)}
      />
      <Checkbox
        id={IDS.consentGiven}
        label={`IVU admissions may contact me about ${entry.title} by email, or by phone if I gave a number.`}
        hint="We use your details only to answer this question. See our privacy policy on the Policies page."
        checked={values.consentGiven}
        error={errorOf('consentGiven')}
        onChange={(v) => set('consentGiven', v)}
      />
      {failed ? (
        <div role="alert">
          <Banner tone="danger" title="Not sent.">
            {failed}
          </Banner>
        </div>
      ) : null}
      <div>
        <Button variant="primary" size="lg" type="submit" disabled={busy}>
          {busy ? 'Sending' : 'Send my question'}
        </Button>
      </div>
    </form>
  );
}

/**
 * The admissions enquiry (task 39; task 33 owns the public route `POST /v1/inquiries`). It is
 * always about one catalog entry, because the server finds the franchise that answers from the
 * entry, never from the form (task 33). Until task 33's route exists, a page outside mock mode
 * says how to reach admissions instead of offering a form that cannot be sent (TODO(M1-33)).
 */
export function EnquiryPage({ mocks = USE_MOCKS }: { mocks?: boolean } = {}) {
  const entryId = useQueryParams().get('entry') ?? '';
  const q = usePublicCatalogEntry(entryId);
  const entry = q.data;
  const crumbs = [
    { label: 'Home', href: '/' },
    { label: 'Programmes', href: '/programmes' },
    ...(entry ? [{ label: entry.title, href: `/programmes/${entry.id}` }] : []),
    { label: 'Ask a question' },
  ];
  let body;
  if (!entryId || (q.error instanceof ApiError && q.error.status === 404))
    body = (
      <p>
        Questions go to the admissions team of the programme you ask about.{' '}
        <a href="/programmes">Choose a programme</a>, then select <em>Ask a question</em> on its
        page.
      </p>
    );
  else if (q.isLoading) body = <Skeleton />;
  else if (!entry)
    body = (
      <Banner tone="danger" title="We could not load this page.">
        Refresh the page. If it keeps happening, try again later.
      </Banner>
    );
  else if (!mocks)
    body = (
      <p>
        Our online question form opens soon. Until then, you can read everything about{' '}
        <a href={`/programmes/${entry.id}`}>{entry.title}</a> on its page, or{' '}
        <a href="/help">find help</a>.
      </p>
    );
  else body = <EnquiryForm entry={entry} />;

  return (
    <div className="pp-page">
      <PageHero
        crumbs={crumbs}
        title="Ask a question"
        lead={
          entry
            ? `About ${entry.title}, for students in ${countryName(entry.countryCode)}. A person from our admissions team replies.`
            : 'A person from our admissions team replies.'
        }
      />
      <div className="pp-wrap pp-narrow">{body}</div>
    </div>
  );
}
