import type { ContextTransaction, GlobalScopeGrant } from '../../../../platform/index.js';
import { holdsAnyPermission } from './purpose-access.js';

// The per-purpose upload rule (Milestone 1 task 6, security review S2,
// domain review round 2 S1): which grants count. The tenant tree lookup is
// a fake transaction here; the integration slice runs it on PostgreSQL.

const HQ = '019b2a00-0000-7000-8000-000000000001';
const FRANCHISE = '019b2a00-0000-7000-8000-0000000000a1';
const NOW = new Date(Date.UTC(2026, 11, 21, 12, 0, 0));
const PERMISSION = 'admissions.eligibility_exception.decide';

function grant(change: Partial<GlobalScopeGrant> = {}, inheritsDown = true): GlobalScopeGrant {
  return {
    id: '019b2a00-0000-7000-8000-0000000000b1',
    tenantId: HQ,
    scopeObjectId: null,
    kind: 'standard',
    status: 'approved',
    revokedAt: null,
    validFrom: new Date(NOW.getTime() - 60_000),
    validTo: null,
    role: {
      code: 'admissions_officer',
      inheritsDown,
      allowsGlobalScope: false,
      permissions: [PERMISSION],
    },
    ...change,
  };
}

/** A transaction whose tenant tree says FRANCHISE is below HQ; records the ancestors asked. */
function tree() {
  const asked: unknown[] = [];
  const tx = {
    execute: (query: { queryChunks?: unknown[] }) => {
      asked.push(query);
      return Promise.resolve({ rows: [{ covered: true }] });
    },
  } as unknown as ContextTransaction;
  return { tx, asked };
}

async function holds(grants: readonly GlobalScopeGrant[], tenantId = FRANCHISE) {
  const { tx, asked } = tree();
  const result = await holdsAnyPermission(tx, {
    grants,
    tenantId,
    permissions: [PERMISSION],
    now: NOW,
  });
  return { result, lookups: asked.length };
}

describe('holdsAnyPermission (M1-6)', () => {
  it('accepts a grant on the tenant itself without a tree lookup', async () => {
    expect(await holds([grant({ tenantId: FRANCHISE }, false)])).toEqual({
      result: true,
      lookups: 0,
    });
  });

  it('reaches a franchise through an HQ grant whose role inherits down', async () => {
    expect(await holds([grant()])).toEqual({ result: true, lookups: 1 });
  });

  it('never reaches below the grant tenant when the role does not inherit down', async () => {
    expect(await holds([grant({}, false)])).toEqual({ result: false, lookups: 0 });
  });

  it('never reaches below its own tenant with a break-glass grant (02 D3, TEN-05)', async () => {
    expect(await holds([grant({ kind: 'break_glass' })])).toEqual({ result: false, lookups: 0 });
    // On its own tenant, a break-glass grant still counts.
    expect((await holds([grant({ kind: 'break_glass' })], HQ)).result).toBe(true);
  });

  it.each([
    ['expired', { validTo: new Date(NOW.getTime() - 1) }],
    ['revoked', { revokedAt: new Date(NOW.getTime() - 1_000) }],
    ['not yet valid', { validFrom: new Date(NOW.getTime() + 60_000) }],
    ['object-scoped', { scopeObjectId: '019b2a00-0000-7000-8000-0000000000c1' }],
    ['not approved', { status: 'requested' as const }],
  ])('refuses an %s grant, also on the tenant itself', async (_label, change) => {
    expect((await holds([grant(change)])).result).toBe(false);
    expect((await holds([grant({ ...change, tenantId: FRANCHISE })])).result).toBe(false);
  });

  it('refuses a grant whose role lacks every listed permission', async () => {
    const other = grant({ tenantId: FRANCHISE });
    expect(
      (
        await holds([
          { ...other, role: { ...other.role, permissions: ['admissions.lead.manage'] } },
        ])
      ).result,
    ).toBe(false);
  });

  it('refuses when the tenant tree says the tenant is not below the grant', async () => {
    const tx = {
      execute: () => Promise.resolve({ rows: [{ covered: false }] }),
    } as unknown as ContextTransaction;
    expect(
      await holdsAnyPermission(tx, {
        grants: [grant()],
        tenantId: FRANCHISE,
        permissions: [PERMISSION],
        now: NOW,
      }),
    ).toBe(false);
  });
});
