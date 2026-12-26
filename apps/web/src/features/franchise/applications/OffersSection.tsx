'use client';

import type {
  ConditionWaiverRequestReason,
  OfferWithdrawalReason,
  RejectionReason,
  StaffApplication,
  StaffOffersView,
  WaitlistReason,
} from '@ivu/contracts';
import { useState } from 'react';
import { Button } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { Loaded, Status } from '../ui';
import { ConditionDialog, OfferDialog, ReasonDialog, useCommand } from './dialogs';
import { useAfterCommand, useOffers } from './queries';
import {
  BLOCKER,
  CONDITION,
  REJECTION_REASON,
  WAITLIST_REASON,
  WAIVER_REASON,
  WAIVER_STATUS,
  WITHDRAWAL_REASON,
} from './words';

type Offer = StaffOffersView['offers'][number];
type Condition = Offer['conditions'][number];
type Open =
  | { kind: 'waitlist' | 'reject' | 'offer' | 'withdraw' }
  | { kind: 'condition' | 'waiver'; offer: Offer; condition: Condition }
  | null;

const CONDITION_STATUS: Record<Condition['status'], string> = {
  pending: 'Waiting',
  met: 'Met',
  failed: 'Not met',
  waived: 'Waived',
};
const OFFER_STATUS: Record<Offer['status'], string> = {
  issued: 'Waiting for the applicant',
  accepted: 'Accepted',
  declined: 'Declined',
  expired: 'Expired',
  withdrawn: 'Withdrawn',
};

/** One offer with its conditions and the condition commands the server allows. */
function OfferBlock(p: { view: StaffOffersView; offer: Offer; open: (o: Open) => void }) {
  const can = (a: StaffOffersView['allowedActions'][number]) => p.view.allowedActions.includes(a);
  const waiverOf = (c: Condition) => p.view.conditionWaivers.find((w) => w.conditionId === c.id);
  // Condition commands are taken only on a live offer (offer-rules.ts).
  const live = p.offer.status === 'issued' || p.offer.status === 'accepted';
  // The condition's own status wins once decided; while pending, the waiver's status shows.
  const word = (c: Condition) => {
    const waiver = waiverOf(c);
    return c.status === 'pending' && waiver
      ? WAIVER_STATUS[waiver.status]
      : CONDITION_STATUS[c.status];
  };
  return (
    <div>
      <p>
        {p.offer.kind === 'conditional' ? 'Conditional offer' : 'Unconditional offer'}:{' '}
        <Status>{OFFER_STATUS[p.offer.status]}</Status> Reply by {formatDate(p.offer.expiresAt)}.
      </p>
      {p.offer.conditions.length ? (
        <ul className="schedule" aria-label="Conditions">
          {p.offer.conditions.map((c) => (
            <li key={c.id}>
              <span>{CONDITION[c.code]}</span>
              <span>{word(c)}</span>
              {/* A deposit is met only by its payment or an HQ waiver (M2-5): no result here. */}
              {live && c.status === 'pending' && c.code !== 'deposit' && can('decide_condition') ? (
                <Button onClick={() => p.open({ kind: 'condition', offer: p.offer, condition: c })}>
                  Record result
                </Button>
              ) : null}
              {live && c.status === 'pending' && !waiverOf(c) && can('request_condition_waiver') ? (
                <Button onClick={() => p.open({ kind: 'waiver', offer: p.offer, condition: c })}>
                  Ask to waive
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** The decision buttons the server allows now. */
function Decisions({ view, open }: { view: StaffOffersView; open: (o: Open) => void }) {
  const viewer = useViewer();
  const after = useAfterCommand(view.applicationId);
  const review = useCommand(() => undefined);
  const can = (a: StaffOffersView['allowedActions'][number]) => view.allowedActions.includes(a);
  const start = (key: string) =>
    api
      .decideApplication(
        viewer,
        view.applicationId,
        { toStatus: 'under_review', reasonCode: null },
        key,
      )
      .then(after);
  return (
    <div className="row">
      {can('start_review') ? (
        <Button onClick={() => void review.run(start)} disabled={review.busy}>
          Start the review
        </Button>
      ) : null}
      {can('issue_offer') ? (
        <Button onClick={() => open({ kind: 'offer' })}>Make an offer</Button>
      ) : null}
      {can('withdraw_offer') ? (
        <Button onClick={() => open({ kind: 'withdraw' })}>Withdraw offer</Button>
      ) : null}
      {can('waitlist') ? (
        <Button onClick={() => open({ kind: 'waitlist' })}>Put on the waiting list</Button>
      ) : null}
      {can('reject') ? <Button onClick={() => open({ kind: 'reject' })}>Reject</Button> : null}
      {review.failed ? <p role="alert">{review.failed}</p> : null}
    </div>
  );
}

/** As offer-rules.ts: an issued offer, or an accepted one with a failed condition. */
const withdrawable = (o: Offer) =>
  o.status === 'issued' ||
  (o.status === 'accepted' && o.conditions.some((c) => c.status === 'failed'));

/** The dialog of an offer command: withdrawal, a condition result or a waiver request. */
function OfferCommand(p: {
  view: StaffOffersView;
  application: StaffApplication;
  open: Open;
  close: () => void;
}) {
  const viewer = useViewer();
  const after = useAfterCommand(p.view.applicationId);
  const id = p.view.applicationId;
  const common = { onClose: p.close, onDone: p.close };
  const issued = p.view.offers.find(withdrawable);
  switch (p.open?.kind) {
    case 'withdraw':
      return issued ? (
        <ReasonDialog<OfferWithdrawalReason>
          {...common}
          title="Withdraw this offer"
          text="The applicant is told and the offer can no longer be accepted."
          button="Withdraw offer"
          reasons={WITHDRAWAL_REASON}
          send={async (reasonCode, key) =>
            after(await api.withdrawOffer(viewer, id, issued.id, { reasonCode }, key))
          }
        />
      ) : null;
    case 'condition': {
      const target = { offerId: p.open.offer.id, conditionId: p.open.condition.id };
      return (
        <ConditionDialog
          {...common}
          label={CONDITION[p.open.condition.code]}
          documents={p.application.documents}
          send={async (body, key) =>
            after(await api.decideOfferCondition(viewer, id, target, body, key))
          }
        />
      );
    }
    case 'waiver': {
      const target = { offerId: p.open.offer.id, conditionId: p.open.condition.id };
      return (
        <ReasonDialog<ConditionWaiverRequestReason>
          {...common}
          title={`Ask headquarters to waive: ${CONDITION[p.open.condition.code]}`}
          text="Two admissions officers at headquarters decide. Until then the condition stays."
          button="Send request"
          reasons={WAIVER_REASON}
          send={async (reasonCode, key) =>
            after(await api.requestConditionWaiver(viewer, id, target, { reasonCode }, key))
          }
        />
      );
    }
    default:
      return null;
  }
}

/** The dialog of the command chosen. */
function Command(p: {
  view: StaffOffersView;
  application: StaffApplication;
  open: Open;
  close: () => void;
}) {
  const viewer = useViewer();
  const after = useAfterCommand(p.view.applicationId);
  const id = p.view.applicationId;
  const common = { onClose: p.close, onDone: p.close };
  switch (p.open?.kind) {
    case 'offer':
      return (
        <OfferDialog
          {...common}
          send={async (body, key) => after(await api.issueOffer(viewer, id, body, key))}
        />
      );
    case 'waitlist':
      return (
        <ReasonDialog<WaitlistReason>
          {...common}
          title="Put on the waiting list"
          text="The applicant is told. You can start the review again later."
          button="Put on the waiting list"
          reasons={WAITLIST_REASON}
          send={async (reasonCode, key) =>
            after(
              await api.decideApplication(viewer, id, { toStatus: 'waitlisted', reasonCode }, key),
            )
          }
        />
      );
    case 'reject':
      return (
        <ReasonDialog<RejectionReason>
          {...common}
          title="Reject this application"
          text="The applicant is told and may appeal once, within 30 days, to headquarters."
          button="Reject"
          reasons={REJECTION_REASON}
          send={async (reasonCode, key) =>
            after(
              await api.decideApplication(viewer, id, { toStatus: 'rejected', reasonCode }, key),
            )
          }
        />
      );
    case 'withdraw':
    case 'condition':
    case 'waiver':
      return <OfferCommand {...p} />;
    default:
      return null;
  }
}

/**
 * Decisions and offers of an application (CMS-ADM-04, OPS-03; Milestone 1 task 27): start the
 * review, the waiting list, a rejection with its reason, an offer with conditions, condition
 * results and waiver requests. Only the commands the server allows are offered; exceptions,
 * appeals and waivers are decided at headquarters by two people, never here.
 */
export function OffersSection({ application }: { application: StaffApplication }) {
  const q = useOffers(application.id);
  const [open, setOpen] = useState<Open>(null);
  return (
    <section className="app-group">
      <h2>Decision and offer</h2>
      <Loaded q={q} back="/franchise/applications" backLabel="Back to applications">
        {(view) => (
          <>
            {view.offers.length === 0 ? (
              <p>No offer yet.</p>
            ) : (
              view.offers.map((o) => <OfferBlock key={o.id} view={view} offer={o} open={setOpen} />)
            )}
            {view.offerBlockers.length && view.offers.length === 0 ? (
              <p className="muted">
                Before an offer: {view.offerBlockers.map((b) => BLOCKER[b]).join(' ')}
              </p>
            ) : null}
            <Decisions view={view} open={setOpen} />
            <Command
              view={view}
              application={application}
              open={open}
              close={() => setOpen(null)}
            />
          </>
        )}
      </Loaded>
    </section>
  );
}
