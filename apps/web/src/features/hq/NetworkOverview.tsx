'use client';

import { Banner, Button, DataTable, StatTile, StatusChip } from '@/design-system';
import { showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { LOCKED_NOTE } from '@/features/later-phase/LaterPhaseMode';
import { formatCount, formatMinor } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useHqSummary } from '@/lib/useApi';
import type { HqCentre } from '@/mocks/summaries';
import { Columns, PageHead, SectionHead, StatRow } from '@/layouts/Screen';
import { NetworkPilotView } from './NetworkPilotView';
import { useMayOpen } from './shared';

const CENTRE_TONE: Record<HqCentre['status'], 'success' | 'warning' | 'neutral' | 'danger'> = {
  Active: 'success',
  'New sales paused': 'warning',
  Onboarding: 'neutral',
  Suspended: 'danger',
};

/** A share in basis points as a percentage with one decimal: 9380 reads "93.8%". */
const percentBp = (bp: number) =>
  `${bp < 0 ? '-' : ''}${Math.trunc(Math.abs(bp) / 100)}.${String(Math.abs(bp) % 100)
    .padStart(2, '0')
    .slice(0, 1)}%`;

/**
 * The HQ network overview, laid out as 07-franchise-and-hq page 02: the title and its context
 * line, the AI alert, four figures, the franchise centres and the AI agents. Royalties and the AI
 * agents are later-phase: they show only in mock mode, never next to real records (Decisions 23).
 * Pausing an agent has no endpoint yet, so its button stays locked. Outside mock mode the home is
 * NetworkPilotView.
 */
export function NetworkOverview({ laterPhase = showLaterPhaseData() }: { laterPhase?: boolean }) {
  // The network summary route does not exist yet (HQ-01, M2-57): outside mock mode the home shows
  // the pilot's real figures instead, and never calls it.
  if (!laterPhase) return <NetworkPilotView />;
  return <NetworkSample />;
}

/** The designed network overview with its invented figures, in mock mode only (Decisions 23). */
function NetworkSample() {
  const q = useHqSummary();
  const mayOpen = useMayOpen();
  const related = [
    { href: '/hq/territories', label: 'Territories' },
    { href: '/hq/quality', label: 'Quality and audits' },
  ].filter((l) => mayOpen(l.href));
  return (
    <>
      <PageHead
        title="Network overview"
        meta="All regions · updated every 5 minutes · your access is recorded"
      />
      <QueryState q={q}>
        {(s) => {
          const centres = s.centres ?? [];
          return (
            <>
              {s.agentAlert ? (
                <Banner tone="danger" title={s.agentAlert.title}>
                  {s.agentAlert.detail}
                </Banner>
              ) : null}
              <StatRow label="Network figures">
                <StatTile
                  label="Active centres"
                  value={String(s.activeFranchises)}
                  note={`${s.countries ?? s.countriesApproved} countries · ${s.onboarding} onboarding`}
                />
                {s.learners !== undefined ? (
                  <StatTile
                    label="Learners"
                    value={formatCount(s.learners)}
                    note={
                      s.learnersChangeBp !== undefined
                        ? `${s.learnersChangeBp >= 0 ? '+' : ''}${percentBp(s.learnersChangeBp)} this month`
                        : undefined
                    }
                    trend="good"
                  />
                ) : null}
                {s.aiMatchBp !== undefined ? (
                  <StatTile
                    label="AI marks matching humans"
                    value={percentBp(s.aiMatchBp)}
                    note={
                      s.aiTargetBp !== undefined
                        ? `Target ${percentBp(s.aiTargetBp)} · ${s.aiMatchBp >= s.aiTargetBp ? 'on track' : 'below target'}`
                        : undefined
                    }
                    trend={
                      s.aiTargetBp !== undefined && s.aiMatchBp < s.aiTargetBp ? 'bad' : 'good'
                    }
                  />
                ) : null}
                {s.royaltiesCollected ? (
                  <StatTile
                    label="Royalties collected"
                    value={formatMinor(
                      s.royaltiesCollected.amountMinor,
                      s.royaltiesCollected.currency,
                    )}
                    note={s.centresLate ? `${s.centresLate} centres late` : undefined}
                    trend="warn"
                  />
                ) : null}
              </StatRow>
              <Columns
                main={
                  <section className="app-group" aria-label="Franchise centres">
                    <SectionHead
                      title="Franchise centres"
                      right={
                        mayOpen('/hq/contracts') ? (
                          <a href="/hq/contracts">All {centres.length} centres</a>
                        ) : null
                      }
                    />
                    <DataTable<HqCentre & Record<string, unknown>>
                      caption="Franchise centres"
                      rows={centres as (HqCentre & Record<string, unknown>)[]}
                      columns={[
                        {
                          key: 'name',
                          label: 'Centre',
                          render: (c) => (
                            <>
                              <strong>{c.name}</strong>
                              <br />
                              <span className="muted">
                                {c.country} · {c.mode}
                              </span>
                            </>
                          ),
                        },
                        {
                          key: 'learners',
                          label: 'Learners',
                          align: 'right',
                          render: (c) => formatCount(c.learners),
                        },
                        { key: 'compliance', label: 'Compliance' },
                        {
                          key: 'status',
                          label: 'Status',
                          render: (c) => (
                            <StatusChip tone={CENTRE_TONE[c.status]}>{c.status}</StatusChip>
                          ),
                        },
                      ]}
                    />
                    {related.length ? (
                      <nav aria-label="Related pages" className="row related-links">
                        {related.map((l) => (
                          <a key={l.href} href={l.href}>
                            {l.label}
                          </a>
                        ))}
                      </nav>
                    ) : null}
                  </section>
                }
                side={
                  s.agents?.length ? (
                    <section className="app-group" aria-label="AI agents">
                      <SectionHead title="AI agents" />
                      <ul className="screen-attention">
                        {s.agents.map((a) => (
                          <li key={a.id} style={{ gridTemplateColumns: 'minmax(0, 1fr) auto' }}>
                            <span>
                              <StatusChip tone={a.health === 'healthy' ? 'success' : 'danger'}>
                                {a.name}
                              </StatusChip>
                              <span className="muted">
                                {a.version}
                                {a.matchBp !== null
                                  ? ` · ${percentBp(a.matchBp)} match`
                                  : ''} · {a.note}
                              </span>
                            </span>
                            <Button disabled>Pause</Button>
                          </li>
                        ))}
                      </ul>
                      <p className="screen-after">
                        Pausing an agent switches its students to a text-only fallback and a human
                        queue. Nothing is lost. {LOCKED_NOTE}
                      </p>
                    </section>
                  ) : null
                }
              />
            </>
          );
        }}
      </QueryState>
    </>
  );
}
