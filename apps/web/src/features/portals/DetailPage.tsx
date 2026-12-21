'use client';

import { Button } from '@/design-system';
import { formatPercentBp } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useParams } from '@/lib/router';
import { useDetail } from '@/lib/useApi';

const KINDS = {
  application: { back: '/hq/applications', backLabel: 'Go back to all applications' },
  contract: { back: '/hq/contracts', backLabel: 'Go back to all contracts' },
} as const;

/** One record with its facts and a checklist or terms. Read only: decisions happen in the list. */
export function DetailPage({ kind }: { kind: keyof typeof KINDS }) {
  const { id = '' } = useParams();
  const q = useDetail(kind, id);
  return (
    <>
      <QueryState q={q}>
        {(d) => (
          <>
            <h1>{d.heading}</h1>
            <dl className="app-group" style={{ gap: 'var(--space-2)' }}>
              {d.facts.map((f) => (
                <div key={f.label}>
                  <dt className="muted">{f.label}</dt>
                  <dd style={{ margin: 0 }}>{f.value}</dd>
                </div>
              ))}
            </dl>
            <section className="app-group">
              <h2>{d.listTitle}</h2>
              <ul className="schedule">
                {d.list.map((x) => (
                  <li key={x.label}>
                    <span>{x.label}</span>
                    <span>{x.bp === undefined ? x.value : formatPercentBp(x.bp)}</span>
                  </li>
                ))}
              </ul>
            </section>
          </>
        )}
      </QueryState>
      <div>
        <Button href={KINDS[kind].back}>{KINDS[kind].backLabel}</Button>
      </div>
    </>
  );
}
