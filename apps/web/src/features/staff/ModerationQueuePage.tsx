'use client';

import { useState } from 'react';
import { AIBadge, DataTable, SegmentedControl, StatTile, StatusChip } from '@/design-system';
import { formatDateTime } from '@/lib/format';
import { maxOf } from '@/lib/moderation';
import { QueryState } from '@/lib/QueryState';
import { useModerationQueue } from '@/lib/useApi';
import type { ModItem, ModStatus } from '@/mocks/fixtures';
import { STATUS } from './status';

const FILTERS = ['All', 'Low confidence', 'Appeals', 'High stakes'] as const;

const match = (f: string, m: ModItem) =>
  f === 'All' || (f === 'Appeals' ? m.flag === 'Student appeal' : m.flag === f);

/** AI-marked work waiting for people. */
export function ModerationQueuePage() {
  const q = useModerationQueue();
  const [filter, setFilter] = useState<string>('All');
  return (
    <>
      <h1>Grade moderation</h1>
      <p className="hero-text">
        AI proposes marks. A person checks them here before any student sees a grade.
      </p>
      <QueryState q={q}>
        {(items) => {
          const open = items.filter((m) => m.status === 'waiting' || m.status === 'in-review');
          const shown = items.filter((m) => match(filter, m));
          return (
            <>
              <div className="row">
                <StatTile
                  label="Waiting for you"
                  value={String(open.length)}
                  note={`${open.filter((m) => m.confidence < 0.7).length} low confidence`}
                  trend="warn"
                />
                <StatTile
                  label="Held for a second marker"
                  value={String(items.filter((m) => m.status === 'held').length)}
                />
                <StatTile
                  label="Ready for release"
                  value={String(items.filter((m) => m.status === 'ready').length)}
                  note="A second person releases these"
                />
              </div>
              <SegmentedControl label="Show" options={[...FILTERS]} onChange={setFilter} />
              <DataTable
                caption="Moderation queue"
                rows={shown as unknown as Record<string, unknown>[]}
                columns={[
                  {
                    key: 'ref',
                    label: 'Item',
                    render: (r) => (
                      <a href={`/staff/moderation/${String(r.id)}`}>{String(r.ref)}</a>
                    ),
                  },
                  {
                    key: 'assessment',
                    label: 'Assessment',
                    render: (r) => (
                      <>
                        {String(r.assessment)}
                        <br />
                        <span className="muted">{String(r.course)}</span>
                      </>
                    ),
                  },
                  {
                    key: 'ai',
                    label: 'AI mark',
                    align: 'right',
                    // This column always shows the mark the AI proposed, even after a person
                    // decided, so it carries the AI badge (Design principle 7, AI-ASSESS-07).
                    render: (r) => {
                      const c = (r as unknown as ModItem).criteria;
                      return (
                        <span
                          className="row"
                          style={{ gap: 'var(--space-2)', justifyContent: 'flex-end' }}
                        >
                          {`${c.reduce((s, x) => s + x.aiScore, 0)} / ${maxOf(c)}`}
                          <AIBadge />
                        </span>
                      );
                    },
                  },
                  {
                    key: 'confidence',
                    label: 'AI confidence',
                    render: (r) => {
                      const v = Number(r.confidence);
                      return (
                        <StatusChip tone={v < 0.7 ? 'warning' : 'neutral'}>
                          {v < 0.7 ? 'Low' : 'Normal'} · {Math.round(v * 100)}%
                        </StatusChip>
                      );
                    },
                  },
                  { key: 'flag', label: 'Why it is here' },
                  {
                    key: 'status',
                    label: 'Status',
                    render: (r) => {
                      const [tone, label] = STATUS[r.status as ModStatus];
                      return <StatusChip tone={tone}>{label}</StatusChip>;
                    },
                  },
                  {
                    key: 'markedAt',
                    label: 'AI marked',
                    render: (r) => formatDateTime(String(r.markedAt)),
                  },
                ]}
              />
            </>
          );
        }}
      </QueryState>
    </>
  );
}
