import type { Tenant, TenantPage } from '@ivu/contracts';

/** One node of the territory tree as the page shows it (07-franchise-and-hq page 14). */
export interface TerritoryNode {
  /** The tenant's id: the row key, and the agreement page's address for a franchise. */
  id: string;
  type: Tenant['type'];
  name: string;
  kind: string;
  status: string;
  children?: TerritoryNode[];
}

/** Reads one page of a tenant's children. */
export type ChildReader = (parentId: string, cursor?: string) => Promise<TenantPage>;

/**
 * The levels read below the root. The deepest chain the database allows is HQ, region, country,
 * master franchise, franchise, centre (`core.tenant_parent_type_allowed`), and a centre is never
 * asked for children, so five reads deep hold the whole tree.
 */
export const MAX_DEPTH = 5;
/** The most tenants one tree reads, so a large network never floods the page. */
export const MAX_NODES = 500;
/** The most child-list reads one tree load sends (SEC: no request flood from one page). */
export const MAX_REQUESTS = 60;

const KIND: Record<Tenant['type'], string> = {
  hq: 'Headquarters',
  region: 'Region',
  country: 'Country',
  master_franchise: 'Master franchise',
  franchise: 'Franchise',
  centre: 'Centre',
};

const STATUS: Record<Tenant['status'], string> = {
  prospect: 'Prospect',
  applicant: 'Applicant',
  due_diligence: 'Due diligence',
  approved: 'Approved, not live',
  contracted: 'Contracted',
  onboarding: 'Onboarding',
  active: 'Active',
  suspended: 'Suspended',
  expired: 'Expired',
  terminated: 'Terminated',
  exited: 'Exited',
};

/** A tenant as a tree node: its kind says the country when the tenant has one. */
export function nodeOf(t: Tenant): TerritoryNode {
  return {
    id: t.id,
    type: t.type,
    name: t.name,
    kind: t.countryCode ? `${KIND[t.type]} · ${t.countryCode}` : KIND[t.type],
    status: STATUS[t.status],
  };
}

/**
 * The territory tree under `root`, read level by level from the real child lists (FMS-01). A
 * centre has no children and is never asked for them. Past MAX_NODES tenants or
 * MAX_REQUESTS reads it stops and says so through `truncated`, never silently, so one page load
 * never floods the API.
 */
export async function loadTerritoryTree(
  read: ChildReader,
  root: Tenant,
): Promise<{ tree: TerritoryNode[]; truncated: boolean }> {
  const top: TerritoryNode = nodeOf(root);
  const budget = { nodes: MAX_NODES - 1, requests: MAX_REQUESTS };
  let level: { tenant: Tenant; node: TerritoryNode }[] = [{ tenant: root, node: top }];
  for (let depth = 0; depth < MAX_DEPTH && level.length > 0; depth += 1) {
    const next: typeof level = [];
    for (const parent of level.filter((p) => p.tenant.type !== 'centre')) {
      const children = await readAll(read, parent.tenant.id, budget);
      if (children.items.length > 0) {
        parent.node.children = children.items.map(nodeOf);
        children.items.forEach((t, i) => next.push({ tenant: t, node: parent.node.children![i]! }));
      }
      if (children.truncated) return { tree: [top], truncated: true };
    }
    level = next;
  }
  // Tenants left unexpanded below the deepest level (not centres) mean a part is missing.
  return { tree: [top], truncated: level.some((p) => p.tenant.type !== 'centre') };
}

/**
 * Every child of one parent, within the budget. It also stops on an empty page that still has a
 * cursor, or a cursor that repeats, so a faulty answer never loops.
 */
async function readAll(read: ChildReader, parentId: string, budget: Budget) {
  const items: Tenant[] = [];
  let cursor: string | undefined;
  for (;;) {
    if (budget.requests <= 0) return { items, truncated: true };
    budget.requests -= 1;
    const page = await read(parentId, cursor);
    const room = Math.max(budget.nodes, 0);
    items.push(...page.items.slice(0, room));
    budget.nodes -= page.items.length;
    if (budget.nodes < 0) return { items, truncated: true };
    const nextCursor = page.nextCursor ?? undefined;
    if (!nextCursor) return { items, truncated: false };
    if (page.items.length === 0 || nextCursor === cursor) return { items, truncated: true };
    cursor = nextCursor;
  }
}

/** What one tree load may still spend. */
interface Budget {
  nodes: number;
  requests: number;
}
