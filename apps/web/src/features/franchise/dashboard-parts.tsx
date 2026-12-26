'use client';

import type { DashboardAttention, FranchiseDashboard } from '@ivu/contracts';
import { NextStepCard, ProgressBar, StatusChip } from '@/design-system';
import { canOpen } from '@/features/auth/portals';
import { formatDate, formatMinor, formatMonthYear } from '@/lib/format';
import type { FranchiseSampleData } from './model';
import { ComingLater, LockedButton, SampleNote } from './ui';

/** A month of the dashboard (`2026-12`) as words, read as that calendar month. */
export const monthLabel = (month: string, style: 'long' | 'short' = 'long') =>
  formatMonthYear(`${month}-01T00:00:00Z`, style);

/** A civil date of the dashboard (`2027-03-31`) as words, read as that calendar day. */
export const dayLabel = (day: string) => formatDate(`${day}T00:00:00Z`, 'UTC');

/** What each "Up next" code asks for, and the page that helps (OPS-01; plain words for codes). */
const ATTENTION: Record<
  DashboardAttention['code'],
  { title: (n: number) => string; href: string; action: string }
> = {
  staff_training_missing: {
    title: (n) => `${n} staff ${n === 1 ? 'member needs' : 'members need'} training`,
    href: '/franchise/staff',
    action: 'Open staff',
  },
  staff_checks_expired: {
    title: (n) => `${n} staff ${n === 1 ? 'check has' : 'checks have'} expired`,
    href: '/franchise/staff',
    action: 'Open staff',
  },
  staff_checks_expiring: {
    title: (n) => `${n} staff ${n === 1 ? 'check expires' : 'checks expire'} soon`,
    href: '/franchise/staff',
    action: 'Open staff',
  },
  // No centre page holds onboarding or the contract: these two show without a link.
  onboarding_tasks_reopened: {
    title: (n) => `${n} onboarding ${n === 1 ? 'task was' : 'tasks were'} reopened`,
    href: '',
    action: '',
  },
  contract_renewal_due: {
    title: () => 'Your contract renewal is due',
    href: '',
    action: '',
  },
  tickets_past_time_limit: {
    title: (n) => `${n} support ${n === 1 ? 'ticket is' : 'tickets are'} past the time limit`,
    href: '/franchise/support',
    action: 'Open support',
  },
};

/** The first thing the server says needs attention that this person may open, then applications. */
export function UpNext({ d, granted }: { d: FranchiseDashboard; granted: string[] }) {
  // A code this web app does not know yet is skipped, never a crash.
  const item = d.upNext.find((a) => {
    const step = ATTENTION[a.code] as (typeof ATTENTION)[typeof a.code] | undefined;
    return step !== undefined && (step.href === '' || canOpen(step.href, 'franchise', granted));
  });
  if (item) {
    const step = ATTENTION[item.code];
    const meta = item.dueOn ? `By ${dayLabel(item.dueOn)}` : 'Needs your attention';
    if (step.href === '')
      return (
        <section className="app-group">
          <h2>Up next</h2>
          <p>
            <strong>{step.title(item.count)}</strong> · {meta}. Contact IVU headquarters about it.
          </p>
        </section>
      );
    return (
      <NextStepCard
        title={step.title(item.count)}
        meta={meta}
        actionLabel={step.action}
        href={step.href}
      />
    );
  }
  if (canOpen('/franchise/applications', 'franchise', granted))
    return (
      <NextStepCard
        title="Check documents for new applications"
        meta="Applications waiting for your centre"
        actionLabel="Open applications"
        href="/franchise/applications"
      />
    );
  return null;
}

/** The funnel of the design: enquiries, applied, offer from IVU, enrolled. */
export function Funnel({ d, granted }: { d: FranchiseDashboard; granted: string[] }) {
  const top = Math.max(1, d.funnel.enquiries);
  const rows = [
    ['Enquiries', d.funnel.enquiries],
    ['Applied', d.funnel.applied],
    ['Offer from IVU', d.funnel.offers],
    ['Enrolled', d.funnel.enrolled],
  ] as const;
  return (
    <section className="app-group">
      <div className="page-head">
        <h2>Students this month</h2>
        {canOpen('/franchise/leads', 'franchise', granted) ? (
          <a href="/franchise/leads">See leads</a>
        ) : null}
      </div>
      {rows.map(([label, n]) => (
        <ProgressBar
          key={label}
          label={label}
          value={Math.round((n / top) * 100)}
          valueText={String(n)}
        />
      ))}
      <p className="muted">
        IVU&apos;s entry rules decide eligibility; only IVU HQ grants exceptions. Your team checks
        documents and makes offers to eligible applicants.
      </p>
    </section>
  );
}

/** The royalty part of the statement: later-phase sample data, in mock mode only. */
function SampleRoyalty({ sample }: { sample: FranchiseSampleData['dashboard'] }) {
  const money = (minor: string) => formatMinor(minor, sample.currency);
  return (
    <>
      <SampleNote />
      <dl className="facts">
        <div>
          <dt>Eligible amount</dt>
          <dd>{money(sample.eligibleMinor)}</dd>
        </div>
        <div>
          <dt>{sample.royaltyLabel}</dt>
          <dd>{money(sample.royaltyMinor)}</dd>
        </div>
        <div>
          <dt>Your share, before tax</dt>
          <dd>{money(sample.shareMinor)}</dd>
        </div>
      </dl>
      <div className="page-head">
        <StatusChip tone="warning">Royalty due {formatDate(sample.royaltyDueAt)}</StatusChip>
        <LockedButton>Pay royalty</LockedButton>
      </div>
    </>
  );
}

/**
 * The month's statement from the franchise's own book (task 34): invoiced, credited, collected and
 * refunded per currency, exact minor units. The royalty and the centre's share are later-phase
 * (Phase 2): sample data in mock mode only, and only with `finance.settlement.read`.
 */
export function Statement({
  d,
  sample,
  granted,
}: {
  d: FranchiseDashboard;
  sample: FranchiseSampleData['dashboard'] | undefined;
  granted: string[];
}) {
  const totals = d.statement.totals;
  return (
    <section className="app-group">
      <div className="page-head">
        <h2>{monthLabel(d.statement.month).split(' ')[0]} statement</h2>
        <span className="muted">Download PDF comes later</span>
      </div>
      {totals.length === 0 ? <p>Nothing was invoiced this month.</p> : null}
      {totals.map((t) => (
        <dl key={t.currency} className="facts">
          <div>
            <dt>Tuition invoiced</dt>
            <dd>{formatMinor(t.invoicedMinor, t.currency)}</dd>
          </div>
          <div>
            <dt>Credited</dt>
            <dd>{formatMinor(t.creditedMinor, t.currency)}</dd>
          </div>
          <div>
            <dt>Tuition collected</dt>
            <dd>{formatMinor(t.collectedMinor, t.currency)}</dd>
          </div>
          <div>
            <dt>Refunds</dt>
            <dd>{formatMinor(t.refundedMinor, t.currency)}</dd>
          </div>
        </dl>
      ))}
      {sample && granted.includes('finance.settlement.read') ? (
        <SampleRoyalty sample={sample} />
      ) : (
        <ComingLater what="The IVU royalty and your share" />
      )}
      {canOpen('/franchise/settlements', 'franchise', granted) ? (
        <a href="/franchise/settlements">All statements</a>
      ) : null}
    </section>
  );
}

/** What each event of the week is, in plain words for its code. */
const WEEK_EVENT: Record<FranchiseDashboard['thisWeek'][number]['code'], (n: number) => string> = {
  students_start: (n) => `${n} ${n === 1 ? 'student starts' : 'students start'}`,
  offer_replies_due: (n) => `${n} offer ${n === 1 ? 'reply is' : 'replies are'} due`,
  staff_checks_expire: (n) => `${n} staff ${n === 1 ? 'check expires' : 'checks expire'}`,
};

/** "At the centre this week": the server's dated events (OPS-01). */
export function ThisWeek({ d }: { d: FranchiseDashboard }) {
  if (d.thisWeek.length === 0) return <p>Nothing is due at the centre this week.</p>;
  return (
    <ul className="week">
      {d.thisWeek.map((e) => (
        <li key={`${e.date}-${e.code}`}>
          <span className="week-date">
            <span>{dayLabel(e.date)}</span>
          </span>
          <span>
            <strong>{WEEK_EVENT[e.code]?.(e.count) ?? `${e.count} to note`}</strong>
          </span>
        </li>
      ))}
    </ul>
  );
}
