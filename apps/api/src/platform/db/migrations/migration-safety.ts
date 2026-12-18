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
const FLAGS: readonly { flag: string; rule: string; pattern: RegExp; message: string }[] = [
  {
    flag: 'DISABLE_TRIGGER',
    rule: 'flag-disable-trigger',
    // ENABLE REPLICA / ALWAYS change when a trigger fires; a replica-only
    // trigger never fires in normal sessions. session_replication_role
    // switches ordinary triggers off for a session.
    pattern:
      /\bDISABLE\s+TRIGGER\b|\bENABLE\s+(?:REPLICA|ALWAYS)\s+TRIGGER\b|\bsession_replication_role\b/i,
    message:
      'disabling a trigger or changing when it fires can switch off append-only or audit protection',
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
    // Threat model AUD-1, AUD-3: any statement that names the audit schema
    // (ALTER, DROP, TRUNCATE, DELETE, UPDATE, INSERT, COMMENT, GRANT, REVOKE,
    // triggers, policies, DROP SCHEMA, a search_path with audit, dynamic SQL)
    // can remove or weaken evidence. Only ENABLE / FORCE ROW LEVEL SECURITY,
    // which make the schema stricter, pass without an allow line. Checked per
    // statement on the text with string bodies (see auditSchemaTouched).
    flag: 'AUDIT_SCHEMA',
    rule: 'flag-audit-schema',
    pattern: /(?!)/,
    message: 'a statement on the audit schema can remove or weaken evidence',
  },
  {
    // pg_partman retention settings on part_config would drop audit
    // partitions automatically (D10: audit partitions drop only when sealed
    // and archived).
    flag: 'PARTMAN_CONFIG',
    rule: 'flag-partman-config',
    pattern: /\bpartman\s*\.\s*"?part_config(?:_sub)?\b/i,
    message: 'pg_partman configuration controls retention, which can drop partitions',
  },
  {
    flag: 'SECURITY_DEFINER',
    rule: 'flag-security-definer',
    pattern: /\bSECURITY\s+DEFINER\b/i,
    message: 'a SECURITY DEFINER function must follow the five D3 rules',
  },
];

// The AUDIT_SCHEMA gate is an early warning in review, not the security
// wall: text rules cannot read SQL built at run time. The wall is the
// database checks that run after every migration phase (audit triggers
// firing, FORCE RLS, grants, owner policies, no pg_partman retention; decision
// log 2026-12-18). Where the text is unclear, the gate fails closed.

/**
 * Replaces every quoted identifier by its body padded with spaces ("audit"
 * -> ` audit `, "a""b" -> ` a"b `), so quoting can neither hide a name nor
 * glue it to the next token (FROM"audit".x). Applied to the whole statement,
 * string bodies included: it can only add matches.
 */
function unquoteIdentifiers(sql: string): string {
  return sql.replace(
    /"((?:[^"]|"")*)"/g,
    (_match, body: string) => ` ${body.replace(/""/g, '"')} `,
  );
}

/** A reference to the audit schema (after unquoting): `audit.x` or `SCHEMA audit`. */
const AUDIT_REFERENCE =
  /(?<![A-Za-z0-9_$])audit\s*\.\s*[A-Za-z_"]|\bSCHEMA\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?audit(?![A-Za-z0-9_$])/i;
/** The only audit statements that need no allow line: they make the schema stricter. */
const AUDIT_STRICTER =
  /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?audit\s*\.\s*[A-Za-z_][A-Za-z0-9_$]*\s+(?:ENABLE|FORCE)\s+ROW\s+LEVEL\s+SECURITY\s*;?\s*$/i;
/** DROP / ALTER of a trigger or policy, with the table it is ON. */
const TRIGGER_OR_POLICY_TARGET =
  /\b(?:DROP|ALTER)\s+(?:TRIGGER|POLICY)\s+(?:IF\s+EXISTS\s+)?[^\s;]+\s+ON\s+(?:ONLY\s+)?([^\s;(]+)/gi;
/** `SET [LOCAL|SESSION] search_path = | TO <value>` (also inside ALTER ... SET). */
const SET_SEARCH_PATH = /\bSET\s+(?:LOCAL\s+|SESSION\s+)?search_path\s*(?:=|\bTO\b)\s*/gi;
/** The strict set_config form: a literal plain list and a literal boolean. */
const SET_CONFIG_STRICT =
  /\bset_config\s*\(\s*'search_path'\s*,\s*'((?:[A-Za-z_][A-Za-z0-9_$]*|\$user)(?:\s*,\s*[A-Za-z_][A-Za-z0-9_$]*)*)'\s*,\s*(?:true|false)\s*\)/gi;
/** One search_path entry: a plain identifier or a plain string literal. */
const PATH_ENTRY = String.raw`(?:[A-Za-z_][A-Za-z0-9_$]*|'[A-Za-z_][A-Za-z0-9_$]*'|'\$user')`;
const PATH_LIST = new RegExp(String.raw`^${PATH_ENTRY}(?:\s*,\s*${PATH_ENTRY})*`, 'i');
/** Words the gate cannot follow safely: any use outside the strict forms is flagged. */
const SEARCH_PATH_WORD = /(?<![A-Za-z0-9_$])search_path(?![A-Za-z0-9_$])/gi;
const SET_CONFIG_WORD = /(?<![A-Za-z0-9_$])set_config(?![A-Za-z0-9_$])/gi;
const PG_SETTINGS_WORD = /(?<![A-Za-z0-9_$])pg_settings(?![A-Za-z0-9_$])/i;

function pathNames(list: string): string[] {
  return list.split(',').map((entry) => entry.trim().replace(/^'|'$/g, '').toLowerCase());
}

/**
 * Fail closed: true unless every mention of search_path and set_config in
 * the statement is one of the strict plain-list forms without audit, and the
 * statement never names pg_settings.
 */
function searchPathUnsafe(statement: string): boolean {
  if (PG_SETTINGS_WORD.test(statement)) return true;
  let safeMentions = 0;
  for (const match of statement.matchAll(SET_SEARCH_PATH)) {
    const rest = statement.slice(match.index + match[0].length);
    const list = PATH_LIST.exec(rest);
    if (list === null) return true;
    // The list must end the value: a ';', the end, or a following keyword.
    const after = rest.slice(list[0].length);
    if (!/^\s*(?:;|$|[A-Za-z])/.test(after) || /^\s*(?:\|\||\()/.test(after)) return true;
    if (pathNames(list[0]).includes('audit')) return true;
    safeMentions += 1;
  }
  let safeSetConfigs = 0;
  for (const match of statement.matchAll(SET_CONFIG_STRICT)) {
    if (pathNames(match[1]!).includes('audit')) return true;
    safeSetConfigs += 1;
  }
  const mentions = [...statement.matchAll(SEARCH_PATH_WORD)].length;
  const setConfigs = [...statement.matchAll(SET_CONFIG_WORD)].length;
  return mentions !== safeMentions + safeSetConfigs || setConfigs !== safeSetConfigs;
}

/** A statement that changes a search_path anywhere in it. */
const CHANGES_SEARCH_PATH =
  /\bSET\s+(?:LOCAL\s+|SESSION\s+)?search_path\b|\bset_config\s*\(\s*'search_path'/i;
/** DML, TRUNCATE and COPY anywhere in a statement (CTEs included), with the target. */
const DML_TARGET =
  /(?<!\b(?:DO|FOR)\s+)\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE(?:\s+TABLE)?|COPY)\s+(?:ONLY\s+)?([^;]*)/gi;

/** True when any DML, TRUNCATE or COPY target in the statement is unqualified. */
function hasUnqualifiedTarget(statement: string): boolean {
  for (const match of statement.matchAll(DML_TARGET)) {
    const rest = match[2]!;
    // A parenthesised COPY query has no table target; its inner DML is matched itself.
    if (rest.startsWith('(')) continue;
    const targets = /^TRUNCATE/i.test(match[1]!)
      ? rest.split(/\b(?:RESTART|CONTINUE|CASCADE|RESTRICT)\b/i)[0]!.split(',')
      : [rest.split(/[\s(]/)[0]!];
    const unqualified = targets
      .map(
        (target) =>
          target
            .trim()
            .replace(/^ONLY\s+/i, '')
            .split(/\s/)[0]!,
      )
      .some((target) => target !== '' && !target.includes('.'));
    if (unqualified) return true;
  }
  return false;
}

/**
 * True when the file could touch the audit schema in a way that is not
 * stricter: a statement names the schema (after unquoting), drops or alters a
 * trigger or policy on an unqualified table, uses search_path, set_config or
 * pg_settings outside the strict plain-list forms, or, in a file that
 * changes the search_path, runs DML or TRUNCATE on an unqualified table.
 */
function auditSchemaTouched(sql: string): boolean {
  const statements = splitStatements(sql).map((statement) =>
    unquoteIdentifiers(maskSql(statement, { maskLiterals: false })),
  );
  const pathChanged = statements.some((statement) => CHANGES_SEARCH_PATH.test(statement));
  return statements.some((statement) => {
    if (AUDIT_REFERENCE.test(statement) && !AUDIT_STRICTER.test(statement)) return true;
    for (const match of statement.matchAll(TRIGGER_OR_POLICY_TARGET)) {
      if (!match[1]!.includes('.')) return true;
    }
    if (pathChanged && hasUnqualifiedTarget(statement)) return true;
    return searchPathUnsafe(statement);
  });
}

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
    const used =
      flag.flag === 'AUDIT_SCHEMA'
        ? auditSchemaTouched(migration.sql)
        : flag.pattern.test(withLiterals);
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
