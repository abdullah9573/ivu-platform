import { parseArgs } from 'node:util';
import pg from 'pg';
import { exitOnConfigError, parseRefdataSyncConfig } from '../config/config.js';
import { loadRefdata, RefdataFileError, RefdataFixturesRefusedError } from './refdata-files.js';
import { formatRefdataPlan } from './refdata-plan-format.js';
import { applyRefdata, RefdataRefusedError } from './refdata-sync.js';
import {
  connectionUrlProblem,
  fixturesTargetProblem,
  refdataTargetProblem,
} from './refdata-target.js';

// Reference-data command (Milestone 1 task 1; database design D2, D23;
// owner decision 2026-12-19 on Q-13; fix round 1, S3). Build first, then:
//
//   refdata:apply --check        validate the files only (no database); prints
//                                each sensitive file's data hash for its
//                                approver record
//   refdata:apply                plan only (the default): print the difference,
//                                write nothing
//   refdata:apply --apply        write; deploys run it after db:migrate. Any
//                                host but this machine also needs
//                                --target <database>@<host> equal to the URL
//   --fixtures                   add the fake test rows of refdata/fixtures/;
//                                refused unless NODE_ENV is development or test
//
// (pnpm --filter @ivu/api refdata:apply -- <flags>.) Reads NODE_ENV and
// REFDATA_SYNC_DATABASE_URL from /.env.refdata-sync (app_refdata_sync only;
// the API and the worker never read it). The deploy pipeline (task 10) also
// checks that the files' checksum equals main's at the deployed commit.
// Exit codes: 0 done, 1 refused or failed, 2 usage.

function write(stream: NodeJS.WriteStream, message: string): void {
  stream.write(`${message}\n`);
}

/** Plans or applies the loaded files on the configured database; returns the exit code. */
async function syncTo(
  config: ReturnType<typeof parseRefdataSyncConfig>,
  loaded: Awaited<ReturnType<typeof loadRefdata>>,
  values: { readonly apply?: boolean; readonly target?: string; readonly fixtures?: boolean },
): Promise<number> {
  const apply = values.apply === true;
  const url = config.REFDATA_SYNC_DATABASE_URL;
  const problem =
    // The fake rows go only to a database on this machine (R2-S2).
    (values.fixtures === true ? fixturesTargetProblem(url, values.target) : undefined) ??
    (apply ? refdataTargetProblem(url, values.target, config.NODE_ENV) : connectionUrlProblem(url));
  if (problem !== undefined) {
    write(process.stderr, `Refused: ${problem}.`);
    return 1;
  }
  const pool = new pg.Pool({
    connectionString: config.REFDATA_SYNC_DATABASE_URL,
    application_name: 'ivu-refdata-sync',
    max: 2,
  });
  try {
    const result = await applyRefdata(pool, loaded, { dryRun: !apply });
    write(process.stdout, formatRefdataPlan(result.plan));
    write(
      process.stdout,
      apply ? `Applied: run ${result.runId}.` : 'Plan only: nothing was written (use --apply).',
    );
    return 0;
  } catch (error) {
    if (error instanceof RefdataRefusedError) {
      write(process.stderr, formatRefdataPlan(error.plan));
      write(process.stderr, 'Refused: nothing was written.');
      return 1;
    }
    throw error;
  } finally {
    await pool.end();
  }
}

async function main(): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        check: { type: 'boolean' },
        apply: { type: 'boolean' },
        target: { type: 'string' },
        fixtures: { type: 'boolean' },
      },
      strict: true,
    }));
  } catch (error) {
    write(process.stderr, error instanceof Error ? error.message : String(error));
    write(
      process.stderr,
      'Usage: refdata:apply [--check | --apply [--target <db>@<host>]] [--fixtures]',
    );
    return 2;
  }

  // --check reads no database and writes nothing, so it needs no settings;
  // it validates the fixture files as a test run would.
  let config;
  if (values.check !== true) {
    try {
      config = parseRefdataSyncConfig(process.env);
    } catch (error) {
      exitOnConfigError(error);
    }
  }

  let loaded;
  try {
    loaded = await loadRefdata(
      values.fixtures === true ? { fixtures: { nodeEnv: config?.NODE_ENV ?? 'test' } } : {},
    );
  } catch (error) {
    if (error instanceof RefdataFileError || error instanceof RefdataFixturesRefusedError) {
      write(process.stderr, error.message);
      return 1;
    }
    throw error;
  }
  if (values.check) {
    for (const status of loaded.approvals) {
      write(
        process.stdout,
        `${status.file}: data ${status.dataSha256}, covered by approval ${status.latest.id} (pull request #${status.latest.pullRequest}, approver ${status.latest.approver})`,
      );
    }
    write(process.stdout, `Reference data is valid; checksum ${loaded.checksum}.`);
    return 0;
  }

  if (config === undefined) return 2;
  return syncTo(config, loaded, values);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // Reference data holds no personal data or secrets, so a database
    // message (which may echo a row value) is safe to print here.
    const code = (error as { code?: unknown }).code;
    write(
      process.stderr,
      error instanceof Error
        ? `${error.name}${typeof code === 'string' ? ` (${code})` : ''}: ${error.message}`
        : String(error),
    );
    process.exitCode = 1;
  },
);
