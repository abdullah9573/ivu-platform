'use client';

import { useState } from 'react';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { Banner, Button, Dialog, RadioGroup } from '@/design-system';
import { api } from '@/lib/api';
import { QueryState } from '@/lib/QueryState';
import { useOffer } from '@/lib/useApi';
import { formatDateTime } from '@/lib/format';
import { useParams } from '@/lib/router';

type Choice = 'accept' | 'decline' | 'waitlist';
const OPTIONS = [
  { value: 'accept', label: 'Accept the offer and keep my place' },
  { value: 'waitlist', label: 'Move me to the waiting list for the next intake' },
  { value: 'decline', label: 'Decline the offer' },
];
const DONE: Record<Choice, string> = {
  accept: 'You have accepted your place.',
  waitlist: 'You are on the waiting list for the next intake.',
  decline: 'You have declined the offer.',
};

/** An offer and the answer to it (CMS-ADM-04). */
export function OfferPage() {
  const { ref = '' } = useParams();
  const [choice, setChoice] = useState<Choice | undefined>();
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Choice | null>(null);
  const [failed, setFailed] = useState(false);
  const keyFor = useIdempotencyKey();
  const offer = useOffer(ref);

  const send = async () => {
    if (!choice) return;
    setBusy(true);
    setFailed(false);
    try {
      await api.respondToOffer(ref, choice, keyFor([ref, choice]));
      setDone(choice);
      setConfirm(false);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  if (done)
    return (
      <section className="app-group" style={{ maxWidth: '34rem' }} role="status">
        <h1>{DONE[done]}</h1>
        <p>
          {done === 'accept'
            ? 'We will email you the next steps, including how to pay your first fee.'
            : 'We have sent a confirmation to your email.'}
        </p>
        <div>
          <Button href="/programmes">Browse programmes</Button>
        </div>
      </section>
    );

  return (
    <section className="app-group" style={{ maxWidth: '34rem' }}>
      <h1>Your offer</h1>
      <QueryState q={offer}>
        {(o) => (
          <p className="hero-text">
            Reference {o.reference}. {o.programmeTitle}, {o.intake} intake. Reply by{' '}
            {formatDateTime(o.replyBy)}.
          </p>
        )}
      </QueryState>
      <RadioGroup
        legend="Your reply"
        options={OPTIONS}
        value={choice}
        onChange={(v) => {
          setChoice(v as Choice);
          setError('');
        }}
      />
      {error ? <p role="alert">{error}</p> : null}
      <div>
        <Button
          variant="primary"
          onClick={() => (choice ? setConfirm(true) : setError('Choose how you want to reply.'))}
        >
          Review my reply
        </Button>
      </div>
      <Dialog open={confirm} title="Send your reply?" onClose={() => setConfirm(false)}>
        <p>{choice ? OPTIONS.find((o) => o.value === choice)?.label : ''}</p>
        <p className="muted">You can write to support to change your mind before the reply date.</p>
        {failed ? (
          <div role="alert">
            <Banner tone="danger" title="Your reply was not sent.">
              Check your connection and try again. Nothing was changed.
            </Banner>
          </div>
        ) : null}
        <div className="row">
          <Button variant="primary" onClick={send} disabled={busy}>
            {busy ? 'Sending' : 'Send reply'}
          </Button>
          <Button onClick={() => setConfirm(false)}>Go back</Button>
        </div>
      </Dialog>
    </section>
  );
}
