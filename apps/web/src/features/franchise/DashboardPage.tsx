'use client';

import type { FranchiseDashboard } from '@ivu/contracts';
import { StatTile, StatusChip } from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { QueryState } from '@/lib/QueryState';
import { useFranchiseDashboard, useFranchiseLaterPhase } from '@/lib/useApi';
import { Funnel, monthLabel, Statement, ThisWeek, UpNext } from './dashboard-parts';
import { ComingLater, PageHead, SampleNote } from './ui';

/** How a contract status reads (plain words for the agreement's status code). */
const CONTRACT: Record<NonNullable<FranchiseDashboard['contract']>['status'], string> = {
  draft: 'Draft',
  signed: 'Signed',
  active: 'Active',
  expired: 'Expired',
  terminated: 'Terminated',
};

/** The contract chip: its status and, when known, the month it ends. */
function ContractChip({ d }: { d: FranchiseDashboard }) {
  if (!d.contract) return <StatusChip tone="warning">No signed contract</StatusChip>;
  const status = CONTRACT[d.contract.status];
  const ends = d.contract.expiresOn
    ? ` · contract to ${monthLabel(d.contract.expiresOn.slice(0, 7), 'short')}`
    : '';
  const good = d.contract.status === 'active' || d.contract.status === 'signed';
  return <StatusChip tone={good ? 'success' : 'warning'}>{`${status}${ends}`}</StatusChip>;
}

/** The territory rights in force, by name, with exclusivity. */
const territoriesOf = (d: FranchiseDashboard): string =>
  d.territories
    .map((t) => `${t.name}, ${t.exclusivity === 'exclusive' ? 'exclusive' : 'not exclusive'}`)
    .join('; ');

/**
 * The centre dashboard (SRS OPS-01, task 34), laid out as screen design 07 page 01: the month, the
 * contract and the territory, Up next, the figures, the student funnel, the statement and the week
 * at the centre, for the franchise of the session only, from `GET /v1/franchises/{id}/dashboard`.
 * Satisfaction, royalties and centre bookings are later-phase: they say so, or in mock mode show
 * sample data under the sample-data banner (Decisions 23).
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
      {(d) => {
        const currencies = d.statement.totals.map((t) => t.currency).join(', ');
        return (
          <>
            <PageHead
              title={d.name}
              sub={`${monthLabel(d.month)}${currencies ? ` · amounts in ${currencies}` : ''} · you see only this centre's data`}
              side={
                <span>
                  <ContractChip d={d} /> <span className="muted">{territoriesOf(d)}</span>
                </span>
              }
            />
            <UpNext d={d} granted={granted} />
            <div className="stat-row-4">
              <StatTile
                label="Active learners"
                value={String(d.figures.activeLearners)}
                note={`${d.figures.activeLearnersChange >= 0 ? '+' : ''}${d.figures.activeLearnersChange} since last month`}
                trend={d.figures.activeLearnersChange >= 0 ? 'good' : 'warn'}
              />
              <StatTile label="New enrolments" value={String(d.figures.newEnrolments)} />
              <StatTile
                label="Open support tickets"
                value={String(d.figures.openTickets)}
                note={`${d.figures.ticketsPastTimeLimit} past the time limit`}
                trend={d.figures.ticketsPastTimeLimit > 0 ? 'warn' : 'good'}
              />
              <StatTile label="Student satisfaction" value="—" note="Coming later" />
            </div>
            <div className="cols-2">
              <Funnel d={d} granted={granted} />
              <Statement d={d} sample={sample} granted={granted} />
            </div>
            <section className="app-group">
              <h2>At the centre this week</h2>
              <ThisWeek d={d} />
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
                <ComingLater what="Centre bookings and rooms" />
              )}
            </section>
          </>
        );
      }}
    </QueryState>
  );
}
