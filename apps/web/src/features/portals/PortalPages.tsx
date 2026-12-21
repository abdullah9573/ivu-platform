'use client';

import { useLocation } from '@/lib/router';
import { Banner, EmptyState, NextStepCard, StatTile } from '@/design-system';
import { PAGES } from './resources';
import { ResourcePage } from './ResourcePage';
import { TerritoriesPage } from './TerritoriesPage';
import { useAuth } from '@/features/auth/AuthContext';
import { homeFor } from '@/features/auth/portals';
import { showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { QueryState } from '@/lib/QueryState';
import { formatDate, formatMinor } from '@/lib/format';
import {
  useFranchiseSummary,
  useHqSummary,
  useModerationQueue,
  useStaffSummary,
} from '@/lib/useApi';

/** The franchise the dashboard is showing. */
const useViewerTenantName = () => useAuth().tenantFor('franchise')?.tenantName ?? '';

/** Staff home: what is waiting for people. */
export function StaffHome({ laterPhase = showLaterPhaseData() }: { laterPhase?: boolean }) {
  const { user } = useAuth();
  // Moderation, appeals and the help desk are later-phase: outside mock mode nothing loads (decision 9).
  const q = useModerationQueue(laterPhase);
  const summary = useStaffSummary(laterPhase);
  if (!laterPhase) {
    return (
      <>
        <h1>Good morning, {user?.displayName}</h1>
        <EmptyState title="This feature is coming" text="There is nothing to show here yet." />
      </>
    );
  }
  return (
    <>
      <h1>Good morning, {user?.displayName}</h1>
      <QueryState q={q}>
        {(items) => {
          const open = items.filter((m) => m.status === 'waiting' || m.status === 'in-review');
          const low = open.filter((m) => m.confidence < 0.7).length;
          return (
            <>
              <NextStepCard
                title={`${open.length} AI-marked grades are waiting for moderation`}
                meta={`${low} flagged as low confidence`}
                actionLabel="Open moderation queue"
                href="/staff/moderation"
              />
              <section className="app-group">
                <h2>Today</h2>
                <div className="row">
                  <StatTile
                    label="Waiting for moderation"
                    value={String(open.length)}
                    note={`${low} low confidence`}
                    trend="warn"
                  />
                  {summary.data ? (
                    <>
                      <StatTile
                        label="Open appeals"
                        value={String(summary.data.openAppeals)}
                        note={`${summary.data.appealsDueTomorrow} due tomorrow`}
                        trend="bad"
                      />
                      <StatTile
                        label="Support tickets"
                        value={String(summary.data.openTickets)}
                        note={`Average reply ${summary.data.averageReplyHours} h`}
                        trend="good"
                      />
                    </>
                  ) : null}
                </div>
              </section>
            </>
          );
        }}
      </QueryState>
      <Banner tone="info" title="Only people release grades.">
        AI can propose a mark. A person confirms it before the student sees it.
      </Banner>
    </>
  );
}

/** Franchise dashboard: this month for one franchise. */
export function FranchiseHome({ laterPhase = showLaterPhaseData() }: { laterPhase?: boolean }) {
  // A pilot dashboard shows only figures pilot services produce: royalties are later-phase.
  const tenant = useViewerTenantName();
  const q = useFranchiseSummary();
  return (
    <>
      <h1>{tenant}</h1>
      <QueryState q={q}>
        {(s) => (
          <>
            <NextStepCard
              title={`${s.newLeads} new leads need a counsellor`}
              meta="Contact each person and record the result"
              actionLabel="Open leads"
              href="/franchise/leads"
            />
            <section className="app-group">
              <h2>This month</h2>
              <div className="row">
                <StatTile
                  label="Active learners"
                  value={String(s.activeLearners)}
                  note={`Up ${s.learnersChange}`}
                  trend="good"
                />
                {laterPhase ? (
                  <StatTile
                    label="Royalty due"
                    value={formatMinor(s.royaltyDueMinor, s.currency)}
                    note={`Due ${formatDate(s.royaltyDueAt)}`}
                    trend="warn"
                  />
                ) : null}
                <StatTile
                  label="Contract"
                  value={s.contractStatus}
                  note={`Renews ${formatDate(s.contractRenewsAt)}`}
                />
              </div>
            </section>
          </>
        )}
      </QueryState>
      <Banner tone="info" title="You see only your own centre.">
        Data from other franchises is never shown here. Grades and qualifications are managed by
        headquarters.
      </Banner>
    </>
  );
}

/** Headquarters overview of the network. */
export function HqHome({ laterPhase = showLaterPhaseData() }: { laterPhase?: boolean }) {
  // A pilot dashboard shows only figures pilot services produce: quality audits are later-phase.
  const { user } = useAuth();
  const q = useHqSummary();
  return (
    <>
      <h1>Good morning, {user?.displayName}</h1>
      <QueryState q={q}>
        {(s) => (
          <>
            <NextStepCard
              title={`${s.applicationsReady} franchise applications are ready for a decision`}
              meta="Due diligence checks are complete"
              actionLabel="Review applications"
              href="/hq/applications"
            />
            <section className="app-group">
              <h2>Network</h2>
              <div className="row">
                <StatTile
                  label="Active franchises"
                  value={String(s.activeFranchises)}
                  note={`${s.onboarding} in onboarding`}
                />
                <StatTile
                  label="Countries approved"
                  value={String(s.countriesApproved)}
                  note={`${s.countriesInReview} under legal review`}
                  trend="warn"
                />
                {laterPhase ? (
                  <StatTile
                    label="Open audit findings"
                    value={String(s.openFindings)}
                    note={`${s.overdueFindings} overdue`}
                    trend="bad"
                  />
                ) : null}
              </div>
            </section>
          </>
        )}
      </QueryState>
    </>
  );
}

/** Finds the screen for the current path. Anything not built yet says so plainly. */
export function SectionPage() {
  const { pathname } = useLocation();
  const { user } = useAuth();
  const spec = PAGES[pathname];
  if (spec) return <ResourcePage spec={spec} />;
  if (pathname === '/hq/territories') return <TerritoriesPage />;
  return (
    <>
      <h1>This page</h1>
      <EmptyState
        title="This screen is not built yet"
        text="It is planned. Until then, use the other pages in the menu."
        actionLabel="Go to my home page"
        href={user ? homeFor(user) : '/'}
      />
    </>
  );
}
