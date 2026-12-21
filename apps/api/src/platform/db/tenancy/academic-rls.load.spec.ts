import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { loadMigrations } from '../migrations/migration-files.js';
import { MIGRATIONS_DIR } from '../migrations/paths.js';
import { runMigrations } from '../migrations/runner.js';
import {
  STUDENT_SCOPE_FIXTURE_SQL,
  renderStudentTableTemplate,
} from '../testing/academic-fixtures.js';
import {
  APP_DATABASE,
  execAsSuperuser,
  psqlAsSuperuser,
  startPostgres,
  type StartedPostgres,
} from '../testing/postgres-container.js';

// The Phase 0 academic RLS load test (threat model Q-10, PG-11; database
// design D4, DB-9; Milestone 1 task 8). Heavy: it is not part of the normal
// integration suite or local CI. Run it on purpose with
// `pnpm --filter @ivu/api test:load` (vitest.load.config.ts; needs Docker,
// about 5 minutes, one Testcontainers run at a time on a machine).
//
// It starts its own PostgreSQL container (the pinned docker/postgres image),
// applies every migration, builds the D4 link table and scope view and a
// kind S attempts table from db/templates/student-keyed-table.sql, and loads
// about 2 million attempt-shaped rows: 200 tenants, one large franchise
// with 20,000 linked students, 199 franchises with 100 each, 50 attempts per
// student, plus 1,000 links that closed last year (DM-6). pgbench (inside
// the container) then runs the top franchise and student queries as
// app_api, each transaction setting the context like the transaction
// helper does (D21), and the p95 of every gated query must be under 50 ms.
// The first D4 form (IN (subquery)) is measured too, for the record. Plans
// and numbers are written to apps/api/db/explain/academic-rls-load.md.

const TENANTS = 200;
const LARGE_STUDENTS = 20_000;
const SMALL_STUDENTS = 100;
const STUDENTS = LARGE_STUDENTS + (TENANTS - 1) * SMALL_STUDENTS;
const ATTEMPTS_PER_STUDENT = 50;
/** Students per delivery group (a section-sized exam sitting). */
const DELIVERY_GROUP = 200;
/** The p95 target of Q-10 (02 D4). */
const P95_TARGET_MS = 50;
/** pgbench settings for the gated runs. */
const CLIENTS = 4;
const THREADS = 2;
const SECONDS = 15;
/** The small franchise probed (students 20,301 to 20,400). */
const SMALL_TENANT = 5;
const SMALL_FIRST = LARGE_STUDENTS + (SMALL_TENANT - 2) * SMALL_STUDENTS + 1;

const REPORT = fileURLToPath(
  new URL('../../../../db/explain/academic-rls-load.md', import.meta.url),
);

/** The chosen policy: the D4 fallback (array built once, index condition). */
const CHOSEN_POLICY =
  'student_id = ANY ((SELECT array_agg(s.student_id) FROM app.scope_students s)::uuid[])';
/** The first D4 form, measured for the record. */
const FIRST_D4_POLICY = 'student_id IN (SELECT student_id FROM app.scope_students)';

const SEED_SQL = `
  -- Deterministic fake ids (fixture numbers as UUIDs), readable by app_api
  -- so pgbench can pick random rows.
  CREATE SCHEMA loadtest;
  CREATE FUNCTION loadtest.tenant_uuid(n integer) RETURNS uuid LANGUAGE sql IMMUTABLE
    RETURN ('01900000-0000-7000-8000-' || lpad(to_hex(n), 12, '0'))::uuid;
  CREATE FUNCTION loadtest.student_uuid(n integer) RETURNS uuid LANGUAGE sql IMMUTABLE
    RETURN ('01910000-0000-7000-8000-' || lpad(to_hex(n), 12, '0'))::uuid;
  CREATE FUNCTION loadtest.delivery_uuid(n integer) RETURNS uuid LANGUAGE sql IMMUTABLE
    RETURN ('01920000-0000-7000-8000-' || lpad(to_hex(n), 12, '0'))::uuid;
  CREATE FUNCTION loadtest.tenant_of(k integer) RETURNS integer LANGUAGE sql IMMUTABLE
    RETURN CASE WHEN k <= ${LARGE_STUDENTS} THEN 1
                ELSE 2 + (k - ${LARGE_STUDENTS + 1}) / ${SMALL_STUDENTS} END;
  GRANT USAGE ON SCHEMA loadtest TO app_api;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA loadtest TO app_api;

  -- Attempt-shaped columns (03 §2.12 assessment.attempts) on the template table.
  ALTER TABLE assessment.attempts
    ADD COLUMN delivery_id uuid NOT NULL,
    ADD COLUMN attempt_no integer NOT NULL,
    ADD COLUMN started_at timestamptz NOT NULL,
    ADD COLUMN deadline_at timestamptz NOT NULL,
    ADD COLUMN submitted_at timestamptz;
`;

const LOAD_SQL = `
  INSERT INTO sis.student_tenant_links
  SELECT loadtest.student_uuid(k), loadtest.tenant_uuid(loadtest.tenant_of(k)),
         timestamptz '2026-01-01', NULL
    FROM generate_series(1, ${STUDENTS}) k;
  INSERT INTO sis.student_tenant_links
  SELECT loadtest.student_uuid(k), loadtest.tenant_uuid(2), timestamptz '2025-01-01',
         timestamptz '2025-12-31'
    FROM generate_series(1, 1000) k;
  -- Attempt a of every student, in time order, so ids interleave students
  -- as real traffic does.
  INSERT INTO assessment.attempts (student_id, delivering_tenant_id, status, created_at,
                                   delivery_id, attempt_no, started_at, deadline_at,
                                   submitted_at)
  SELECT loadtest.student_uuid(k), loadtest.tenant_uuid(loadtest.tenant_of(k)), 'submitted',
         t, loadtest.delivery_uuid(((k - 1) / ${DELIVERY_GROUP}) * ${ATTEMPTS_PER_STUDENT} + a),
         1, t, t + interval '2 hours', t + interval '1 hour'
    FROM generate_series(1, ${ATTEMPTS_PER_STUDENT}) a,
         LATERAL (SELECT timestamptz '2026-01-01' + a * interval '1 day' AS t) d,
         generate_series(1, ${STUDENTS}) k;
  CREATE UNIQUE INDEX attempts_delivery_student_idx
    ON assessment.attempts (delivery_id, student_id, attempt_no);
`;
/** VACUUM runs outside a transaction block, one statement per call. */
const VACUUM_SQL = [
  'VACUUM ANALYZE sis.student_tenant_links',
  'VACUUM ANALYZE assessment.attempts',
];

interface Scenario {
  readonly name: string;
  readonly description: string;
  /** Gated: its p95 must be under the target with the chosen policy. */
  readonly gated: boolean;
  /** pgbench `\set` lines. */
  readonly vars: string;
  /** Values for the pgbench variables when recording the plan. */
  readonly sample: Readonly<Record<string, number>>;
  /** Statements that set the context (inside the transaction). */
  readonly context: string;
  /** Optional lookup whose single column `aid` the query uses as `:aid`. */
  readonly prepare?: string;
  readonly query: string;
}

const LARGE_CONTEXT = `SET LOCAL app.tenant_ids = '{01900000-0000-7000-8000-000000000001}';`;
const SMALL_CONTEXT = `SET LOCAL app.tenant_ids = '{01900000-0000-7000-8000-${SMALL_TENANT.toString(16).padStart(12, '0')}}';`;
const SELF_CONTEXT = `SELECT set_config('app.person_id', loadtest.student_uuid(:s)::text, true);`;

const SCENARIOS: readonly Scenario[] = [
  {
    name: 'franchise-large-student',
    description: 'Large franchise (20,000 students): one student’s attempts, newest 50',
    gated: true,
    vars: `\\set s random(1, ${LARGE_STUDENTS})`,
    sample: { s: 77 },
    context: LARGE_CONTEXT,
    query:
      'SELECT * FROM assessment.attempts WHERE student_id = loadtest.student_uuid(:s) ORDER BY id DESC LIMIT 50',
  },
  {
    name: 'franchise-large-delivery',
    description: 'Large franchise: one delivery’s attempts (marking list), first 200',
    gated: true,
    vars: `\\set g random(0, ${LARGE_STUDENTS / DELIVERY_GROUP - 1})\n\\set a random(1, ${ATTEMPTS_PER_STUDENT})`,
    sample: { g: 20, a: 7 },
    context: LARGE_CONTEXT,
    query: `SELECT * FROM assessment.attempts WHERE delivery_id = loadtest.delivery_uuid(:g * ${ATTEMPTS_PER_STUDENT} + :a) ORDER BY student_id, attempt_no LIMIT 200`,
  },
  {
    name: 'franchise-large-attempt',
    description: 'Large franchise: one attempt by id (an id lookup, then the read)',
    gated: true,
    vars: `\\set s random(1, ${LARGE_STUDENTS})`,
    sample: { s: 99 },
    context: LARGE_CONTEXT,
    prepare:
      'SELECT id AS aid FROM assessment.attempts WHERE student_id = loadtest.student_uuid(:s) ORDER BY id LIMIT 1',
    query: "SELECT * FROM assessment.attempts WHERE id = ':aid'",
  },
  {
    name: 'franchise-small-student',
    description: 'Small franchise (100 students): one student’s attempts, newest 50',
    gated: true,
    vars: `\\set s random(${SMALL_FIRST}, ${SMALL_FIRST + SMALL_STUDENTS - 1})`,
    sample: { s: SMALL_FIRST + 7 },
    context: SMALL_CONTEXT,
    query:
      'SELECT * FROM assessment.attempts WHERE student_id = loadtest.student_uuid(:s) ORDER BY id DESC LIMIT 50',
  },
  {
    name: 'franchise-small-delivery',
    description: 'Small franchise: one delivery’s attempts (half the group is another franchise’s)',
    gated: true,
    vars: `\\set a random(1, ${ATTEMPTS_PER_STUDENT})`,
    sample: { a: 7 },
    context: SMALL_CONTEXT,
    query: `SELECT * FROM assessment.attempts WHERE delivery_id = loadtest.delivery_uuid(${Math.floor((SMALL_FIRST - 1) / DELIVERY_GROUP) * ATTEMPTS_PER_STUDENT} + :a) ORDER BY student_id, attempt_no LIMIT 200`,
  },
  {
    name: 'franchise-small-latest',
    description: 'Small franchise: newest 50 attempts, no key (policy only)',
    gated: true,
    vars: '',
    sample: {},
    context: SMALL_CONTEXT,
    query: 'SELECT * FROM assessment.attempts ORDER BY id DESC LIMIT 50',
  },
  {
    name: 'student-own',
    description: 'Student (self scope): own attempts with the explicit filter, newest 50',
    gated: true,
    vars: `\\set s random(1, ${STUDENTS})`,
    sample: { s: 77 },
    context: SELF_CONTEXT,
    query:
      'SELECT * FROM assessment.attempts WHERE student_id = loadtest.student_uuid(:s) ORDER BY id DESC LIMIT 50',
  },
  {
    name: 'student-own-policy-only',
    description: 'Student (self scope): own attempts, no filter (policy only), newest 50',
    gated: true,
    vars: `\\set s random(1, ${STUDENTS})`,
    sample: { s: 77 },
    context: SELF_CONTEXT,
    query: 'SELECT * FROM assessment.attempts ORDER BY id DESC LIMIT 50',
  },
  {
    name: 'franchise-large-latest',
    description:
      'Large franchise: newest 50 attempts, no key (policy only; not a supported query shape)',
    gated: false,
    vars: '',
    sample: {},
    context: LARGE_CONTEXT,
    query: 'SELECT * FROM assessment.attempts ORDER BY id DESC LIMIT 50',
  },
];

interface Latency {
  readonly transactions: number;
  readonly failed: boolean;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
  readonly tps: number;
  /** pgbench's error output when it failed. */
  readonly error: string;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

function substitute(text: string, values: Readonly<Record<string, number | string>>): string {
  return text.replace(/:([a-z]+)/g, (match, name: string) =>
    name in values ? String(values[name]) : match,
  );
}

function ms(value: number): string {
  return Number.isNaN(value) ? 'n/a' : value.toFixed(1);
}

describe('academic RLS load test (Q-10, 02 D4)', () => {
  let postgres: StartedPostgres;
  let migrator: pg.Client;
  let api: pg.Client;
  let loginPassword: string;
  const report: string[] = [];

  beforeAll(async () => {
    postgres = await startPostgres();
    loginPassword = `test-only-${randomBytes(16).toString('hex')}`;
    migrator = new pg.Client({
      host: postgres.host,
      port: postgres.port,
      database: APP_DATABASE,
      user: 'app_migrator',
      password: postgres.migratorPassword,
    });
    await migrator.connect();
    await runMigrations({
      client: migrator,
      migrations: await loadMigrations(MIGRATIONS_DIR),
      phase: 'all',
    });
    await migrator.query(`ALTER ROLE app_api PASSWORD '${loginPassword}'`);
    await migrator.query(STUDENT_SCOPE_FIXTURE_SQL);
    await migrator.query('CREATE SCHEMA assessment; GRANT USAGE ON SCHEMA assessment TO app_api');
    await migrator.query(await renderStudentTableTemplate('assessment', 'attempts', 'agent_runs'));
    await migrator.query(SEED_SQL);
    // The bulk load runs as the superuser over the container's socket: no
    // statement timeout, and RLS does not apply to the load itself.
    await psqlAsSuperuser(postgres.container, APP_DATABASE, LOAD_SQL);
    for (const statement of VACUUM_SQL) {
      await psqlAsSuperuser(postgres.container, APP_DATABASE, statement);
    }
    api = new pg.Client({
      host: postgres.host,
      port: postgres.port,
      database: APP_DATABASE,
      user: 'app_api',
      password: loginPassword,
    });
    await api.connect();
  }, 1_800_000);

  afterAll(async () => {
    // Ryuk is off: stop the container even when a client fails to close.
    try {
      await api?.end();
      await migrator?.end();
    } finally {
      await postgres?.container.stop();
    }
  });

  async function setPolicy(using: string): Promise<void> {
    await migrator.query(`
      DROP POLICY academic_select ON assessment.attempts;
      CREATE POLICY academic_select ON assessment.attempts FOR SELECT TO app_api USING (${using});`);
  }

  /**
   * Rows the scenario returns with its sample values, as app_api. A gated
   * query must return rows: an empty scope (a broken context or fixture)
   * would otherwise pass fast and prove nothing.
   */
  async function rowsReturned(scenario: Scenario): Promise<number> {
    const result = await plan(scenario, false, true);
    return Number(result);
  }

  /** The plan of one scenario with its sample values, as app_api. */
  async function plan(scenario: Scenario, analyze: boolean, countRows = false): Promise<string> {
    await api.query('BEGIN');
    try {
      const values: Record<string, number | string> = { ...scenario.sample };
      await api.query(substitute(scenario.context, values));
      if (scenario.prepare !== undefined) {
        const { rows } = await api.query<{ aid: string }>(substitute(scenario.prepare, values));
        values.aid = rows[0]!.aid;
      }
      if (countRows) {
        const result = await api.query(substitute(scenario.query, values));
        return String(result.rowCount ?? 0);
      }
      const options = analyze ? 'ANALYZE, COSTS OFF, TIMING OFF, BUFFERS OFF' : 'COSTS OFF';
      const { rows } = await api.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN (${options}) ${substitute(scenario.query, values)}`,
      );
      return rows.map((row) => row['QUERY PLAN']).join('\n');
    } finally {
      await api.query('ROLLBACK');
    }
  }

  /** Runs one scenario through pgbench and returns its latencies. */
  async function bench(scenario: Scenario, run: string): Promise<Latency> {
    const script = [
      scenario.vars,
      'BEGIN;',
      scenario.context,
      scenario.prepare === undefined ? '' : `${scenario.prepare} \\gset`,
      `${scenario.query};`,
      'COMMIT;',
    ]
      .filter((line) => line !== '')
      .join('\n');
    // Flat files in /tmp: a directory copied in belongs to root, and
    // pgbench runs as postgres and must write its log.
    const base = `/tmp/pgbench-${run}-${scenario.name}`;
    await postgres.container.copyContentToContainer([
      { content: `${script}\n`, target: `${base}.sql`, mode: 0o644 },
    ]);
    const timing =
      run === 'chosen'
        ? ['-c', String(CLIENTS), '-j', String(THREADS), '-T', String(SECONDS)]
        : ['-c', '1', '-j', '1', '-t', '3'];
    const result = await postgres.container.exec(
      [
        'pgbench',
        '-n',
        ...timing,
        '-f',
        `${base}.sql`,
        '-l',
        `--log-prefix=${base}-log`,
        '-h',
        '127.0.0.1',
        '-U',
        'app_api',
        APP_DATABASE,
      ],
      { user: 'postgres', env: { PGPASSWORD: loginPassword } },
    );
    const logs = await execAsSuperuser(postgres.container, [
      'sh',
      '-c',
      `cat ${base}-log* 2>/dev/null || true`,
    ]);
    // Per-transaction log: client, transaction, latency (µs), script, epoch, µs.
    const latencies = logs
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter((fields) => fields.length >= 6)
      .map((fields) => Number(fields[2]) / 1000)
      .sort((a, b) => a - b);
    const tps = /tps = ([\d.]+)/.exec(result.stdout)?.[1];
    return {
      transactions: latencies.length,
      failed: result.exitCode !== 0,
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
      max: latencies.at(-1) ?? Number.NaN,
      tps: tps === undefined ? Number.NaN : Number(tps),
      error: result.exitCode === 0 ? '' : result.stderr.trim().split('\n').slice(-3).join(' | '),
    };
  }

  it('keeps the p95 of every top franchise and student query under 50 ms with the chosen policy', async () => {
    const version = (await migrator.query<{ v: string }>('SELECT version() AS v')).rows[0]!.v;
    const counts = (
      await migrator.query<{ attempts: number }>(
        `SELECT reltuples::int AS attempts FROM pg_catalog.pg_class
          WHERE oid = 'assessment.attempts'::regclass`,
      )
    ).rows[0]!;
    report.push(
      '# Academic RLS load test (Q-10): plans and results',
      '',
      'Generated by `pnpm --filter @ivu/api test:load`',
      '(`src/platform/db/tenancy/academic-rls.load.spec.ts`; Milestone 1 task 8; database design D4,',
      'DB-9; threat model Q-10, PG-11). Do not edit by hand: run the test again, then format the file',
      'with Prettier. Numbers depend on the machine; the plans do not.',
      '',
      `- **Run on:** ${new Date().toLocaleDateString('en-CA')}, ${version.split(',')[0]}, in the pinned Testcontainers image, as \`app_api\`.`,
      `- **Fixture:** ${TENANTS} tenants; tenant 1 is a large franchise with ${LARGE_STUDENTS.toLocaleString('en-US')} linked students, the other ${TENANTS - 1} have ${SMALL_STUDENTS} each (${STUDENTS.toLocaleString('en-US')} students); 1,000 links closed last year; ${ATTEMPTS_PER_STUDENT} attempts per student, about ${counts.attempts.toLocaleString('en-US')} attempt rows; deliveries of ${DELIVERY_GROUP} students.`,
      `- **Load:** pgbench, ${CLIENTS} clients, ${THREADS} threads, ${SECONDS} s per query; each transaction sets the context (\`SET LOCAL\` / \`set_config(..., true)\`, as the transaction helper does) and runs one query. Latency is per transaction. The first D4 form ran 3 transactions per query, one client.`,
      `- **Chosen policy (D4 fallback):** \`${CHOSEN_POLICY}\``,
      `- **First D4 form (for the record):** \`${FIRST_D4_POLICY}\``,
      '',
    );

    const results: { scenario: Scenario; chosen: Latency; first?: Latency }[] = [];
    const plans: { scenario: Scenario; chosen: string; first: string }[] = [];
    for (const scenario of SCENARIOS) {
      const chosenPlan = await plan(scenario, false);
      // Warm the cache once, so the first transactions do not measure disk.
      await plan(scenario, true);
      plans.push({ scenario, chosen: chosenPlan, first: '' });
      results.push({ scenario, chosen: await bench(scenario, 'chosen') });
    }

    await setPolicy(FIRST_D4_POLICY);
    try {
      for (const [index, scenario] of SCENARIOS.entries()) {
        plans[index] = { ...plans[index]!, first: await plan(scenario, false) };
        results[index] = { ...results[index]!, first: await bench(scenario, 'first') };
      }
    } finally {
      await setPolicy(CHOSEN_POLICY);
    }

    report.push('## Results (ms per transaction)', '');
    for (const { scenario, chosen, first } of results) {
      report.push(
        `- **${scenario.name}** (${scenario.gated ? 'gated' : 'recorded, not gated'}): ${scenario.description}.`,
        `  Chosen policy: p50 ${ms(chosen.p50)}, p95 ${ms(chosen.p95)}, p99 ${ms(chosen.p99)}, max ${ms(chosen.max)}, ${chosen.transactions} transactions, ${ms(chosen.tps)} tps${chosen.failed ? ', **pgbench failed**' : ''}.`,
        `  First D4 form: p50 ${ms(first?.p50 ?? Number.NaN)}, max ${ms(first?.max ?? Number.NaN)} (${first?.transactions ?? 0} transactions${first?.failed === true ? `, **failed or timed out**: ${first.error}` : ''}).`,
      );
    }
    report.push('', '## Plans (`EXPLAIN (COSTS OFF)`, sample values)', '');
    for (const { scenario, chosen, first } of plans) {
      report.push(
        `### ${scenario.name}`,
        '',
        `${scenario.description}.`,
        '',
        '```sql',
        substitute(scenario.query, scenario.sample),
        '```',
        '',
        'Chosen policy:',
        '',
        '```text',
        chosen,
        '```',
        '',
        'First D4 form:',
        '',
        '```text',
        first,
        '```',
        '',
      );
    }
    await writeFile(REPORT, `${report.join('\n').trimEnd()}\n`);
    console.info(report.join('\n'));

    for (const { scenario } of results.filter((result) => result.scenario.gated)) {
      expect(await rowsReturned(scenario), scenario.name).toBeGreaterThan(0);
    }
    for (const { scenario, chosen } of results.filter((result) => result.scenario.gated)) {
      expect(chosen.error, scenario.name).toBe('');
      expect(chosen.failed, scenario.name).toBe(false);
      expect(chosen.transactions, scenario.name).toBeGreaterThan(0);
      expect(chosen.p95, scenario.name).toBeLessThan(P95_TARGET_MS);
    }
    for (const { scenario, chosen } of plans.filter((entry) => entry.scenario.gated)) {
      // The fallback's plan shape: attempts through an index, never a full
      // scan or a hashed SubPlan per row.
      expect(chosen, scenario.name).not.toMatch(/Seq Scan on attempts|hashed SubPlan/);
    }
  });
});
