import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { createDatabaseClients, type DatabaseClients } from '../clients.js';
import { runWithCorrelationId } from '../../context/correlation-context.js';
import { HQ_TENANT_ID } from '../hq-tenant.js';
import { authorizeGlobalScope, GLOBAL_SCOPE_MAX_AGE_MS } from './global-scope.js';
import type { LoginRole } from '../roles.js';
import {
  buildTransactionContextSql,
  withTransactionContext,
  MAX_CONTEXT_TENANT_IDS,
  TransactionContextError,
  type TransactionContext,
} from './transaction-context.js';

const TENANT_A = '01900000-0000-7000-8000-00000000000a';
const TENANT_B = '01900000-0000-7000-8000-00000000000b';
const PERSON = '01900000-0000-7000-8000-0000000000aa';

function context(
  overrides: Partial<Record<keyof TransactionContext, unknown>>,
): TransactionContext {
  return {
    tenantIds: [TENANT_A],
    personId: PERSON,
    scopeAll: false,
    ...overrides,
  } as TransactionContext;
}

describe('buildTransactionContextSql (D21, threat model PG-3, TEN-01)', () => {
  it('builds transaction-local settings for a valid context', () => {
    expect(buildTransactionContextSql(context({ tenantIds: [TENANT_A, TENANT_B] }))).toBe(
      `SET LOCAL app.tenant_ids = '{${TENANT_A},${TENANT_B}}'; ` +
        `SET LOCAL app.person_id = '${PERSON}'; ` +
        `SET LOCAL app.service_principal_id = ''; ` +
        `SET LOCAL app.scope_all = 'off'`,
    );
  });

  it('always sets every value, with empty ones for no tenants and no person', () => {
    expect(
      buildTransactionContextSql(context({ tenantIds: [], personId: null, scopeAll: true })),
    ).toBe(
      "SET LOCAL app.tenant_ids = '{}'; SET LOCAL app.person_id = ''; " +
        "SET LOCAL app.service_principal_id = ''; SET LOCAL app.scope_all = 'on'",
    );
  });

  it('binds a service principal instead of a person, never both (task 13)', () => {
    const service = '01900000-0000-7000-8000-0000000000f1';
    expect(
      buildTransactionContextSql(
        context({ tenantIds: [TENANT_A], personId: null, servicePrincipalId: service }),
      ),
    ).toContain(`SET LOCAL app.service_principal_id = '${service}'; `);
    expect(() => buildTransactionContextSql(context({ servicePrincipalId: service }))).toThrow(
      'personId and servicePrincipalId are exclusive',
    );
    expect(() =>
      buildTransactionContextSql(context({ personId: null, servicePrincipalId: "x'--" })),
    ).toThrow(TransactionContextError);
  });

  it.each([
    ['a single quote', `${TENANT_A}'`],
    ['a quote that closes the literal', "x'; SET LOCAL app.scope_all = 'on'; --"],
    ['a semicolon', `${TENANT_A};`],
    ['a line comment', `${TENANT_A}--`],
    ['a block comment', `/*${TENANT_A}*/`],
    ['a backslash', `${TENANT_A}\\`],
    ['upper-case hex', TENANT_A.toUpperCase()],
    ['braces', `{${TENANT_A}}`],
    ['a comma-joined pair', `${TENANT_A},${TENANT_B}`],
    ['surrounding spaces', ` ${TENANT_A} `],
    ['a missing hyphen', TENANT_A.replace(/-/g, '')],
    ['the empty string', ''],
    ['a new line', `${TENANT_A}\n`],
  ])('throws before building anything when a tenant id holds %s', (_label, bad) => {
    expect(() => buildTransactionContextSql(context({ tenantIds: [TENANT_A, bad] }))).toThrow(
      TransactionContextError,
    );
  });

  it.each([
    ['a quote', "x' OR '1'='1"],
    ['a semicolon', `${PERSON}; RESET ALL`],
    ['a comment', `${PERSON}--`],
    ['a number', 42],
    ['undefined', undefined],
  ])('throws when the person id holds %s', (_label, bad) => {
    expect(() => buildTransactionContextSql(context({ personId: bad }))).toThrow(
      TransactionContextError,
    );
  });

  it.each([
    ['the string "on"', 'on'],
    ['a string with SQL', "on'; --"],
    ['a number', 1],
    ['null', null],
  ])('throws when scopeAll is %s instead of a boolean', (_label, bad) => {
    expect(() => buildTransactionContextSql(context({ scopeAll: bad }))).toThrow(
      TransactionContextError,
    );
  });

  it('throws on an over-long tenant array', () => {
    const tooMany = Array.from({ length: MAX_CONTEXT_TENANT_IDS + 1 }, () => TENANT_A);

    expect(() => buildTransactionContextSql(context({ tenantIds: tooMany }))).toThrow(
      TransactionContextError,
    );
  });

  it('accepts the longest allowed tenant array', () => {
    const longest = Array.from({ length: MAX_CONTEXT_TENANT_IDS }, () => TENANT_A);

    expect(buildTransactionContextSql(context({ tenantIds: longest }))).toContain(TENANT_A);
  });

  it.each([
    ['a string', TENANT_A],
    ['null', null],
    ['an object', { 0: TENANT_A, length: 1 }],
  ])('throws when tenantIds is %s instead of an array', (_label, bad) => {
    expect(() => buildTransactionContextSql(context({ tenantIds: bad }))).toThrow(
      TransactionContextError,
    );
  });

  it('never puts the rejected value in the error message', () => {
    const secretLooking = "x'; DROP TABLE core.tenants; --";

    expect(() => buildTransactionContextSql(context({ personId: secretLooking }))).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('DROP') }),
    );
  });
});

describe('withTransactionContext role rules (D3, review N1)', () => {
  function clients(role: LoginRole): DatabaseClients {
    // Pools connect lazily: these tests never reach a database.
    return createDatabaseClients({
      role,
      writer: {
        host: '127.0.0.1',
        port: 5432,
        database: 'ivu',
        user: role,
        password: 'test-only-not-a-secret',
        ssl: false,
      },
    });
  }

  it('refuses scopeAll on any pool but app_api_hq, before connecting', async () => {
    const api = clients('app_api');
    try {
      await expect(
        withTransactionContext(
          api.writer,
          { tenantIds: [], personId: null, scopeAll: true },
          async () => 'never runs',
        ),
      ).rejects.toThrow(/scopeAll is allowed only on the app_api_hq pool/);
      expect(api.writerPool.totalCount).toBe(0);
    } finally {
      await api.close();
    }
  });

  it('refuses scopeAll on app_api_hq without an authorization from authorizeGlobalScope (D3)', async () => {
    const hq = clients('app_api_hq');
    try {
      await expect(
        withTransactionContext(
          hq.writer,
          { tenantIds: [], personId: null, scopeAll: true },
          async () => 'never runs',
        ),
      ).rejects.toThrow(/scopeAll needs an authorization from authorizeGlobalScope/);
      const forged = {
        grantId: HQ_TENANT_ID,
        roleCode: 'registrar',
        decidedAtMs: 0,
        correlationId: null,
      };
      await expect(
        withTransactionContext(
          hq.writer,
          { tenantIds: [], personId: null, scopeAll: true, globalScope: forged },
          async () => 'never runs',
        ),
      ).rejects.toThrow(/scopeAll needs an authorization from authorizeGlobalScope/);
      expect(hq.writerPool.totalCount).toBe(0);
    } finally {
      await hq.close();
    }
  });

  const DECIDED = new Date('2026-12-18T12:00:00Z');
  const REQUEST_A = '01900000-0000-7000-8000-0000000000c1';
  const REQUEST_B = '01900000-0000-7000-8000-0000000000c2';

  function authorization() {
    const decision = authorizeGlobalScope({
      routeRequiresGlobalScope: true,
      permission: 'sis.record.manage',
      now: DECIDED,
      grants: [
        {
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
        },
      ],
    });
    if (decision === null) throw new Error('fixture grant must qualify');
    return decision;
  }

  async function refusedWith(
    globalScope: ReturnType<typeof authorization>,
    nowMs: number,
  ): Promise<string> {
    const hq = clients('app_api_hq');
    try {
      const error = await withTransactionContext(
        hq.writer,
        { tenantIds: [], personId: null, scopeAll: true, globalScope },
        async () => 'never runs',
        { now: () => new Date(nowMs) },
      ).then(
        () => 'no error',
        (caught: unknown) => (caught instanceof Error ? caught.message : 'unknown'),
      );
      expect(hq.writerPool.totalCount).toBe(0);
      return error;
    } finally {
      await hq.close();
    }
  }

  it('refuses a global-scope authorization older than 30 seconds (D3, SEC-1)', async () => {
    expect(
      await refusedWith(authorization(), DECIDED.getTime() + GLOBAL_SCOPE_MAX_AGE_MS + 1),
    ).toMatch(/authorization has expired/);
  });

  it('refuses a global-scope authorization dated in the future', async () => {
    expect(await refusedWith(authorization(), DECIDED.getTime() - 1_000)).toMatch(
      /authorization has expired/,
    );
  });

  it('refuses a global-scope authorization issued for another request (SEC-1)', async () => {
    const issued = runWithCorrelationId(REQUEST_A, () => authorization());
    const message = await runWithCorrelationId(REQUEST_B, () =>
      refusedWith(issued, DECIDED.getTime() + 1_000),
    );

    expect(issued.correlationId).toBe(REQUEST_A);
    expect(message).toMatch(/another request/);
  });

  it('refuses a database that was not made by createDatabaseClients', async () => {
    const pool = new pg.Pool({ host: '127.0.0.1', database: 'ivu' });
    try {
      await expect(
        withTransactionContext(
          drizzle({ client: pool }),
          { tenantIds: [], personId: null, scopeAll: false },
          async () => 'never runs',
        ),
      ).rejects.toThrow(/createDatabaseClients/);
    } finally {
      await pool.end();
    }
  });
});
