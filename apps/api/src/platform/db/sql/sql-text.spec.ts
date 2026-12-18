import { maskSql, splitStatements } from './sql-text.js';

describe('maskSql', () => {
  it('blanks line and nested block comments but keeps offsets', () => {
    const sql = 'SELECT 1 -- BYPASSRLS\n/* a /* nested */ GRANT */ ;';
    const masked = maskSql(sql, { maskLiterals: false });

    expect(masked).toHaveLength(sql.length);
    expect(masked).not.toMatch(/BYPASSRLS|GRANT|nested/);
    expect(masked).toContain('SELECT 1');
  });

  it('keeps literal bodies unless asked to mask them', () => {
    const sql = "SELECT 'core.tenants', $body$ sis.links $body$, E'it\\'s core.x'";

    expect(maskSql(sql, { maskLiterals: false })).toContain('core.tenants');
    const masked = maskSql(sql, { maskLiterals: true });
    expect(masked).not.toMatch(/core\.|sis\./);
    expect(masked).toContain('$body$');
  });

  it('keeps quoted identifiers, including escaped quotes', () => {
    const sql = 'SELECT * FROM "core"."ten""ants"';

    expect(maskSql(sql, { maskLiterals: true })).toBe(sql);
  });

  it('does not treat a positional parameter as a dollar quote', () => {
    const sql = 'SELECT $1, core.t FROM x WHERE a = $2';

    expect(maskSql(sql, { maskLiterals: true })).toBe(sql);
  });
});

describe('splitStatements', () => {
  it('splits on top-level semicolons only', () => {
    const sql = [
      "INSERT INTO t VALUES ('a;b');",
      'DO $$ BEGIN PERFORM 1; END $$;',
      '-- only a comment;',
      'SELECT 2',
    ].join('\n');

    expect(splitStatements(sql)).toEqual([
      "INSERT INTO t VALUES ('a;b')",
      'DO $$ BEGIN PERFORM 1; END $$',
      '-- only a comment;\nSELECT 2',
    ]);
  });

  it('drops statements that hold only comments or white space', () => {
    expect(splitStatements('  ;\n-- note\n;  /* x */  ')).toEqual([]);
  });
});
