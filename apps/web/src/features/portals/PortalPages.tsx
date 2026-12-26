'use client';

import { useLocation } from '@/lib/router';
import { Banner, EmptyState, NextStepCard, StatTile } from '@/design-system';
import { COMING_LATER, ComingLaterPage } from './ComingLaterPage';
import { PAGES } from './resources';
import { ResourcePage } from './ResourcePage';
import { TerritoriesPage } from './TerritoriesPage';
import { useAuth } from '@/features/auth/AuthContext';
import { NotFoundPage } from '@/features/not-found/NotFoundPage';
import { actionsLocked, showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { NetworkOverview } from '@/features/hq/NetworkOverview';
import { CountryLaunchPage, RoyaltySettlementsPage } from '@/features/hq/LaterPhasePages';
import { RenewalExitPage } from '@/features/hq/RenewalExitPage';
import { SecurityPrivacyPage } from '@/features/hq/SecurityPrivacyPage';
import {
  EnrolmentLettersPage,
  EquivalenceQueuePage,
} from '@/features/staff/EquivalenceLettersPage';
import { FindStudentPage } from '@/features/staff/FindStudentPage';
import { FinanceOfficePage } from '@/features/staff/FinanceOfficePage';
import { FranchisesPage } from '@/features/hq/FranchisesPage';
import { FranchiseApplicationsPage } from '@/features/hq/FranchiseApplicationsPage';
import { NotificationsPage } from '@/features/student/NotificationsPage';
import { QueryState } from '@/lib/QueryState';
import { useModerationQueue, useStaffSummary } from '@/lib/useApi';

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

/** Headquarters overview of the network (07-franchise-and-hq page 02). */
export function HqHome({ laterPhase = showLaterPhaseData() }: { laterPhase?: boolean }) {
  return <NetworkOverview laterPhase={laterPhase} />;
}

/** Finds the screen for the current path. Any other address is "not found". */
export function SectionPage() {
  const { pathname } = useLocation();
  // Pages laid out by the owner's screen designs (task 43) come before the generic list screens.
  if (pathname === '/hq/settlements') return <RoyaltySettlementsPage />;
  if (pathname === '/hq/authorizations') return <CountryLaunchPage />;
  if (pathname === '/hq/security') return <SecurityPrivacyPage />;
  if (pathname === '/hq/contracts/renewals') return <RenewalExitPage />;
  if (pathname === '/staff/finance') return <FinanceOfficePage />;
  if (pathname === '/staff/applications') return <EquivalenceQueuePage />;
  if (pathname === '/staff/letters') return <EnrolmentLettersPage />;
  if (pathname === '/staff/records') return <FindStudentPage />;
  if (
    pathname === '/staff/notifications' ||
    pathname === '/franchise/notifications' ||
    pathname === '/hq/notifications'
  )
    return <NotificationsPage />;
  if (pathname === '/hq/applications') return <FranchiseApplicationsPage />;
  if (pathname === '/hq/contracts') return <FranchisesPage />;
  const spec = PAGES[pathname];
  if (spec) return <ResourcePage spec={spec} locked={actionsLocked(pathname)} />;
  if (pathname === '/hq/territories') return <TerritoriesPage />;
  if (COMING_LATER[pathname]) return <ComingLaterPage path={pathname} />;
  // Every built screen is matched above; any other address is plainly not found.
  return <NotFoundPage />;
}
