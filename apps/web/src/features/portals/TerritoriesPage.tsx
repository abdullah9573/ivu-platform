'use client';

import { useState } from 'react';
import { Banner, Button, EmptyState, StatusChip, Tabs } from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { useMayOpen } from '@/features/hq/shared';
import { PageHead } from '@/layouts/Screen';
import { QueryState } from '@/lib/QueryState';
import type { TerritoryNode } from '@/lib/territory-tree';
import { useTerritories } from '@/lib/useApi';

/** The code that reads the tenant tree (`GET /v1/tenants?parentId=`). */
const TREE_READ = 'core.tenant.read';

const tone = (s: string): 'success' | 'warning' | 'danger' | 'info' =>
  s === 'Active'
    ? 'success'
    : ['Suspended', 'Terminated', 'Expired', 'Exited'].includes(s)
      ? 'danger'
      : s === 'Onboarding'
        ? 'info'
        : 'warning';

function flatten(nodes: TerritoryNode[], depth = 0): { node: TerritoryNode; depth: number }[] {
  return nodes.flatMap((node) => [{ node, depth }, ...flatten(node.children ?? [], depth + 1)]);
}

const TABS = [
  { id: 'tree', label: 'Tree' },
  { id: 'map', label: 'Map' },
  { id: 'rights', label: 'Rights and dates' },
];

const INDENT = ['indent-0', 'indent-1', 'indent-2', 'indent-3', 'indent-4'] as const;

/**
 * Territories tree (07-franchise-and-hq page 14), read from the real tenant tree (FMS-01). Only a
 * person whose HQ grants hold `core.tenant.read` reads it; anyone else sees why, and where each
 * franchise's territory rights are (its agreement). Adding a node stays locked here.
 */
export function TerritoriesPage() {
  const { tenantFor } = useAuth();
  const canRead = (tenantFor('hq')?.permissions ?? []).includes(TREE_READ);
  const q = useTerritories(canRead);
  const mayOpen = useMayOpen();
  const [tab, setTab] = useState('tree');
  if (!canRead) return <TreeClosed contracts={mayOpen('/hq/contracts')} />;

  return (
    <>
      <PageHead
        title="Territories"
        meta={
          <QueryState q={q}>
            {({ tree }) => {
              const all = flatten(tree);
              const countries = new Set(
                all.map((x) => /· (.+)$/.exec(x.node.kind)?.[1]).filter(Boolean),
              );
              return `HQ → region → country → master franchise → franchise → centre · ${all.length} nodes in ${countries.size} countries`;
            }}
          </QueryState>
        }
        actions={
          <Button variant="primary" disabled>
            Add a territory
          </Button>
        }
      />
      <Tabs label="Territory views" tabs={TABS} current={tab} onChange={setTab} />
      {tab !== 'tree' ? (
        <EmptyState title="This view is coming" text="Use the tree for now." />
      ) : (
        <QueryState q={q}>
          {({ tree, truncated }) => (
            <>
              {truncated ? (
                <Banner tone="warning" title="Only part of the network is shown.">
                  The tree stops at 500 tenants or 60 reads.
                </Banner>
              ) : null}
              <TerritoryTreeTable nodes={flatten(tree)} />
            </>
          )}
        </QueryState>
      )}
    </>
  );
}

/** Why the tree is closed, and where each franchise's territory rights are instead. */
function TreeClosed({ contracts }: { contracts: boolean }) {
  return (
    <>
      <PageHead title="Territories" />
      <EmptyState
        title="The network tree is not open to you"
        text="Reading the tree of regions, franchises and centres needs the tenant-read permission. Each franchise's territory rights are on its agreement."
        {...(contracts ? { actionLabel: 'Open contracts', href: '/hq/contracts' } : {})}
      />
    </>
  );
}

function TerritoryTreeTable({ nodes }: { nodes: { node: TerritoryNode; depth: number }[] }) {
  return (
    <>
      <div className="ivu-table-wrap" tabIndex={0} role="region" aria-label="Territory tree">
        <table className="ivu-table" aria-label="Territory tree">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Kind</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {nodes.map(({ node, depth }) => (
              <tr key={node.id}>
                <th scope="row" className={INDENT[Math.min(depth, INDENT.length - 1)]}>
                  {depth > 0 ? (
                    <span aria-hidden="true" className="muted">
                      {'\u2514 '}
                    </span>
                  ) : null}
                  <strong>{node.name}</strong>
                </th>
                <td>{node.kind}</td>
                <td>
                  <StatusChip tone={tone(node.status)}>{node.status}</StatusChip>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
