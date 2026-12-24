// The forbidden rules of the migration-safety check (database design D3,
// D20; threat model PG-13, PG-1, PG-7): never allowed in a migration, no
// exception. The check itself and the other rules are in migration-safety.ts.

/** The statements no migration may contain. */
export const FORBIDDEN: readonly { rule: string; pattern: RegExp; message: string }[] = [
  {
    rule: 'forbidden-bypassrls',
    pattern: /\bBYPASSRLS\b/i,
    message: 'no role may get BYPASSRLS (D17)',
  },
  {
    rule: 'forbidden-superuser',
    pattern: /\bSUPERUSER\b/i,
    message: 'no role may be a superuser (D17)',
  },
  {
    rule: 'forbidden-replication',
    pattern: /\bREPLICATION\b/i,
    message: 'no role may get REPLICATION',
  },
  {
    rule: 'forbidden-no-force-rls',
    pattern: /\bNO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b/i,
    message: 'FORCE ROW LEVEL SECURITY is never removed (D3)',
  },
  {
    rule: 'forbidden-disable-rls',
    pattern: /\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b/i,
    message: 'row-level security is never disabled (D3)',
  },
  {
    rule: 'forbidden-default-privileges',
    pattern: /\bALTER\s+DEFAULT\s+PRIVILEGES\b/i,
    message: 'grants are explicit per table; default privileges would reach child partitions (D3)',
  },
  {
    rule: 'forbidden-rds-superuser',
    pattern: /\brds_superuser\b/i,
    message: 'no role may join rds_superuser (D17)',
  },
  {
    rule: 'forbidden-grant-migrator',
    pattern:
      /\b(?:GRANT|CREATE\s+(?:ROLE|USER|GROUP)|ALTER\s+(?:ROLE|USER|GROUP))\b[^;]*?"?\bapp_migrator\b/i,
    message:
      'app_migrator (the table owner) may not appear in a grant or role statement: no role may join it or gain from it (D17)',
  },
  {
    rule: 'forbidden-grant-to-public',
    pattern: /\bGRANT\b[^;]*?\bTO\b[^;]*?(?:\bPUBLIC\b|"public")/i,
    message: 'grant to named roles only, never to PUBLIC (in any position of the role list)',
  },
  {
    rule: 'forbidden-set-role',
    pattern:
      /\b(?:SET|RESET)\s+(?:LOCAL\s+|SESSION\s+)?(?:ROLE|SESSION\s+AUTHORIZATION)\b|\bset_config\s*\(\s*'(?:role|session_authorization)'/i,
    message: 'migrations run as app_migrator only; no role switching',
  },
  {
    // U&"..." identifiers and U&'...' strings spell names with escapes such as
    // \0061, which no text rule can see through (threat model AUD-1).
    rule: 'forbidden-unicode-escape',
    pattern: /(?<![A-Za-z0-9_$])U&["']/i,
    message:
      'Unicode-escaped identifiers and strings (U&"..." / U&\'...\') are not allowed in migrations',
  },
  {
    rule: 'forbidden-concurrent-if-not-exists',
    pattern: /\bCONCURRENTLY\s+IF\s+NOT\s+EXISTS\b/i,
    message:
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS would accept an INVALID index left by a failed build; drop it and build again instead',
  },
];

/** Flags a file may allow with a reason. */
