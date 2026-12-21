'use client';

import { useLocation } from '@/lib/router';
import { Banner, EmptyState, NextStepCard, StatTile } from '@/design-system';
import { PAGES } from './resources';
import { ResourcePage } from './ResourcePage';
import { TerritoriesPage } from './TerritoriesPage';
import { useAuth } from '@/features/auth/AuthContext';
import { NotFoundPage } from '@/features/not-found/NotFoundPage';
import { actionsLocked, showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { QueryState } from '@/lib/QueryState';
import { useHqSummary, useModerationQueue, useStaffSummary } from '@/lib/useApi';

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

/** Finds the screen for the current path. Any other address is "not found". */
export function SectionPage() {
  const { pathname } = useLocation();
  const spec = PAGES[pathname];
  if (spec) return <ResourcePage spec={spec} locked={actionsLocked(pathname)} />;
  if (pathname === '/hq/territories') return <TerritoriesPage />;
  // Every built screen is matched above; any other address is plainly not found.
  return <NotFoundPage />;
}
