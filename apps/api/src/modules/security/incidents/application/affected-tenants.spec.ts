import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { AffectedTenantsQuerySchema } from '@ivu/contracts';
import { HQ_TENANT_ID, type CallerAccess, type Database } from '../../../../platform/index.js';
import { findAffectedTenants } from './affected-tenants.js';

// The checks of the affected-tenant query that run before any database
// work (Milestone 1 task 48; TEN-07; decision log 2026-12-22): a caller who
// is not the HQ security auditor is refused first (its denied audit event
// is proven in src/security-slice.int.spec.ts; here the audit pool is
// unreachable and the refusal must still stand), and an API without the
// audit reader login answers 503 instead of reading another way. The audit
// log is never read: the pools below throw if touched.

const NOW = new Date('2026-12-22T12:00:00Z');
const untouchable = new Proxy({} as Database, {
  get() {
    throw new Error('the database must not be used');
  },
});

const query = AffectedTenantsQuerySchema.parse({
  incidentRef: 'inc-2026-001',
  from: '2026-12-01T00:00:00Z',
  to: '2026-12-02T00:00:00Z',
  actorId: '019b2a00-0000-7000-8000-0000000000aa',
});

function access(permissions: readonly string[]): CallerAccess {
  return {
    personId: '019b2a00-0000-7000-8000-0000000000b1',
    memberships: [],
    grants: [
      {
        id: '019b2a00-0000-7000-8000-0000000000a1',
        tenantId: HQ_TENANT_ID,
        scopeObjectId: null,
        kind: 'standard',
        status: 'approved',
        revokedAt: null,
        validFrom: new Date('2026-12-01T00:00:00Z'),
        validTo: null,
        role: { code: 'example', inheritsDown: true, allowsGlobalScope: false, permissions },
      },
    ],
    tenantIds: [HQ_TENANT_ID],
    validUntil: null,
  };
}

describe('affected-tenant query before the read (TEN-07)', () => {
  it('refuses a caller without audit.event.read with 403, even when its audit write fails', async () => {
    await expect(
      findAffectedTenants(
        { auditReader: untouchable, api: untouchable },
        { personId: access([]).personId, sessionId: '', access: access(['sis.record.read']) },
        query,
        undefined,
        NOW,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('answers 503 when the API has no audit reader login (fail closed)', async () => {
    await expect(
      findAffectedTenants(
        { auditReader: undefined, api: untouchable },
        { personId: access([]).personId, sessionId: '', access: access(['audit.event.read']) },
        query,
        undefined,
        NOW,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
