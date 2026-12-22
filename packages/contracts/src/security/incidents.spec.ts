import { AffectedTenantSchema, AffectedTenantsQuerySchema } from '../index.js';

// The affected-tenant query contract (Milestone 1 task 48; TEN-07; threat
// model API-1, AUD-5): IDs and codes in, tenant IDs and counts out.

const ACTOR = '019b2a00-0000-7000-8000-0000000000aa';
const base = {
  incidentRef: 'inc-2026-001',
  from: '2026-12-01T00:00:00Z',
  to: '2026-12-02T00:00:00Z',
};

describe('affected-tenant query contract (TEN-07)', () => {
  it('accepts a window with one selector', () => {
    expect(AffectedTenantsQuerySchema.safeParse({ ...base, actorId: ACTOR }).success).toBe(true);
    expect(
      AffectedTenantsQuerySchema.safeParse({ ...base, actionPrefix: 'core.file' }).success,
    ).toBe(true);
  });

  it('refuses a query without any selector, so one call never lists every tenant', () => {
    expect(AffectedTenantsQuerySchema.safeParse(base).success).toBe(false);
  });

  it('refuses free text: an email as selector, a bad incident reference, an unknown key', () => {
    for (const query of [
      { ...base, actorSessionId: 'person@example.com' },
      { ...base, actionPrefix: 'Core.File', actorId: ACTOR },
      { ...base, incidentRef: 'Data breach at Example Franchise', actorId: ACTOR },
      { ...base, actorId: ACTOR, tenantId: ACTOR },
    ]) {
      expect(AffectedTenantsQuerySchema.safeParse(query).success).toBe(false);
    }
  });

  it('answers counts per tenant and no person ids', () => {
    expect(Object.keys(AffectedTenantSchema.shape).sort()).toEqual([
      'eventCount',
      'firstOccurredAt',
      'lastOccurredAt',
      'personCount',
      'tenantId',
    ]);
  });
});
