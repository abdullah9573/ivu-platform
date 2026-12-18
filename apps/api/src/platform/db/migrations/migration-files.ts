import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { maskSql, splitStatements } from '../sql/sql-text.js';

// SQL-first migrations (database design D20, ADR-009): one folder per schema
// under apps/api/db/migrations/ (plus `roles/` for cluster-level roles), one
// global order across folders. File name: <14-digit UTC timestamp>_<name>.<phase>.sql
// where phase is `pre` (before the deploy: only adds) or `post` (after the
// deploy: removes, validates, tightens).

export type MigrationPhase = 'pre' | 'post';

/** The first line that makes the runner execute a file outside a transaction. */
export const NO_TRANSACTION_MARKER = '-- migration: no-transaction';

const FILE_NAME = /^(\d{14})_([a-z0-9][a-z0-9_]*)\.(pre|post)\.sql$/;
const FOLDER_NAME = /^[a-z][a-z0-9_]*$/;

export interface MigrationSource {
  /** Path relative to the migrations root, for messages. */
  readonly relativePath: string;
  readonly phase: MigrationPhase;
  readonly transactional: boolean;
  readonly sql: string;
}

export interface MigrationFile extends MigrationSource {
  readonly version: string;
  readonly name: string;
  /** Schema folder (or `roles`). */
  readonly folder: string;
  /** SHA-256 of the file bytes; an applied file must never change. */
  readonly checksum: string;
}

/**
 * The only statements a no-transaction file may hold (review SEC-SF1): index
 * builds, drops and rebuilds that use CONCURRENTLY. Only these run without
 * lock_timeout, because they wait for older transactions by design.
 */
const CONCURRENT_INDEX_STATEMENT =
  /^\s*(?:CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b|DROP\s+INDEX\s+CONCURRENTLY\b|REINDEX\s+(?:INDEX|TABLE)\s+CONCURRENTLY\b|REINDEX\s+\(\s*CONCURRENTLY\s*\)\s+(?:INDEX|TABLE)\b)/i;

/** True when the SQL is exactly one concurrent index statement. */
export function isConcurrentIndexStatement(sql: string): boolean {
  const statements = splitStatements(sql);
  return (
    statements.length === 1 &&
    CONCURRENT_INDEX_STATEMENT.test(maskSql(statements[0]!, { maskLiterals: true }))
  );
}

export class MigrationFileError extends Error {
  override readonly name = 'MigrationFileError';
}

export function parseMigrationFileName(
  fileName: string,
): { version: string; name: string; phase: MigrationPhase } | undefined {
  const match = FILE_NAME.exec(fileName);
  if (match === null) return undefined;
  return { version: match[1]!, name: match[2]!, phase: match[3] as MigrationPhase };
}

/** Reads every migration under `root`, checked and in global order. */
export async function loadMigrations(root: string): Promise<MigrationFile[]> {
  const migrations: MigrationFile[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      throw new MigrationFileError(
        `${entry.name}: migrations must sit in a schema folder (db/migrations/<schema>/)`,
      );
    }
    if (!FOLDER_NAME.test(entry.name)) {
      throw new MigrationFileError(`${entry.name}/: folder names are lower-case schema names`);
    }
    for (const file of await readdir(join(root, entry.name), { withFileTypes: true })) {
      const relativePath = `${entry.name}/${file.name}`;
      const parsed = file.isFile() ? parseMigrationFileName(file.name) : undefined;
      if (parsed === undefined) {
        throw new MigrationFileError(
          `${relativePath}: expected <YYYYMMDDHHMMSS>_<name>.<pre|post>.sql`,
        );
      }
      const bytes = await readFile(join(root, entry.name, file.name));
      const sql = bytes.toString('utf8');
      if (splitStatements(sql).length === 0) {
        throw new MigrationFileError(`${relativePath}: the file holds no SQL statement`);
      }
      migrations.push({
        ...parsed,
        folder: entry.name,
        relativePath,
        sql,
        transactional: !sql.trimStart().startsWith(NO_TRANSACTION_MARKER),
        checksum: createHash('sha256').update(bytes).digest('hex'),
      });
    }
  }
  migrations.sort((a, b) => a.version.localeCompare(b.version));
  for (let i = 1; i < migrations.length; i += 1) {
    if (migrations[i]!.version === migrations[i - 1]!.version) {
      throw new MigrationFileError(
        `${migrations[i - 1]!.relativePath} and ${migrations[i]!.relativePath} share the version ` +
          `${migrations[i]!.version}; versions are one global order`,
      );
    }
  }
  return migrations;
}
