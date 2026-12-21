'use client';

import { NextStepCard, ProgressBar, StatTile, StatusChip } from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { canOpen } from '@/features/auth/portals';
import { showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { formatDate, formatMinor, formatMonthYear } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useFranchiseDashboard, useFranchiseLaterPhase } from '@/lib/useApi';
import type { FranchiseDashboard, FranchiseSampleData } from './model';
import { ComingLater, LockedButton, PageHead, SampleNote } from './ui';

const monthYear = (iso: string) => formatMonthYear(iso);
const shortMonthYear = (iso: string) => formatMonthYear(iso, 'short');

function UpNext({ d, granted }: { d: FranchiseDashboard; granted: string[] }) {
  if (d.funnel.newLeads > 0 && canOpen('/franchise/leads', 'franchise', granted))
    return (
      <NextStepCard
        title={`${d.funnel.newLeads} new ${d.funnel.newLeads === 1 ? 'lead needs' : 'leads need'} a counsellor`}
        meta="Contact each person and record the result"
        actionLabel="Open leads"
        href="/franchise/leads"
      />
    );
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
function Funnel({ d, granted }: { d: FranchiseDashboard; granted: string[] }) {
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

/**
 * The month's statement. Tuition invoiced and collected are pilot figures (task 34); refunds, the royalty and
 * the centre's share are later-phase (Phase 2), so they show only as sample data in mock mode and
 * only with `finance.settlement.read`.
 */
function Statement({
  d,
  sample,
  granted,
}: {
  d: FranchiseDashboard;
  sample: FranchiseSampleData['dashboard'] | undefined;
  granted: string[];
}) {
  const money = (minor: string) => formatMinor(minor, d.currency).replace(`${d.currency} `, '');
  return (
    <section className="app-group">
      <div className="page-head">
        <h2>{monthYear(d.period).split(' ')[0]} statement</h2>
        <span className="muted">Download PDF comes later</span>
      </div>
      <dl className="facts">
        <div>
          <dt>Tuition invoiced</dt>
          <dd>{money(d.invoicedMinor)}</dd>
        </div>
        <div>
          <dt>Tuition collected</dt>
          <dd>{money(d.collectedMinor)}</dd>
        </div>
      </dl>
      {sample && granted.includes('finance.settlement.read') ? (
        <>
          <SampleNote />
          <dl className="facts">
            <div>
              <dt>Refunds</dt>
              <dd>{money(sample.refundsMinor)}</dd>
            </div>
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
      ) : (
        <ComingLater what="Refunds, the IVU royalty and your share" />
      )}
      {canOpen('/franchise/settlements', 'franchise', granted) ? (
        <a href="/franchise/settlements">All statements</a>
      ) : null}
    </section>
  );
}

/**
 * The centre dashboard (SRS OPS-01, task 34), laid out as screen design 07 page 01: the month,
 * the contract and the territory, Up next, four figures, the student funnel, the statement and the
 * week at the centre, for the franchise of the session only. Support tickets, satisfaction,
 * royalties and centre events are later-phase: they say so, or in mock mode show sample data under
 * the sample-data banner (Decisions 23).
 */
export function FranchiseDashboardPage({
  laterPhase = showLaterPhaseData(),
}: {
  laterPhase?: boolean;
}) {
  const { tenantFor } = useAuth();
  const tenant = tenantFor('franchise');
  const granted = tenant?.permissions ?? [];
  const q = useFranchiseDashboard();
  // Each later-phase part shows only with the code of its own page (Decisions 22).
  const statementCode = granted.includes('finance.settlement.read');
  const weekCode = granted.includes('franchise.room.manage');
  const showLater = laterPhase && (statementCode || weekCode);
  const later = useFranchiseLaterPhase(showLater);
  const sample = showLater ? later.data?.dashboard : undefined;
  return (
    <QueryState q={q}>
      {(d) => (
        <>
          <PageHead
            title={tenant?.tenantName ?? ''}
            sub={`${monthYear(d.period)} · amounts in ${d.currency} · you see only this centre's data`}
            side={
              <span>
                <StatusChip tone={d.contractStatus === 'Active' ? 'success' : 'warning'}>
                  {`${d.contractStatus} · contract to ${shortMonthYear(d.contractEndsAt)}`}
                </StatusChip>{' '}
                <span className="muted">{d.territory}</span>
              </span>
            }
          />
          <UpNext d={d} granted={granted} />
          <div className="stat-row-4">
            <StatTile
              label="Active learners"
              value={String(d.activeLearners)}
              note={`${d.activeLearnersChange >= 0 ? '+' : ''}${d.activeLearnersChange} since last month`}
              trend={d.activeLearnersChange >= 0 ? 'good' : 'warn'}
            />
            <StatTile
              label="New enrolments"
              value={String(d.newEnrolments)}
              note={d.enrolmentTarget === null ? undefined : `Target ${d.enrolmentTarget}`}
            />
            <StatTile label="Open support tickets" value="—" note="Coming later" />
            <StatTile label="Student satisfaction" value="—" note="Coming later" />
          </div>
          <div className="cols-2">
            <Funnel d={d} granted={granted} />
            <Statement d={d} sample={sample} granted={granted} />
          </div>
          <section className="app-group">
            <h2>At the centre this week</h2>
            {sample && weekCode ? (
              <>
                <SampleNote />
                <ul className="week">
                  {sample.week.map((e) => (
                    <li key={e.title}>
                      <span className="week-date">
                        <span>{e.day}</span>
                        <span>{e.date}</span>
                      </span>
                      <span>
                        <strong>{e.title}</strong>
                        <br />
                        <span className="muted">{e.note}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <ComingLater what="Centre events and bookings" />
            )}
          </section>
        </>
      )}
    </QueryState>
  );
}
