import { createHash } from 'node:crypto';
import type pg from 'pg';
import { loadMigrations } from './migration-files.js';
import { MIGRATIONS_DIR } from './paths.js';
import { connect } from '../testing/test-database.js';
import type { MigrationFile, MigrationPhase } from './migration-files.js';
import { MigrationRunError, runMigrations } from './runner.js';

// The runner against PostgreSQL (D20): history and checksums, the pre/post
// split, and lock_timeout with retry. Runs in an empty scratch database.

function migration(
  version: string,
  phase: MigrationPhase,
  sql: string,
  transactional = true,
): MigrationFile {
  return {
    version,
    name: `fixture_${version}`,
    folder: 'fixture',
    relativePath: `fixture/${version}_fixture.${phase}.sql`,
    phase,
    transactional,
    sql,
    checksum: createHash('sha256').update(sql).digest('hex'),
  };
}

const CREATE_T = migration('20260101000001', 'pre', 'CREATE TABLE fixture.t (id int);');
const ADD_COLUMN = migration(
  '20260101000002',
  'pre',
  'ALTER TABLE fixture.t ADD COLUMN note text;',
);
const DROP_COLUMN = migration('20260101000003', 'post', 'ALTER TABLE fixture.t DROP COLUMN note;');
const LATER_PRE = migration('20260101000004', 'pre', 'CREATE TABLE fixture.u (id int);');

describe('runMigrations (D20)', () => {
  let migrator: pg.Client;

  beforeAll(async () => {
    migrator = await connect('app_migrator', 'scratch_empty');
  });

  beforeEach(async () => {
    await migrator.query('DROP SCHEMA IF EXISTS schema_migrations, fixture CASCADE');
    await migrator.query('CREATE SCHEMA fixture');
  });

  afterAll(async () => {
    await migrator.end();
  });

  async function applied(): Promise<string[]> {
    const { rows } = await migrator.query<{ version: string }>(
      'SELECT version FROM schema_migrations.applied ORDER BY version',
    );
    return rows.map((row) => row.version);
  }

  it('applies pending files in order once, and a second run is a no-op', async () => {
    const files = [CREATE_T, ADD_COLUMN, DROP_COLUMN];

    const first = await runMigrations({ client: migrator, migrations: files, phase: 'all' });
    const second = await runMigrations({ client: migrator, migrations: files, phase: 'all' });

    expect(first.applied).toHaveLength(3);
    expect(second.applied).toEqual([]);
    expect(await applied()).toEqual(files.map((file) => file.version));
  });

  it('runs pre-deploy files before the deploy and post-deploy files after it', async () => {
    const files = [CREATE_T, ADD_COLUMN, DROP_COLUMN, LATER_PRE];

    const pre = await runMigrations({ client: migrator, migrations: files, phase: 'pre' });
    expect(pre.applied).toEqual([CREATE_T, ADD_COLUMN, LATER_PRE].map((f) => f.relativePath));

    const post = await runMigrations({ client: migrator, migrations: files, phase: 'post' });
    expect(post.applied).toEqual([DROP_COLUMN.relativePath]);
  });

  it('refuses a post-deploy file while an earlier pre-deploy file is pending', async () => {
    await expect(
      runMigrations({ client: migrator, migrations: [CREATE_T, DROP_COLUMN], phase: 'post' }),
    ).rejects.toThrow(/cannot run before the earlier pre-deploy migration/);
  });

  it('refuses to continue when an applied file changed or disappeared', async () => {
    await runMigrations({ client: migrator, migrations: [CREATE_T], phase: 'all' });

    const changed = { ...CREATE_T, checksum: 'f'.repeat(64) };
    await expect(
      runMigrations({ client: migrator, migrations: [changed], phase: 'all' }),
    ).rejects.toThrow(/was changed after it ran/);
    await expect(runMigrations({ client: migrator, migrations: [], phase: 'all' })).rejects.toThrow(
      /missing from the repository/,
    );
  });

  it('rolls a failed file back completely and records nothing', async () => {
    const broken = migration(
      '20260101000005',
      'pre',
      'CREATE TABLE fixture.half (id int); SELECT 1 / 0;',
    );

    await expect(
      runMigrations({ client: migrator, migrations: [broken], phase: 'all' }),
    ).rejects.toThrow(MigrationRunError);
    const { rows } = await migrator.query("SELECT to_regclass('fixture.half') AS t");
    expect(rows[0]).toEqual({ t: null });
    expect(await applied()).toEqual([]);
  });

  it('retries with backoff when the lock is not granted in time, then succeeds', async () => {
    await runMigrations({ client: migrator, migrations: [CREATE_T], phase: 'all' });
    const blocker = await connect('app_migrator', 'scratch_empty');
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE fixture.t IN ACCESS EXCLUSIVE MODE');
    const delays: number[] = [];
    const warnings: string[] = [];

    try {
      const result = await runMigrations({
        client: migrator,
        migrations: [CREATE_T, ADD_COLUMN],
        phase: 'all',
        lockTimeoutMs: 200,
        backoffBaseMs: 10,
        logger: { info: () => undefined, warn: (message) => warnings.push(message) },
        sleep: async (ms) => {
          delays.push(ms);
          // The other transaction ends after the second failed attempt.
          if (delays.length === 2) await blocker.query('COMMIT');
        },
      });

      expect(result.applied).toEqual([ADD_COLUMN.relativePath]);
      expect(delays).toEqual([10, 20]);
      expect(warnings[0]).toMatch(/lock not granted within 200 ms \(attempt 1 of 5\)/);
    } finally {
      await blocker.end();
    }
  });

  it('gives up after the last attempt so the deploy aborts instead of blocking users', async () => {
    await runMigrations({ client: migrator, migrations: [CREATE_T], phase: 'all' });
    const blocker = await connect('app_migrator', 'scratch_empty');
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE fixture.t IN ACCESS EXCLUSIVE MODE');

    try {
      await expect(
        runMigrations({
          client: migrator,
          migrations: [CREATE_T, ADD_COLUMN],
          phase: 'all',
          lockTimeoutMs: 100,
          maxAttempts: 3,
          sleep: async () => undefined,
        }),
      ).rejects.toThrow(/failed after 3 attempts: canceling statement due to lock timeout/);
      expect(await applied()).toEqual([CREATE_T.version]);
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
    }
  });

  it('runs a no-transaction file (CREATE INDEX CONCURRENTLY)', async () => {
    const index = migration(
      '20260101000006',
      'pre',
      '-- migration: no-transaction\nCREATE INDEX CONCURRENTLY t_id_idx ON fixture.t (id);',
      false,
    );

    await runMigrations({ client: migrator, migrations: [CREATE_T, index], phase: 'all' });

    const { rows } = await migrator.query("SELECT to_regclass('fixture.t_id_idx') AS i");
    expect(rows[0]).toEqual({ i: 'fixture.t_id_idx' });
  });

  it('never retries a no-transaction file and leaves it unrecorded when it fails', async () => {
    await runMigrations({ client: migrator, migrations: [CREATE_T], phase: 'all' });
    const index = migration(
      '20260101000007',
      'pre',
      '-- migration: no-transaction\nCREATE INDEX CONCURRENTLY t_blocked_idx ON fixture.t (id);',
      false,
    );
    // An open writing transaction makes CREATE INDEX CONCURRENTLY wait.
    const blocker = await connect('app_migrator', 'scratch_empty');
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE fixture.t IN ROW EXCLUSIVE MODE');
    const delays: number[] = [];

    try {
      await expect(
        runMigrations({
          client: migrator,
          migrations: [CREATE_T, index],
          phase: 'all',
          // A lock timeout would make a transactional file retry; a
          // no-transaction file ignores it and ends on the statement timeout.
          lockTimeoutMs: 100,
          statementTimeoutMs: 1_000,
          sleep: async (ms) => {
            delays.push(ms);
          },
        }),
      ).rejects.toThrow(
        /20260101000007_fixture\.pre\.sql failed: canceling statement due to statement timeout/,
      );
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
    }

    expect(delays).toEqual([]);
    expect(await applied()).toEqual([CREATE_T.version]);
    const { rows } = await migrator.query<{ valid: boolean }>(
      "SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = 'fixture.t_blocked_idx'::regclass",
    );
    expect(rows).toEqual([{ valid: false }]);
  });

  it('keeps lock_timeout for a no-transaction file that is not a concurrent index statement', async () => {
    await runMigrations({ client: migrator, migrations: [CREATE_T], phase: 'all' });
    // The safety check refuses this file; the runner still defends itself.
    const alter = migration(
      '20260101000009',
      'pre',
      '-- migration: no-transaction\nALTER TABLE fixture.t ADD COLUMN extra int;',
      false,
    );
    const blocker = await connect('app_migrator', 'scratch_empty');
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE fixture.t IN ACCESS EXCLUSIVE MODE');
    const delays: number[] = [];

    try {
      await expect(
        runMigrations({
          client: migrator,
          migrations: [CREATE_T, alter],
          phase: 'all',
          lockTimeoutMs: 100,
          statementTimeoutMs: 10_000,
          sleep: async (ms) => {
            delays.push(ms);
          },
        }),
      ).rejects.toThrow(/failed: canceling statement due to lock timeout/);
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
    }
    expect(delays).toEqual([]);
    expect(await applied()).toEqual([CREATE_T.version]);
  });

  it('refuses to record a no-transaction file while an invalid index exists', async () => {
    await runMigrations({ client: migrator, migrations: [CREATE_T], phase: 'all' });
    // Leave an INVALID index behind, as a failed concurrent build does.
    const blocker = await connect('app_migrator', 'scratch_empty');
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE fixture.t IN ROW EXCLUSIVE MODE');
    await migrator.query("SET statement_timeout = '300ms'");
    await expect(
      migrator.query('CREATE INDEX CONCURRENTLY t_left_idx ON fixture.t (id)'),
    ).rejects.toThrow();
    await migrator.query('RESET statement_timeout');
    await blocker.query('ROLLBACK');
    await blocker.end();
    const next = migration(
      '20260101000008',
      'pre',
      '-- migration: no-transaction\nCREATE INDEX CONCURRENTLY t_other_idx ON fixture.t (id);',
      false,
    );

    await expect(
      runMigrations({ client: migrator, migrations: [CREATE_T, next], phase: 'all' }),
    ).rejects.toThrow(/invalid index fixture\.t_left_idx/);
    expect(await applied()).toEqual([CREATE_T.version]);
  });

  it('gives up waiting when another migration run holds the runner lock', async () => {
    const other = await connect('app_migrator', 'scratch_empty');
    await other.query("SELECT pg_advisory_lock(hashtextextended('ivu.schema_migrations', 0))");
    const delays: number[] = [];

    try {
      await expect(
        runMigrations({
          client: migrator,
          migrations: [CREATE_T],
          phase: 'all',
          runnerLockAttempts: 3,
          sleep: async (ms) => {
            delays.push(ms);
          },
        }),
      ).rejects.toThrow(/another migration run holds the lock/);
      expect(delays).toHaveLength(2);
    } finally {
      await other.end();
    }
  });

  it('refuses an existing login role that is a member of another role (D17)', async () => {
    const [loginRoles] = (await loadMigrations(MIGRATIONS_DIR)).filter(
      (file) => file.folder === 'roles',
    );
    const group = `fixture_group_${process.pid}`;
    await migrator.query(`CREATE ROLE ${group} NOLOGIN`);
    await migrator.query(`GRANT ${group} TO app_worker`);

    try {
      await expect(
        runMigrations({ client: migrator, migrations: [loginRoles!], phase: 'all' }),
      ).rejects.toThrow(
        /login role app_worker already exists with unsafe attributes or memberships/,
      );
    } finally {
      await migrator.query(`REVOKE ${group} FROM app_worker`);
      await migrator.query(`DROP ROLE ${group}`);
    }
  });

  it('accepts an existing login role whose only membership is rds_iam (Aurora IAM login)', async () => {
    const [loginRoles] = (await loadMigrations(MIGRATIONS_DIR)).filter(
      (file) => file.folder === 'roles',
    );
    // A stand-in for Aurora's rds_iam role, which local PostgreSQL lacks.
    await migrator.query('CREATE ROLE rds_iam NOLOGIN');
    await migrator.query('GRANT rds_iam TO app_worker');

    try {
      await expect(
        runMigrations({ client: migrator, migrations: [loginRoles!], phase: 'all' }),
      ).resolves.toEqual({ applied: [loginRoles!.relativePath] });
    } finally {
      await migrator.query('REVOKE rds_iam FROM app_worker');
      await migrator.query('DROP ROLE rds_iam');
    }
  });

  it('refuses to run as any role other than app_migrator (D17)', async () => {
    const client = await connect('app_api', 'scratch_empty');
    try {
      await expect(runMigrations({ client, migrations: [CREATE_T], phase: 'all' })).rejects.toThrow(
        /only as app_migrator/,
      );
    } finally {
      await client.end();
    }
  });
});
