'use client';

import { useState } from 'react';
import { Button, DataTable, StatTile, StatusChip } from '@/design-system';
import { LOCKED_NOTE } from '@/features/later-phase/LaterPhaseMode';
import { SAMPLE_LAUNCH, SAMPLE_ROYALTIES } from '@/features/later-phase/samples';
import { api } from '@/lib/api';
import { formatMinor, formatCalendarDay } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { usePhaseQuery } from '@/lib/useApi';
import {
  After,
  CheckRow,
  Columns,
  Facts,
  Note,
  PageHead,
  Panel,
  SectionHead,
  StatRow,
} from '@/layouts/Screen';
import type { RoyaltyLine } from './model';

const shortDay = formatCalendarDay;

/** An amount without its code, for a table whose row already names the currency. */
const amount = (minor: string, currency: string) =>
  formatMinor(minor, currency).replace(`${currency} `, '');

/** A rate in basis points as a whole or decimal percentage: 1000 reads "10%". */
const rate = (bp: number) => `${bp / 100}%`;

const ROYALTY_STATUS: Record<RoyaltyLine['status'], 'warning' | 'success' | 'danger' | 'neutral'> =
  { due: 'warning', paid: 'success', overdue: 'danger', not_trading: 'neutral' };

const royaltyWord = (l: RoyaltyLine) =>
  l.status === 'due'
    ? `Due ${l.date ? shortDay(l.date) : ''}`
    : l.status === 'paid'
      ? `Paid ${l.date ? shortDay(l.date) : ''}`
      : l.status === 'overdue'
        ? `Overdue ${l.overdueDays} days`
        : 'Not trading yet';

/**
 * Royalty settlements, laid out as 07-franchise-and-hq page 08 (FINF-02, FINF-05, FINF-07). A
 * later-phase page: its actions stay locked, and outside mock mode it shows static sample content
 * (Decisions 22, 23 and 48). Pausing new enrolments never touches current students (FINF-07).
 */
export function RoyaltySettlementsPage() {
  const q = usePhaseQuery(
    'royalties',
    (v) => api.royaltyOverview(v),
    () => SAMPLE_ROYALTIES,
  );
  const [chosen, setChosen] = useState<string | null>(null);
  return (
    <QueryState q={q}>
      {(r) => {
        const line =
          r.lines.find((l) => l.id === chosen) ??
          r.lines.find((l) => l.status === 'overdue') ??
          r.lines[0];
        const month = r.period.split(' ')[0] ?? r.period;
        return (
          <>
            <PageHead
              title="Royalty settlements"
              meta={`${r.period} · each centre in its own currency · totals in ${r.reportingCurrency} for reporting`}
              actions={
                <>
                  <Button disabled>Export for accounting</Button>
                  <Button variant="primary" disabled>
                    Close {month}
                  </Button>
                </>
              }
            />
            <After>{LOCKED_NOTE}</After>
            <StatRow label="Royalty figures">
              <StatTile
                label="Royalties due"
                value={formatMinor(r.dueMinor, r.reportingCurrency)}
                note={`${r.centres} centres`}
              />
              <StatTile
                label="Received"
                value={formatMinor(r.receivedMinor, r.reportingCurrency)}
                note={`${rate(r.receivedShareBp)} · ${r.receivedCentres} centres`}
                trend="good"
              />
              <StatTile
                label="Overdue"
                value={formatMinor(r.overdueMinor, r.reportingCurrency)}
                note={`${r.overdueCentres} centres`}
                trend="bad"
              />
              <StatTile
                label="Disputed"
                value={String(r.disputed)}
                note={r.disputedNote}
                trend="warn"
              />
            </StatRow>
            <Columns
              main={
                <DataTable<RoyaltyLine & Record<string, unknown>>
                  caption="Royalty settlements by centre"
                  rows={r.lines as (RoyaltyLine & Record<string, unknown>)[]}
                  columns={[
                    {
                      key: 'centre',
                      label: 'Centre',
                      render: (l) => (
                        <>
                          <button
                            type="button"
                            className="ivu-text-btn"
                            aria-pressed={l.id === line?.id}
                            onClick={() => setChosen(l.id)}
                          >
                            <strong>{l.centre}</strong>
                          </button>
                          <br />
                          <span className="muted">
                            {l.currency} · {rate(l.rateBp)}
                          </span>
                        </>
                      ),
                    },
                    {
                      key: 'tuitionMinor',
                      label: 'Tuition',
                      align: 'right',
                      render: (l) => amount(l.tuitionMinor, l.currency),
                    },
                    {
                      key: 'refundsMinor',
                      label: 'Refunds',
                      align: 'right',
                      render: (l) => amount(l.refundsMinor, l.currency),
                    },
                    {
                      key: 'royaltyMinor',
                      label: 'Royalty',
                      align: 'right',
                      render: (l) => <strong>{amount(l.royaltyMinor, l.currency)}</strong>,
                    },
                    {
                      key: 'status',
                      label: 'Status',
                      render: (l) => (
                        <StatusChip tone={ROYALTY_STATUS[l.status]}>{royaltyWord(l)}</StatusChip>
                      ),
                    },
                  ]}
                />
              }
              side={
                line ? (
                  <Panel
                    eyebrow={royaltyWord(line)}
                    title={line.centre}
                    label={`Royalty of ${line.centre}`}
                  >
                    <Facts
                      rows={[
                        ['Eligible tuition', formatMinor(line.eligibleMinor, line.currency)],
                        ['Royalty rate', `${rate(line.rateBp)} (${line.clause})`],
                        ['Amount due', formatMinor(line.royaltyMinor, line.currency)],
                        [
                          'Reminders sent',
                          line.reminders.length
                            ? `${line.reminders.length} (${line.reminders.map(shortDay).join(', ')})`
                            : 'None',
                        ],
                      ]}
                    />
                    <Note>
                      Pausing new enrolments is the next step in the contract. Current students are
                      never affected.
                    </Note>
                    <Button disabled>Send final reminder</Button>
                    <Button variant="danger" disabled>
                      Pause new enrolments
                    </Button>
                  </Panel>
                ) : null
              }
            />
          </>
        );
      }}
    </QueryState>
  );
}

const PROGRAMME_TONE = {
  Approved: 'success',
  'In review': 'warning',
  'Not applied': 'neutral',
} as const;
const SIGN_TONE = { Approved: 'success', Waiting: 'warning' } as const;

/**
 * A country launch, laid out as 07-franchise-and-hq page 05 (REG-01, REG-02; Decisions 16 and 20:
 * five named sign-offs). A later-phase page (more countries come in Phase 3, Decisions 19): its
 * activation stays locked, and sales, advertising and enrolment stay off until every check passes.
 */
// TODO(M1-16): also show a read-only view of the pilot's real country and programme approvals
// (task 16's API) beside this sample, outside the later-phase gate (owner decision 2026-12-22).
export function CountryLaunchPage() {
  const q = usePhaseQuery(
    'country-launch',
    (v) => api.countryLaunch(v),
    () => SAMPLE_LAUNCH,
  );
  return (
    <QueryState q={q}>
      {(c) => {
        const all = c.groups.flatMap((g) => g.checks);
        const done = all.filter((x) => x.state === 'done').length;
        return (
          <>
            <PageHead
              title={`Launch in ${c.country}`}
              meta={`First partner: ${c.partner} · target opening ${c.targetOpening}`}
              aside={
                <span style={{ color: 'var(--warning)' }}>
                  {done} of {all.length} checks done
                </span>
              }
            />
            <Note>
              Sales, advertising and enrolment stay switched off in this country until every check
              below is approved and signed off.
            </Note>
            <Columns
              main={
                <>
                  {c.groups.map((g) => (
                    <section key={g.title} className="app-group" aria-label={g.title}>
                      <SectionHead
                        title={g.title}
                        right={`${g.checks.filter((x) => x.state === 'done').length} of ${g.checks.length} done`}
                      />
                      <ul className="screen-checks">
                        {g.checks.map((x) => (
                          <CheckRow key={x.id} state={x.state} title={x.title} sub={x.detail} />
                        ))}
                      </ul>
                    </section>
                  ))}
                </>
              }
              side={
                <>
                  <section className="app-group" aria-label="Programmes allowed here">
                    <SectionHead title="Programmes allowed here" />
                    <DataTable
                      caption="Programmes allowed here"
                      rows={c.programmes.map((p) => ({ ...p }))}
                      columns={[
                        { key: 'title', label: 'Programme' },
                        {
                          key: 'status',
                          label: 'Status',
                          render: (p) => (
                            <StatusChip
                              tone={PROGRAMME_TONE[p.status as keyof typeof PROGRAMME_TONE]}
                            >
                              {String(p.status)}
                            </StatusChip>
                          ),
                        },
                      ]}
                    />
                  </section>
                  <section className="app-group" aria-label="Final sign-off">
                    <SectionHead title="Final sign-off" />
                    <Facts
                      rows={c.signOffs.map((s) => [
                        s.role,
                        <StatusChip key={s.role} tone={SIGN_TONE[s.status]}>
                          {s.status}
                        </StatusChip>,
                      ])}
                    />
                    <Button variant="primary" disabled>
                      Activate {c.country}
                    </Button>
                    <After>
                      Available when all checks and sign-offs are complete. {LOCKED_NOTE}
                    </After>
                  </section>
                </>
              }
            />
          </>
        );
      }}
    </QueryState>
  );
}
