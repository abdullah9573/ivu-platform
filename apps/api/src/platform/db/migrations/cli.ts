import { parseArgs } from 'node:util';
import pg from 'pg';
import { exitOnConfigError, parseMigratorConfig } from '../../config/config.js';
import { runDatabaseChecks } from '../checks/database-checks.js';
import { loadMigrations } from './migration-files.js';
import { maintainOutbox } from './maintenance.js';
import { checkMigrationSafety } from './migration-safety.js';
import { MIGRATIONS_DIR } from './paths.js';
import { runMigrations, type RunPhase } from './runner.js';

// Migration command (database design D20). Build first, then:
//   pnpm --filter @ivu/api db:migrate --phase pre    before the deploy
//   pnpm --filter @ivu/api db:migrate --phase post   after the deploy
//   pnpm --filter @ivu/api db:migrate --phase all    fresh local database
// Reads MIGRATOR_DATABASE_URL from /.env.migrator (app_migrator only; the API
// never reads it). After the run it applies the database checks and exits
// non-zero on any finding.

const PHASES: readonly RunPhase[] = ['pre', 'post', 'all'];

function write(stream: NodeJS.WriteStream, message: string): void {
  stream.write(`${message}\n`);
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { phase: { type: 'string' } }, strict: true });
  const phase = values.phase as RunPhase | undefined;
  if (phase === undefined || !PHASES.includes(phase)) {
    write(process.stderr, 'Usage: db:migrate --phase <pre|post|all>');
    return 2;
  }

  let config;
  try {
    config = parseMigratorConfig(process.env);
  } catch (error) {
    exitOnConfigError(error);
  }

  const migrations = await loadMigrations(MIGRATIONS_DIR);
  const findings = migrations.flatMap((migration) => checkMigrationSafety(migration));
  if (findings.length > 0) {
    for (const finding of findings) {
      write(process.stderr, `${finding.file}: ${finding.rule}: ${finding.message}`);
    }
    return 1;
  }

  const client = new pg.Client({
    connectionString: config.MIGRATOR_DATABASE_URL,
    application_name: 'ivu-migrations',
  });
  await client.connect();
  try {
    const result = await runMigrations({
      client,
      migrations,
      phase,
      logger: {
        info: (message) => write(process.stdout, message),
        warn: (message) => write(process.stderr, message),
      },
    });
    write(process.stdout, `${result.applied.length} migration(s) applied (phase ${phase}).`);
    // Keep outbox partitions ahead, so a local database never runs out of
    // them (task 10, Q5). Only once the post phase created the functions.
    if (phase !== 'pre') {
      const outbox = await maintainOutbox(client);
      if (outbox.lockBusy) {
        write(
          process.stderr,
          `outbox maintenance skipped ${outbox.skipped} partition(s) on busy locks; run db:maintain later`,
        );
      }
    }
    // The database must still follow the role, RLS and grant rules after
    // every phase (D3, D17); a finding fails the deploy step.
    // The full checks run after every phase. A table that this release drops
    // in its post phase is marked `dropping` in the manifest (D20).
    const violations = await runDatabaseChecks(client, { phase });
    for (const finding of violations) {
      write(process.stderr, `${finding.check}: ${finding.subject}: ${finding.message}`);
    }
    if (violations.length > 0) {
      write(process.stderr, `${violations.length} database check finding(s); see above.`);
      return 1;
    }
    write(process.stdout, 'Database checks passed.');
    return 0;
  } finally {
    await client.end();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    write(
      process.stderr,
      error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    );
    process.exitCode = 1;
  },
);
