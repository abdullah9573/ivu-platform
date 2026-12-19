import { runWithCorrelationId } from '../../context/correlation-context.js';
import { HQ_TENANT_ID } from '../hq-tenant.js';
import {
  authorizeGlobalScope,
  isGlobalScopeAuthorization,
  type GlobalScopeGrant,
} from './global-scope.js';

// The D3 rules for all-tenant scope (threat model TOP-6): scope_all only for
// a route marked requires_global_scope, held through an approved, current
// HQ-root grant without object scope, on a role that inherits down and
// allows global scope, never break-glass and never platform_admin.

const NOW = new Date('2026-12-18T12:00:00Z');

const GOOD: GlobalScopeGrant = {
  id: '01900000-0000-7000-8000-0000000000a1',
  tenantId: HQ_TENANT_ID,
  scopeObjectId: null,
  kind: 'standard',
  status: 'approved',
  revokedAt: null,
  validFrom: new Date('2026-01-01T00:00:00Z'),
  validTo: null,
  role: {
    code: 'registrar',
    inheritsDown: true,
    allowsGlobalScope: true,
    permissions: ['sis.record.manage'],
  },
};

function decide(grants: readonly GlobalScopeGrant[], routeRequiresGlobalScope = true) {
  return authorizeGlobalScope({
    routeRequiresGlobalScope,
    permission: 'sis.record.manage',
    grants,
    now: NOW,
  });
}

describe('authorizeGlobalScope (D3)', () => {
  it('allows a marked route with an approved, current HQ-root grant on a global role', () => {
    const decision = decide([GOOD]);

    expect(decision).not.toBeNull();
    expect(decision?.grantId).toBe(GOOD.id);
    expect(isGlobalScopeAuthorization(decision)).toBe(true);
  });

  it('refuses a grant whose role does not hold the route permission (task 13 review B1)', () => {
    expect(
      decide([{ ...GOOD, role: { ...GOOD.role, permissions: ['curriculum.version.review'] } }]),
    ).toBeNull();
  });

  it('refuses a route that is not marked requires_global_scope (rule 1)', () => {
    expect(decide([GOOD], false)).toBeNull();
  });

  it.each<[string, Partial<GlobalScopeGrant>]>([
    ['a grant on another tenant', { tenantId: '01900000-0000-7000-8000-00000000000b' }],
    ['an object-scoped grant', { scopeObjectId: '01900000-0000-7000-8000-00000000000c' }],
    ['a requested grant', { status: 'requested' }],
    ['a rejected grant', { status: 'rejected' }],
    ['a revoked grant (status)', { status: 'revoked' }],
    ['a grant with revoked_at set', { revokedAt: new Date('2026-12-01T00:00:00Z') }],
    ['a grant that starts later', { validFrom: new Date('2026-12-19T00:00:00Z') }],
    ['an expired grant', { validTo: new Date('2026-12-18T11:59:59Z') }],
    ['a grant that ends exactly now', { validTo: NOW }],
    ['a break-glass grant (rule 3)', { kind: 'break_glass' }],
  ])('refuses %s (rule 2)', (_label, change) => {
    expect(decide([{ ...GOOD, ...change }])).toBeNull();
  });

  it.each<[string, Partial<GlobalScopeGrant['role']>]>([
    ['a role that does not inherit down', { inheritsDown: false }],
    ['a role without allows_global_scope', { allowsGlobalScope: false }],
    ['platform_admin, even if flagged (rule 3)', { code: 'platform_admin' }],
  ])('refuses %s', (_label, change) => {
    expect(decide([{ ...GOOD, role: { ...GOOD.role, ...change } }])).toBeNull();
  });

  it('refuses when no grant qualifies, and picks the qualifying one among several', () => {
    expect(decide([])).toBeNull();
    const other = {
      ...GOOD,
      id: '01900000-0000-7000-8000-0000000000bb',
      kind: 'break_glass' as const,
    };

    expect(decide([other, GOOD])?.grantId).toBe(GOOD.id);
  });

  it('accepts only authorizations it issued itself', () => {
    const forged = { grantId: GOOD.id, roleCode: 'registrar', decidedAtMs: NOW.getTime() };

    expect(isGlobalScopeAuthorization(forged)).toBe(false);
    expect(isGlobalScopeAuthorization(undefined)).toBe(false);
    expect(isGlobalScopeAuthorization(Object.freeze({ ...decide([GOOD]) }))).toBe(false);
  });

  it('binds the authorization to the request it was issued for (SEC-1)', () => {
    const inside = runWithCorrelationId('01900000-0000-7000-8000-0000000000c1', () =>
      decide([GOOD]),
    );

    expect(inside?.correlationId).toBe('01900000-0000-7000-8000-0000000000c1');
    expect(decide([GOOD])?.correlationId).toBeNull();
  });

  it('stores the decision time as epoch milliseconds, which nobody can change (PR #17 nit)', () => {
    const decision = decide([GOOD])!;

    expect(decision.decidedAtMs).toBe(NOW.getTime());
    expect(Object.values(decision).some((value) => value instanceof Date)).toBe(false);
    expect(() => {
      (decision as { decidedAtMs: number }).decidedAtMs = 0;
    }).toThrow(TypeError);
  });

  it('returns a frozen authorization', () => {
    expect(Object.isFrozen(decide([GOOD]))).toBe(true);
  });
});
