import { analyzeStatement, CrossModuleGuard, CrossModuleViolation } from './cross-module-guard.js';

describe('analyzeStatement (D9)', () => {
  it('finds module schemas in quoted and unquoted names', () => {
    const result = analyzeStatement(
      'select * from "core"."tenants" t join sis.student_tenant_links l on l.tenant_id = t.id',
    );

    expect([...result.modules].sort()).toEqual(['core', 'sis']);
  });

  it('treats assessment_secure as part of the assessment module', () => {
    const result = analyzeStatement(
      'select 1 from assessment.attempts a, assessment_secure.item_keys k',
    );

    expect([...result.modules]).toEqual(['assessment']);
  });

  it('ignores shared schemas (app, ref, pg_catalog), comments and string literals', () => {
    const result = analyzeStatement(
      "select app.uuidv7(), r.code from ref.currencies r /* sis.x */ where r.note = 'finance.y' -- core.z",
    );

    expect(result.modules.size).toBe(0);
  });

  it.each([
    'insert into audit.events (action, tenant_id) values ($1, $2)',
    'INSERT INTO "audit"."events" ("action") VALUES ($1)',
  ])('recognises the allowed audit insert: %s', (statement) => {
    const result = analyzeStatement(statement);

    expect(result.isAllowedAuditInsert).toBe(true);
    expect(result.modules.size).toBe(0);
  });

  it.each([
    ['an insert that selects', 'insert into audit.events (action) select action from core.tenants'],
    [
      'an insert with ON CONFLICT',
      'insert into audit.events (id) values ($1) on conflict do nothing',
    ],
    ['an insert with RETURNING', 'insert into audit.events (action) values ($1) returning id'],
    ['an update', 'update audit.events set action = $1'],
    ['a delete', 'delete from audit.events'],
    ['a read', 'select * from audit.events'],
    ['an insert into another audit table', 'insert into audit.seals (id) values ($1)'],
  ])('counts %s as touching the audit module', (_label, statement) => {
    const result = analyzeStatement(statement);

    expect(result.isAllowedAuditInsert).toBe(false);
    expect(result.modules.has('audit')).toBe(true);
  });
});

describe('CrossModuleGuard (D9, threat model PG-9)', () => {
  it('fails a single statement that names two module schemas', () => {
    const guard = new CrossModuleGuard();
    const session = guard.newSession();

    expect(() =>
      session.observe('select * from core.tenants t join franchise.applications a on true'),
    ).toThrow(CrossModuleViolation);
  });

  it('fails a transaction that touches two module schemas in separate statements', () => {
    const session = new CrossModuleGuard().newSession();
    session.observe('begin');
    session.observe('insert into core.tenants (id) values ($1)');

    expect(() => session.observe('update sis.students set status = $1')).toThrow(
      CrossModuleViolation,
    );
  });

  it('allows a business write plus an audit insert in one transaction', () => {
    const session = new CrossModuleGuard().newSession();

    expect(() => {
      session.observe('begin');
      session.observe('insert into core.tenants (id) values ($1)');
      session.observe('insert into audit.events (action) values ($1)');
      session.observe('update core.tenants set name = $1 where id = $2');
      session.observe('commit');
    }).not.toThrow();
  });

  it('fails a business transaction that reads the audit log', () => {
    const session = new CrossModuleGuard().newSession();
    session.observe('begin');
    session.observe('insert into core.tenants (id) values ($1)');

    expect(() => session.observe('select count(*) from audit.events')).toThrow(
      CrossModuleViolation,
    );
  });

  it('starts fresh after commit and after rollback', () => {
    const session = new CrossModuleGuard().newSession();

    expect(() => {
      session.observe('BEGIN');
      session.observe('select 1 from core.tenants');
      session.observe('COMMIT');
      session.observe('begin isolation level serializable');
      session.observe('select 1 from sis.students');
      session.observe('rollback');
      session.observe('start transaction');
      session.observe('select 1 from finance.invoices');
      session.observe('end');
    }).not.toThrow();
  });

  it('keeps the transaction scope across savepoints', () => {
    const session = new CrossModuleGuard().newSession();
    session.observe('begin');
    session.observe('select 1 from core.tenants');
    session.observe('savepoint sp1');
    session.observe('rollback to savepoint sp1');

    expect(() => session.observe('select 1 from sis.students')).toThrow(CrossModuleViolation);
  });

  it('treats statements outside a transaction independently', () => {
    const session = new CrossModuleGuard().newSession();

    expect(() => {
      session.observe('select 1 from core.tenants');
      session.observe('select 1 from sis.students');
    }).not.toThrow();
  });

  it('checks every statement of a multi-statement text', () => {
    const session = new CrossModuleGuard().newSession();

    expect(() =>
      session.observe('begin; select 1 from core.tenants; select 1 from sis.students; commit'),
    ).toThrow(CrossModuleViolation);
  });

  it('passes a combination listed in the allowlist with a reason', () => {
    const guard = new CrossModuleGuard({
      allow: [{ modules: ['core', 'franchise'], reason: 'fixture: documented source read (D3)' }],
    });
    const session = guard.newSession();

    expect(() =>
      session.observe('select 1 from core.tenants, franchise.applications'),
    ).not.toThrow();
    expect(() => session.observe('select 1 from core.tenants, sis.students')).toThrow(
      CrossModuleViolation,
    );
  });

  it('refuses an allowlist entry without a reason', () => {
    expect(
      () => new CrossModuleGuard({ allow: [{ modules: ['core', 'sis'], reason: ' ' }] }),
    ).toThrow(/reason/);
  });

  it('names the modules but not the statement values in the error', () => {
    const session = new CrossModuleGuard().newSession();

    expect(() =>
      session.observe("select 1 from core.tenants, sis.students where name = 'Example Person'"),
    ).toThrow(
      expect.objectContaining({
        message: expect.stringMatching(/core.*sis/),
        modules: ['core', 'sis'],
      }),
    );
    expect(() =>
      session.observe("select 1 from core.tenants, sis.students where name = 'Example Person'"),
    ).toThrow(expect.objectContaining({ message: expect.not.stringContaining('Example') }));
  });
});
