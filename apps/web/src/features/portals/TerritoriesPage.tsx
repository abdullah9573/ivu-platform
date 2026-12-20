'use client';

import { StatusChip } from '@/design-system';
import { QueryState } from '@/lib/QueryState';
import { useTerritories } from '@/lib/useApi';
import type { TerritoryNode } from '@/mocks/portal-data';

const tone = (s: string) => (s === 'Under legal review' ? 'warning' : 'success');

function Node({ node }: { node: TerritoryNode }) {
  return (
    <li>
      <span className="row" style={{ gap: 'var(--space-3)' }}>
        <strong>{node.name}</strong>
        <span className="muted">{node.kind}</span>
        <StatusChip tone={tone(node.status)} dot>
          {node.status}
        </StatusChip>
      </span>
      {node.children?.length ? (
        <ul
          style={{
            listStyle: 'none',
            paddingInlineStart: 'var(--space-6)',
            display: 'grid',
            gap: 'var(--space-3)',
          }}
        >
          {node.children.map((c) => (
            <Node key={c.name} node={c} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/** The network as a plain nested list, so it reads well with a screen reader and on a phone. */
export function TerritoriesPage() {
  const q = useTerritories();
  return (
    <>
      <h1>Territories</h1>
      <p className="hero-text">Regions, countries and franchises, from headquarters down.</p>
      <QueryState q={q}>
        {(tree) => (
          <ul
            style={{ listStyle: 'none', padding: 0, display: 'grid', gap: 'var(--space-4)' }}
            aria-label="Territory tree"
          >
            {tree.map((n) => (
              <Node key={n.name} node={n} />
            ))}
          </ul>
        )}
      </QueryState>
    </>
  );
}
