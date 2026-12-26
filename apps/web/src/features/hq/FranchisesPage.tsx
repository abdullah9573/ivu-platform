'use client';

import { Banner, DataTable, EmptyState, StatusChip } from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { PageHead } from '@/layouts/Screen';
import { QueryState } from '@/lib/QueryState';
import type { TerritoryNode } from '@/lib/territory-tree';
import { useTerritories } from '@/lib/useApi';

type Row = TerritoryNode & Record<string, unknown>;

/** The tenant types that hold a franchise agreement (FMS-02). */
const FRANCHISE_TYPES: readonly TerritoryNode['type'][] = ['franchise', 'master_franchise'];

const tone = (status: string): 'success' | 'warning' | 'danger' | 'neutral' =>
  status === 'Active'
    ? 'success'
    : ['Suspended', 'Terminated', 'Expired', 'Exited'].includes(status)
      ? 'danger'
      : 'warning';

/** Every franchise in the tree, in tree order. */
function franchisesOf(nodes: readonly TerritoryNode[]): TerritoryNode[] {
  return nodes.flatMap((n) => [
    ...(FRANCHISE_TYPES.includes(n.type) ? [n] : []),
    ...franchisesOf(n.children ?? []),
  ]);
}

/**
 * The franchises list (screen plan HQ-05, 07-franchise-and-hq page 15): every franchise and master
 * franchise in the real tenant tree (`GET /v1/tenants?parentId=`, `core.tenant.read`) with its
 * state, each opening its agreement (FMS-06, FMS-08). Signing and renewal dates live on the
 * agreement page. A person without the tenant-read code is told why, and nothing is read.
 */
export function FranchisesPage() {
  const { tenantFor } = useAuth();
  const canRead = (tenantFor('hq')?.permissions ?? []).includes('core.tenant.read');
  const q = useTerritories(canRead);
  return (
    <>
      <PageHead
        title="Contracts"
        meta="Every franchise and its state. Open one to see its agreement."
      />
      {canRead ? (
        <QueryState q={q}>
          {({ tree, truncated }) => {
            const rows = franchisesOf(tree) as Row[];
            return (
              <>
                {truncated ? (
                  <Banner tone="warning" title="Only part of the network is shown.">
                    The tree stops at 500 tenants or 60 reads, so some franchises may be missing.
                  </Banner>
                ) : null}
                {rows.length === 0 ? (
                  <EmptyState
                    title="No franchises yet"
                    text="A franchise appears here once HQ creates it."
                  />
                ) : (
                  <FranchiseTable rows={rows} />
                )}
              </>
            );
          }}
        </QueryState>
      ) : (
        <EmptyState
          title="This list is not open to you"
          text="The franchises list is read from the tenant tree, which needs the tenant-read permission."
        />
      )}
    </>
  );
}

/** The franchises table: each row opens the franchise's agreement page. */
function FranchiseTable({ rows }: { rows: Row[] }) {
  return (
    <DataTable<Row>
      caption="Franchises"
      rows={rows}
      columns={[
        {
          key: 'name',
          label: 'Franchise',
          render: (r) => (
            <a href={`/hq/contracts/${encodeURIComponent(r.id)}`}>
              <strong>{r.name}</strong>
            </a>
          ),
        },
        { key: 'kind', label: 'Kind' },
        {
          key: 'status',
          label: 'Status',
          render: (r) => <StatusChip tone={tone(r.status)}>{r.status}</StatusChip>,
        },
      ]}
    />
  );
}
