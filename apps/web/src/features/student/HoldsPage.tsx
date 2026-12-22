'use client';

import { Banner, EmptyState } from '@/design-system';
import { formatDate } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { safeHref } from '@/lib/safeHref';
import { useMyHolds } from '@/lib/useApi';
import { blockedBy, HOLD_RULE, RECORDS_STAY_OPEN } from './labels';

/** Active holds on the student's account and what each one stops (03 section 2.7, FINF-07). */
export function HoldsPage() {
  const q = useMyHolds();
  return (
    <>
      <h1>Holds on your account</h1>
      <Banner tone="info" title="Your records stay open.">
        {RECORDS_STAY_OPEN} {HOLD_RULE}
      </Banner>
      <QueryState q={q}>
        {(holds) =>
          holds.length === 0 ? (
            <EmptyState
              icon="check"
              title="No holds on your account"
              text="Nothing is stopping your studies right now."
            />
          ) : (
            <section className="app-group" aria-labelledby="holds-heading">
              <h2 id="holds-heading">Active holds</h2>
              {holds.map((h) => {
                const stops = blockedBy(h.blocks);
                return (
                  <div className="list-row" key={h.id}>
                    <h3>{h.typeLabel}</h3>
                    <span className="muted">
                      Placed {formatDate(h.placedAt)}
                      {h.source === 'registrar' ? ' by the registrar' : ''}
                    </span>
                    {stops.length > 0 ? (
                      <div>
                        <strong>This stops: </strong>
                        <ul style={{ margin: 0 }}>
                          {stops.map((b) => (
                            <li key={b}>{b}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    <p>{h.howToClear}</p>
                    {h.href ? (
                      <p>
                        <a href={safeHref(h.href)}>Clear this hold</a>
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </section>
          )
        }
      </QueryState>
    </>
  );
}
