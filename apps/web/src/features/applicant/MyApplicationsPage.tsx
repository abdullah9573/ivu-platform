'use client';

import { Banner, Button, EmptyState, NextStepCard, Skeleton, StatusChip } from '@/design-system';
import { formatDateTime } from '@/lib/format';
import type { Application } from './contracts';
import { ApplicationTimeline } from './ApplicationTimeline';
import { APPEAL_OUTCOME, STATUS } from './messages';
import { RegistrationNeeded } from './RegistrationNeeded';
import { needsRegistration, useMyApplications } from './useApplicant';

/** The one job that matters most now (Design principle 1): an offer, a draft, then an appeal. */
function upNext(apps: Application[]) {
  const offer = apps.find((a) => a.allowedActions.includes('reply_to_offer'));
  if (offer)
    return {
      title: `Reply to your offer for ${offer.programmeTitle}`,
      meta: `Application ${offer.applicationNumber ?? ''}`.trim(),
      actionLabel: 'Reply to my offer',
      href: `/offer/${encodeURIComponent(offer.id)}`,
    };
  const draft = apps.find((a) => a.allowedActions.includes('submit'));
  if (draft)
    return {
      title: `Finish your application for ${draft.programmeTitle}`,
      meta: 'Your answers are saved. You can continue where you stopped.',
      actionLabel: 'Continue my application',
      href: `/apply/${encodeURIComponent(draft.catalogEntryId)}`,
    };
  return undefined;
}

/** One application: its status, history and the commands the server allows now. */
function ApplicationRow({ app }: { app: Application }) {
  const status = STATUS[app.status];
  return (
    <section className="applicant-section applicant-app" aria-labelledby={`app-${app.id}`}>
      <div>
        <p className="applicant-eyebrow">
          {app.applicationNumber ? `Application ${app.applicationNumber}` : 'Not sent yet'}
          {app.intakeLabel ? ` · ${app.intakeLabel} intake` : ''}
        </p>
        <h2 id={`app-${app.id}`}>{app.programmeTitle}</h2>
      </div>
      {app.history.length ? (
        <ApplicationTimeline app={app} />
      ) : (
        <p>
          <StatusChip tone={status.tone}>{status.label}</StatusChip>
        </p>
      )}
      {app.status === 'waitlisted' ? (
        <p>
          The admissions team has placed you on the waiting list. We will email you if a place
          opens.
        </p>
      ) : null}
      {app.decision ? (
        <p>
          <strong>Reason for the decision: </strong>
          {app.decision.reason}
        </p>
      ) : null}
      {app.appeal ? (
        <p>
          {app.appeal.status === 'upheld' || app.appeal.status === 'rejected'
            ? `${APPEAL_OUTCOME[app.appeal.status]} Reason: ${app.appeal.outcomeReason ?? ''}`
            : `Your appeal was received on ${formatDateTime(app.appeal.submittedAt)}. A person from the admissions team reviews it, and we will tell you the outcome and its reasons.`}
        </p>
      ) : null}
      <div className="row">
        {app.allowedActions.includes('edit') ? (
          <Button href={`/apply/${encodeURIComponent(app.catalogEntryId)}`}>
            Continue my application
          </Button>
        ) : null}
        {app.allowedActions.includes('reply_to_offer') ? (
          <Button href={`/offer/${encodeURIComponent(app.id)}`}>Reply to my offer</Button>
        ) : null}
        {app.allowedActions.includes('appeal') ? (
          <Button href={`/appeal/${encodeURIComponent(app.id)}`}>Appeal this decision</Button>
        ) : null}
      </div>
    </section>
  );
}

/**
 * The signed-in applicant's applications (CMS-ADM-02, CMS-ADM-04): status, history, the offer and
 * the appeal. Read only for the applicant and the handling tenant (task 24); a reference alone
 * reads nothing, so there is no reference box.
 */
export function MyApplicationsPage() {
  const q = useMyApplications();
  if (needsRegistration(q.error))
    return (
      <section className="applicant-task">
        <h1 className="applicant-title">Your applications</h1>
        <RegistrationNeeded next="/application-status" />
      </section>
    );
  return (
    <div className="applicant-columns">
      <section className="applicant-task">
        <h1 className="applicant-title">Your applications</h1>
        {q.isLoading ? <Skeleton /> : null}
        {q.error ? (
          <Banner tone="danger" title="We could not load your applications.">
            Refresh the page. If it keeps happening, contact support.
          </Banner>
        ) : null}
        {q.data && q.data.length === 0 ? (
          <EmptyState
            title="You have no applications yet"
            text="Choose a programme to start. Your answers are saved as you go."
            actionLabel="Browse programmes"
            href="/programmes"
          />
        ) : null}
        {q.data && q.data.length > 0 ? (
          <>
            {(() => {
              const next = upNext(q.data);
              return next ? <NextStepCard {...next} /> : null;
            })()}
            <p className="applicant-intro">
              A person reads every application. We email you when anything changes.
            </p>
            {q.data.map((app) => (
              <ApplicationRow key={app.id} app={app} />
            ))}
          </>
        ) : null}
      </section>
      <aside className="applicant-side" aria-label="Help with your applications">
        <section>
          <h2>Not the result you hoped for?</h2>
          <p>
            Every decision comes with its reasons. If you think we made a mistake, you can appeal it
            here.
          </p>
          <a href="/help">How appeals work</a>
        </section>
        <section>
          <h2>Need help?</h2>
          <p>Contact the admissions team with any question about your application.</p>
          <a href="/help">Contact admissions</a>
        </section>
      </aside>
    </div>
  );
}
