import { ALLOWED_BUILTIN_ROLES } from '../roles.js';
import { maskSql, splitStatements } from '../sql/sql-text.js';
import {
  isConcurrentIndexStatement,
  NO_TRANSACTION_MARKER,
  type MigrationSource,
} from './migration-files.js';

// Static migration-safety rules (database design D3, D20; threat model PG-13,
// PG-1, PG-7). Squawk runs in CI as well (lock and rewrite risks); these rules
// cover what Squawk does not know about: our role model, RLS, the
// pre-deploy / post-deploy split and the runner's transaction handling.
//
// Three kinds of rule:
// - forbidden: never allowed in a migration, no exception;
// - flag: allowed only when the file says so, with a reason, in a line
//   `-- migration-safety: allow FLAG[, FLAG] -- reason: <why>`, so a
//   reviewer sees every role change, grant, dynamic SQL and definer function;
// - phase and lock rules: pre-deploy only adds; post-deploy only contracts;
//   constraints NOT VALID first; indexes CONCURRENTLY.
//
// Keyword rules scan the text without comments but WITH string and
// dollar-quoted bodies, so dynamic SQL inside a DO block cannot hide them.

export interface SafetyFinding {
  readonly file: string;
  readonly rule: string;
  readonly message: string;
}

const FORBIDDEN: readonly { rule: string; pattern: RegExp; message: string }[] = [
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
    rule: 'forbidden-concurrent-if-not-exists',
    pattern: /\bCONCURRENTLY\s+IF\s+NOT\s+EXISTS\b/i,
    message:
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS would accept an INVALID index left by a failed build; drop it and build again instead',
  },
];

/** Flags a file may allow with a reason. */
const FLAGS: readonly { flag: string; rule: string; pattern: RegExp; message: string }[] = [
  {
    flag: 'DISABLE_TRIGGER',
    rule: 'flag-disable-trigger',
    pattern: /\bDISABLE\s+TRIGGER\b/i,
    message: 'disabling a trigger can switch off append-only or audit protection',
  },
  {
    flag: 'CREATE_ROLE',
    rule: 'flag-create-role',
    pattern: /\bCREATE\s+ROLE\b/i,
    message: 'a new role changes who can reach data',
  },
  {
    flag: 'ALTER_ROLE',
    rule: 'flag-alter-role',
    pattern: /\bALTER\s+ROLE\b/i,
    message: 'a role change can widen access',
  },
  {
    flag: 'OWNER_TO',
    rule: 'flag-owner-to',
    pattern: /\bOWNER\s+TO\b/i,
    message: 'a new owner changes who bypasses RLS (without FORCE) and who may run definer code',
  },
  {
    flag: 'GRANT',
    rule: 'flag-grant',
    pattern: /\bGRANT\b/i,
    message: 'every grant must match the RLS manifest',
  },
  {
    flag: 'DO_BLOCK',
    rule: 'flag-do-block',
    pattern: /(?:^|;)\s*DO\b/i,
    message: 'a DO block runs dynamic code that static checks cannot fully see',
  },
  {
    flag: 'SECURITY_DEFINER',
    rule: 'flag-security-definer',
    pattern: /\bSECURITY\s+DEFINER\b/i,
    message: 'a SECURITY DEFINER function must follow the five D3 rules',
  },
];

/** Statements that hand out role memberships (and object grants). */
const ROLE_STATEMENT = /\b(?:GRANT|(?:CREATE|ALTER)\s+(?:ROLE|USER|GROUP))\b[^;]*/gi;
/** A `pg_*` name that is not schema-qualified (qualified names are objects). */
const BUILTIN_ROLE_NAME = /(?<![.\w$])"?(pg_[a-z0-9_]+)"?/gi;
/** `pg_*` names that are schemas, never roles. */
const PG_SCHEMA_NAME = /^pg_(?:catalog|temp|toast)(?:_\d+)?$/;

function builtinRolesGranted(text: string): string[] {
  const roles = new Set<string>();
  for (const statement of text.matchAll(ROLE_STATEMENT)) {
    for (const name of statement[0].matchAll(BUILTIN_ROLE_NAME)) {
      const role = name[1]!.toLowerCase();
      if (!PG_SCHEMA_NAME.test(role) && !ALLOWED_BUILTIN_ROLES.includes(role)) roles.add(role);
    }
  }
  return [...roles].sort();
}

const PRE_DEPLOY_DESTRUCTIVE =
  /\bDROP\b|\bVALIDATE\s+CONSTRAINT\b|\bSET\s+NOT\s+NULL\b|\bRENAME\b|\bALTER\s+COLUMN\s+(?:"[^"]+"|\w+)\s+(?:SET\s+DATA\s+)?TYPE\b/i;
const POST_DEPLOY_ADDITIVE = /\bCREATE\s+(?:UNLOGGED\s+)?TABLE\b|\bADD\s+COLUMN\b/i;
const TRANSACTION_CONTROL =
  /^\s*(?:BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE)\b/i;
const ALLOWANCE_LINE = /^--\s*migration-safety:\s*(.*)$/gim;
const ALLOWANCE = /^allow\s+([A-Z_]+(?:\s*,\s*[A-Z_]+)*)\s+--\s*reason:\s*(\S.{9,})$/;
const NAME = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\s*\.\s*(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*))?`;
const CREATE_TABLE = new RegExp(
  String.raw`\bCREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(${NAME})`,
  'gi',
);
const CREATE_INDEX = new RegExp(
  String.raw`^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:${NAME}\s+)?ON\s+(ONLY\s+)?(${NAME})`,
  'i',
);

function normalizeName(name: string): string {
  return name.replace(/\s+/g, '').replace(/"/g, '').toLowerCase();
}

/** Checks one migration file. Returns every finding; empty means safe. */
export function checkMigrationSafety(migration: MigrationSource): SafetyFinding[] {
  const findings: SafetyFinding[] = [];
  const add = (rule: string, message: string): void => {
    findings.push({ file: migration.relativePath, rule, message });
  };

  // Allowances live in comments, so read them from the raw text.
  const allowed = new Set<string>();
  for (const [, body] of migration.sql.matchAll(ALLOWANCE_LINE)) {
    const match = ALLOWANCE.exec((body ?? '').trim());
    if (match === null) {
      add(
        'allowance-malformed',
        'write `-- migration-safety: allow FLAG[, FLAG] -- reason: <at least 10 characters>`',
      );
      continue;
    }
    for (const flag of match[1]!.split(',').map((part) => part.trim())) {
      if (FLAGS.some((known) => known.flag === flag)) {
        allowed.add(flag);
      } else {
        add('allowance-unknown-flag', `unknown flag ${flag}`);
      }
    }
  }

  const withLiterals = maskSql(migration.sql, { maskLiterals: false });
  const withoutLiterals = maskSql(migration.sql, { maskLiterals: true });
  const statements = splitStatements(migration.sql).map((statement) =>
    maskSql(statement, { maskLiterals: true }),
  );

  for (const rule of FORBIDDEN) {
    if (rule.pattern.test(withLiterals)) add(rule.rule, rule.message);
  }

  // Every built-in pg_* role, including ones a future PostgreSQL adds, unless
  // it is on the (empty) allowlist in roles.ts.
  for (const role of builtinRolesGranted(withLiterals)) {
    add(
      'forbidden-builtin-role',
      `${role} is a built-in role; no role may be granted one (allowlist: ALLOWED_BUILTIN_ROLES)`,
    );
  }

  for (const flag of FLAGS) {
    const used = flag.pattern.test(withLiterals);
    if (used && !allowed.has(flag.flag)) {
      add(flag.rule, `${flag.message}; allow ${flag.flag} with a reason if this is intended`);
    }
    if (!used && allowed.has(flag.flag)) {
      add('allowance-unused', `${flag.flag} is allowed but not used; remove the allowance`);
    }
  }

  if (migration.phase === 'pre' && PRE_DEPLOY_DESTRUCTIVE.test(withLiterals)) {
    add(
      'pre-deploy-not-additive',
      'pre-deploy migrations only add; drop, rename, type changes, SET NOT NULL and VALIDATE go in a post-deploy migration (D20)',
    );
  }
  if (migration.phase === 'post' && POST_DEPLOY_ADDITIVE.test(withoutLiterals)) {
    add(
      'post-deploy-not-contracting',
      'post-deploy migrations remove, validate and tighten; add tables and columns in a pre-deploy migration (D20)',
    );
  }

  const createdTables = new Set(
    [...withoutLiterals.matchAll(CREATE_TABLE)].map((match) => normalizeName(match[1]!)),
  );

  for (const statement of statements) {
    if (TRANSACTION_CONTROL.test(statement)) {
      add('forbidden-transaction-control', 'the runner opens and ends the transaction itself');
    }

    if (/^\s*CREATE\s+POLICY\b/i.test(statement)) {
      if (/\bFOR\s+ALL\b/i.test(statement)) {
        add('forbidden-policy-for-all', 'policies are per command, never FOR ALL (D3)');
      } else if (!/\bFOR\s+(?:SELECT|INSERT|UPDATE|DELETE)\b/i.test(statement)) {
        add(
          'forbidden-policy-without-command',
          'name the command: FOR SELECT, INSERT, UPDATE or DELETE (D3)',
        );
      }
      if (!/\bTO\s+(?:"[^"]+"|\w+)/i.test(statement)) {
        add('forbidden-policy-without-role', 'every policy names its role with TO (D3)');
      }
    }

    if (
      /^\s*ALTER\s+TABLE\b/i.test(statement) &&
      /\bADD\s+(?:CONSTRAINT\s+\S+\s+)?(?:FOREIGN\s+KEY|CHECK)\b/i.test(statement) &&
      !/\bNOT\s+VALID\b/i.test(statement)
    ) {
      add(
        'constraint-not-valid',
        'add foreign keys and checks NOT VALID, then VALIDATE in a post-deploy migration (D20)',
      );
    }

    const index = CREATE_INDEX.exec(statement);
    if (index !== null) {
      const concurrent = index[1] !== undefined;
      const parentOnly = index[2] !== undefined;
      const table = normalizeName(index[3]!);
      if (!concurrent && !parentOnly && !createdTables.has(table)) {
        add(
          'index-not-concurrent',
          'build indexes on existing tables CONCURRENTLY, in a no-transaction file (D20)',
        );
      }
      if (concurrent && migration.transactional) {
        add(
          'concurrently-needs-no-transaction',
          `CONCURRENTLY cannot run in a transaction; start the file with "${NO_TRANSACTION_MARKER}"`,
        );
      }
    }
  }

  if (
    !migration.transactional &&
    statements.length === 1 &&
    !isConcurrentIndexStatement(migration.sql)
  ) {
    add(
      'no-transaction-not-concurrent-index',
      'a no-transaction file may hold only CREATE [UNIQUE] INDEX, DROP INDEX or REINDEX with CONCURRENTLY; everything else runs in a transaction with lock_timeout',
    );
  }
  if (!migration.transactional && statements.length !== 1) {
    add(
      'no-transaction-single-statement',
      'a no-transaction file holds exactly one statement, so a failure leaves nothing half-done',
    );
  }

  return findings;
}
