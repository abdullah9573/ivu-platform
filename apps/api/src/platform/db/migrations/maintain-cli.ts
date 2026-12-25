import pg from 'pg';
import { exitOnConfigError, parseMigratorConfig } from '../../config/config.js';
import { findChildPartitionGrants, findPartitionShortfall } from '../checks/database-checks.js';
import { maintainOutbox } from './maintenance.js';

// Owner-run partition maintenance (database design D10; decision log
// 2026-12-18 "partition maintenance runner", 2026-12-19). Build first, then:
//   pnpm --filter @ivu/api db:maintain
// Runs as the table owner, like db:migrate (MIGRATOR_DATABASE_URL from
// /.env.migrator; no app login can create or drop partitions):
//   audit.maintain_partitions()            audit partitions ahead and guarded
//   core.maintain_outbox('3 days')         outbox partitions ahead and guarded,
//                                          then published ones older than 3 days
//                                          dropped one per transaction (maintenance.ts)
//   notifications.maintain_partitions()    email delivery partitions ahead
//                                          (Milestone 1 task 7)
//   ai.maintain_partitions()               agent-run partitions ahead and guarded
//                                          (Milestone 2 task 17)
// then the partition checks (PG-7, D10). Locally run it at least weekly; in
// AWS pg_cron runs the same functions as the owner (Milestone 1 task 10).

function write(stream: NodeJS.WriteStream, message: string): void {
  stream.write(`${message}\n`);
}

async function main(): Promise<number> {
  let config;
  try {
    config = parseMigratorConfig(process.env);
  } catch (error) {
    exitOnConfigError(error);
  }
  const client = new pg.Client({
    connectionString: config.MIGRATOR_DATABASE_URL,
    application_name: 'ivu-maintenance',
  });
  await client.connect();
  try {
    const audit = await client.query<{ guarded: number }>(
      'SELECT audit.maintain_partitions() AS guarded',
    );
    const outbox = await maintainOutbox(client);
    await client.query('SELECT notifications.maintain_partitions()');
    const aiRuns = await client.query<{ guarded: number }>(
      'SELECT ai.maintain_partitions() AS guarded',
    );
    write(
      process.stdout,
      `audit partitions guarded: ${audit.rows[0]?.guarded ?? 0}; agent-run partitions guarded: ${aiRuns.rows[0]?.guarded ?? 0}; outbox partitions dropped: ${outbox.dropped}, skipped (busy locks): ${outbox.skipped}`,
    );
    if (outbox.lockBusy) {
      write(process.stderr, 'an outbox lock was busy; the rest is done on the next run');
    }
    const findings = [
      ...(await findChildPartitionGrants(client)),
      ...(await findPartitionShortfall(client)),
    ];
    for (const finding of findings) {
      write(process.stderr, `${finding.check}: ${finding.subject}: ${finding.message}`);
    }
    return findings.length > 0 ? 1 : 0;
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
