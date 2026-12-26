'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Banner, Button, Dialog, StatusChip } from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { api } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import { formatDateTime } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useParams } from '@/lib/router';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { ApplicationTimeline } from './ApplicationTimeline';
import type { Application, Offer } from './contracts';
import { OFFER_STATUS, refusalFor } from './messages';
import { RegistrationNeeded } from './RegistrationNeeded';
import { needsRegistration, useMyApplication, useMyOffer } from './useApplicant';

type Reply = 'accept' | 'decline';
const LABELS: Record<Reply, string> = {
  accept: 'Accept the offer and keep my place',
  decline: 'Decline the offer',
};
const CONDITION_TONE = {
  pending: 'warning',
  met: 'success',
  waived: 'success',
  failed: 'danger',
} as const;
const CONDITION_WORD = {
  pending: 'Still needed',
  met: 'Done',
  waived: 'Not needed',
  failed: 'Not met',
};

/**
 * The offer, after the owner's design ("2. Public site and sign-in", page 18): the offer card with
 * its conditions and the two replies, and "Your application" beside it. Accept or decline only:
 * only staff manage the waiting list (task 27). Fees and the recognition note come later from
 * the catalog (task 39); this card never types them.
 */
function OfferReply({ offer, app }: { offer: Offer; app: Application | undefined }) {
  const client = useQueryClient();
  const { user } = useAuth();
  const [choice, setChoice] = useState<Reply | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ title: string; text: string } | null>(null);
  const [done, setDone] = useState<Offer | null>(null);
  const keyFor = useIdempotencyKey();
  const doneHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (done) doneHeading.current?.focus();
  }, [done]);

  const send = async () => {
    if (!choice) return;
    setBusy(true);
    setFailed(null);
    try {
      // The same key on a retry returns the first answer, so a double click accepts once (task 27).
      const result = await api.replyToOffer(
        offer.applicationId,
        offer.id,
        choice,
        keyFor([offer.id, choice]),
      );
      // Only the list: refreshing this page's own query would replace the confirmation.
      await client.invalidateQueries({ queryKey: ['applicant', 'applications'] });
      setDone(result);
      setChoice(null);
    } catch (err) {
      setFailed(
        refusalFor(err instanceof ApiError ? err.code : undefined) ?? {
          title: 'Your reply was not sent.',
          text: 'Check your connection and try again. Nothing was changed.',
        },
      );
    } finally {
      setBusy(false);
    }
  };

  const shown = done ?? offer;
  const open = !done && offer.allowedActions.length > 0;
  const conditions = offer.kind === 'conditional' ? offer.conditions : [];

  return (
    <div className="applicant-columns">
      <section className="applicant-task">
        <article className="applicant-offer" aria-labelledby="offer-title">
          <p className="applicant-offer-over">
            {offer.kind === 'conditional' ? 'Conditional offer' : 'Offer'} ·{' '}
            {OFFER_STATUS[shown.status]}
          </p>
          {done ? (
            <h1 id="offer-title" ref={doneHeading} tabIndex={-1} className="applicant-offer-title">
              {done.status === 'accepted'
                ? 'You have accepted your place'
                : 'You have declined the offer'}
            </h1>
          ) : (
            <h1 id="offer-title" className="applicant-offer-title">
              {offer.status === 'issued'
                ? `Congratulations${user?.displayName ? `, ${user.displayName}` : ''}. We would like to offer you a place.`
                : 'Your offer'}
            </h1>
          )}
          <p className="applicant-intro">
            {offer.programmeTitle}
            {offer.intakeLabel ? `, starting ${offer.intakeLabel}` : ''}. Application{' '}
            {offer.applicationNumber}.
          </p>
          {done ? (
            <p role="status">
              {done.status === 'accepted'
                ? 'We will email you the next steps, including how to pay your first fee. Your student record is made once the required checks are done.'
                : 'We have sent a confirmation to your email.'}
            </p>
          ) : null}
          {conditions.length ? (
            <section className="applicant-offer-part" aria-labelledby="offer-conditions">
              <h2 id="offer-conditions">
                {conditions.length === 1 ? 'Your one condition' : 'Your conditions'}
              </h2>
              <ul>
                {conditions.map((c) => (
                  <li key={c.code}>
                    <span>{c.description}</span>
                    <StatusChip tone={CONDITION_TONE[c.status]}>
                      {CONDITION_WORD[c.status]}
                    </StatusChip>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {offer.status === 'issued' && !done ? (
            <p className="applicant-offer-part">Reply by {formatDateTime(offer.expiresAt)}.</p>
          ) : null}
          {open ? (
            <div className="row">
              {offer.allowedActions.includes('accept') ? (
                <Button variant="primary" size="lg" onClick={() => setChoice('accept')}>
                  Accept my offer
                </Button>
              ) : null}
              {offer.allowedActions.includes('decline') ? (
                <button type="button" className="ivu-text-btn" onClick={() => setChoice('decline')}>
                  Decline
                </button>
              ) : null}
            </div>
          ) : (
            <div>
              <Button href="/application-status">Go to my applications</Button>
            </div>
          )}
        </article>
      </section>
      <aside className="applicant-side" aria-label="Your application">
        <section>
          <h2>Your application</h2>
          {app ? <ApplicationTimeline app={app} offer={shown} /> : null}
        </section>
        <section>
          <h2>Not the result you hoped for?</h2>
          <p>
            Every decision comes with its reasons. If you think we made a mistake, you can appeal it
            from your applications page.
          </p>
          <a href="/help">How appeals work</a>
        </section>
      </aside>
      <Dialog
        open={choice !== null}
        title={choice === 'decline' ? 'Decline this offer?' : 'Accept this offer?'}
        onClose={() => setChoice(null)}
      >
        <p>{choice ? LABELS[choice] : ''}</p>
        <p className="muted">
          {choice === 'decline'
            ? 'You cannot take this back. To study with us later, you would need to apply again.'
            : 'You can write to support before the reply date if your plans change.'}
        </p>
        {failed ? (
          <Banner tone="danger" title={failed.title}>
            {failed.text}
          </Banner>
        ) : null}
        <div className="row">
          <Button variant="primary" onClick={send} disabled={busy}>
            {busy ? 'Sending…' : 'Send my reply'}
          </Button>
          <Button onClick={() => setChoice(null)}>Go back</Button>
        </div>
      </Dialog>
    </div>
  );
}

/** Route `/offer/[ref]`: the offer on one of the applicant's applications (CMS-ADM-04). */
export function OfferPage() {
  const { ref = '' } = useParams();
  const q = useMyOffer(ref);
  const app = useMyApplication(ref);
  if (needsRegistration(q.error)) return <RegistrationNeeded next={`/offer/${ref}`} />;
  return <QueryState q={q}>{(offer) => <OfferReply offer={offer} app={app.data} />}</QueryState>;
}
