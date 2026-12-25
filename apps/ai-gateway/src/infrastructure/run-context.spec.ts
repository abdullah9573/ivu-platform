import { buildRunContextSql, RunContextError } from './run-context.js';

// The tenant context of a run (D21, PG-3): only valid UUIDs, every setting
// written, never all-tenant scope.

const TENANT = '019b2a00-0000-7000-8000-00000000000a';
const PERSON = '019b2a00-0000-7000-8000-000000000002';

describe('run context (D21)', () => {
  it('sets the tenant and person and turns all-tenant scope off', () => {
    expect(buildRunContextSql({ tenantId: TENANT, personId: PERSON })).toBe(
      `SET LOCAL app.tenant_ids = '{${TENANT}}'; SET LOCAL app.person_id = '${PERSON}'; ` +
        `SET LOCAL app.service_principal_id = ''; SET LOCAL app.scope_all = 'off'`,
    );
  });

  it('writes an empty person for service work', () => {
    expect(buildRunContextSql({ tenantId: TENANT, personId: null })).toContain(
      "SET LOCAL app.person_id = ''",
    );
  });

  it.each(["x'; RESET app.tenant_ids; --", TENANT.toUpperCase(), `${TENANT},${PERSON}`, ''])(
    'refuses %j without echoing it',
    (value) => {
      expect(() => buildRunContextSql({ tenantId: value, personId: null })).toThrow(
        new RunContextError('tenantId must be a lower-case UUID'),
      );
      expect(() => buildRunContextSql({ tenantId: TENANT, personId: value })).toThrow(
        RunContextError,
      );
    },
  );
});
