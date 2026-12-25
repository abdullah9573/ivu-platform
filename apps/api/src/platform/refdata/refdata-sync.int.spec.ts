import { execFileSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { CrossModuleGuard } from '../db/guard/cross-module-guard.js';
import { LOGIN_ROLES, MIGRATOR_ROLE } from '../db/roles.js';
import { connect, createTestClients } from '../db/testing/test-database.js';
import { HQ_TENANT_ID } from '../db/hq-tenant.js';
import {
  approvedDataHash,
  loadRefdata,
  readRefdataFiles,
  REFDATA_FIXTURES_DIR,
  validateRefdata,
  type LoadedRefdata,
  type RawRefdataFiles,
} from './refdata-files.js';
import { REFDATA_FILES, type RefdataFileName } from './refdata-schemas.js';
import { applyRefdata, planRefdata, RefdataRefusedError } from './refdata-sync.js';
import { formatRefdataPlan } from './refdata-plan-format.js';
import { REFDATA_TABLES } from './refdata-tables.js';

// The reference-data sync against a real database (Milestone 1 task 1;
// database design D2, D9, D23; owner decision 2026-12-19 on Q-13).
// scratch_refdata is a copy of the migrated database taken before the
// committed reference data was applied (global-setup.ts), so the first
// apply here is the first apply of a new cell.

const DB = 'scratch_refdata';
const FIXED_START = new Date('2026-12-20T00:00:00Z');

type Json = Record<string, unknown>;

/** Every reference row, as text per table, to compare two states. */
async function snapshot(client: pg.Client): Promise<Record<string, string[]>> {
  const result: Record<string, string[]> = {};
  for (const table of REFDATA_TABLES) {
    const { rows } = await client.query<{ row: string }>(
      `SELECT pg_catalog.to_jsonb(t)::text AS row FROM ${table.table} t ORDER BY 1`,
    );
    result[table.table] = rows.map((entry) => entry.row);
  }
  return result;
}

type Files = Record<RefdataFileName, Json>;

/**
 * The committed production and fixture files with one change, and a new
 * approver record in the changed file where the test asks for one.
 */
async function changedFiles(
  change: (prod: Files, fix: Files) => void,
  approve?: { readonly set: 'prod' | 'fix'; readonly file: RefdataFileName },
): Promise<LoadedRefdata> {
  const prod = structuredClone((await readRefdataFiles()) as Files);
  const fix = structuredClone((await readRefdataFiles(REFDATA_FIXTURES_DIR)) as Files);
  change(prod, fix);
  if (approve !== undefined) {
    const file = (approve.set === 'prod' ? prod : fix)[approve.file];
    (file['approvals'] as Json[]).push({
      id: 'example-change',
      summary: 'Example change for a test',
      preparedBy: 'lead_agent',
      approver: approve.set === 'prod' ? 'owner' : 'test_fixture',
      pullRequest: 1,
      dataSha256: approvedDataHash(file),
    });
  }
  return validateRefdata(prod, fix);
}

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));

/**
 * The production files on main (fix rounds 1 and 2, S4), so the CI dry run
 * shows what this change adds to main. When main has none yet, or git
 * cannot read origin/main (for example a clone without it), the plan starts
 * from the freshly migrated database and the reason is printed, never
 * silently.
 */
function mainProductionFiles(): { files?: RawRefdataFiles; note: string } {
  const entries: [string, unknown][] = [];
  for (const name of Object.keys(REFDATA_FILES)) {
    let text: string;
    try {
      text = execFileSync('git', ['show', `origin/main:apps/api/refdata/${name}`], {
        cwd: REPOSITORY_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const detail = String((error as { stderr?: unknown }).stderr ?? error)
        .trim()
        .split('\n')[0];
      return {
        note: `main's reference data could not be read (${detail}); planning against a freshly migrated database`,
      };
    }
    entries.push([name, JSON.parse(text) as unknown]);
  }
  return { files: Object.fromEntries(entries) as RawRefdataFiles, note: "main's reference data" };
}

describe('reference-data sync (task 1, D2, D23)', () => {
  let sync: ReturnType<typeof createTestClients>;
  let owner: pg.Client;
  let committed: LoadedRefdata;

  beforeAll(async () => {
    // The guard fails any transaction that touches two module schemas (D9).
    sync = createTestClients('app_refdata_sync', DB, new CrossModuleGuard());
    owner = await connect(MIGRATOR_ROLE, DB);
    // Development and test databases get the fake fixture rows (fix round 1, D2).
    committed = await loadRefdata({ fixtures: { nodeEnv: 'test' } });
  });

  afterAll(async () => {
    await sync.close();
    await owner.end();
  });

  it('plans the change against main read-only and prints it (CI dry run), then applies it; the Milestone 0 catalog rows stay as migrated', async () => {
    // Main's reference data first, as the deployed cell would hold it.
    const main = mainProductionFiles();
    let baseline = main.note;
    if (main.files !== undefined) {
      try {
        await applyRefdata(sync.writerPool, validateRefdata(main.files), {
          now: () => FIXED_START,
        });
      } catch (error) {
        // A main file that this branch's schemas no longer accept is a
        // warning in the log, not a test failure (R2 nit).
        baseline = `a freshly migrated database (warning: main's files were not applied: ${(error as Error).message.split('\n')[0]})`;
      }
    }
    // The plan needs no write credential (fix round 1, S4): a read-only
    // login that can read every kind R table (app_api) runs it.
    const reader = createTestClients('app_api', DB);
    const client = await reader.readerPool.connect();
    const plan = await planRefdata(client, committed).finally(async () => {
      client.release();
      await reader.close();
    });
    // The CI dry run: the diff this change applies to main, printed in the
    // CI log of the existing integration step. Written to the file
    // descriptor, so the test runner's console capture never hides it.
    writeSync(1, `Reference-data plan against ${baseline}:\n${formatRefdataPlan(plan)}\n`);

    expect(plan.refusals).toEqual([]);
    // The migrations seeded the Milestone 0 catalog with the same ids
    // (D23): the files only add to it, except reviewed changes of mutable
    // columns that the owner approved on the pull request (listed here).
    const catalogTables = REFDATA_TABLES.filter((table) => table.schema === 'core').map(
      (table) => table.table,
    );
    const approvedUpdates: Readonly<Record<string, readonly string[]>> = {
      // Option A, approval m1-18-fees-invoices (PR #62): the HQ finance roles
      // inherit down (DM-2).
      '019b2a00-0000-7000-8000-000000000118': ['description', 'inherits_down'],
      '019b2a00-0000-7000-8000-000000000119': ['description', 'inherits_down'],
      // Approval m2-12-milestone-2-catalog (PR #169): academic_reviewer still
      // reviews curriculum versions, so its grant needs an approval, like
      // every holder of a review code.
      '019b2a00-0000-7000-8000-00000000010a': ['requires_approval'],
    };
    const approvedPermissionUpdates: Readonly<Record<string, readonly string[]>> = {
      // Approval m1-30-transfer-accept (PR #132): the reserved code's
      // description once task 30 grants it.
      'sis.transfer.accept': ['description'],
      // Reserved codes confirmed by their milestone (Decisions 22 and 25):
      // approval m1-owner-role-additions (owner decision 2026-12-24).
      'franchise.agreement.read': ['description'],
      'sis.enrolment.change_own': ['description'],
      // Approval m2-12-milestone-2-catalog (PR #169): the task 64 codes
      // Milestone 2 builds, their reservation removed.
      'ai.agent.read': ['description'],
      'ai.agent.approve': ['description'],
      'classroom.discussion.post_own': ['description'],
      'finance.settlement.read': ['description'],
      'finance.settlement.approve': ['description'],
      'quality.report.read': ['description'],
      'people.staff_record.read': ['description'],
      'finance.procurement.read': ['description'],
      'finance.procurement.submit': ['description'],
      'finance.procurement.approve': ['description'],
    };
    const approved = (change: (typeof plan.changes)[number]): boolean => {
      const allowed =
        change.table === 'core.roles'
          ? approvedUpdates[change.key]
          : change.table === 'core.permissions'
            ? approvedPermissionUpdates[change.key]
            : undefined;
      return (
        change.kind === 'update' &&
        allowed !== undefined &&
        (change.columns ?? []).every((column) => allowed.includes(column.column))
      );
    };
    expect(
      plan.changes.filter(
        (change) =>
          catalogTables.includes(change.table) && change.kind !== 'insert' && !approved(change),
      ),
    ).toEqual([]);
    if (main.files === undefined) {
      expect(
        plan.changes
          // New roles only: an approved update (academic_reviewer above)
          // names its key, not its code.
          .filter((change) => change.table === 'core.roles' && change.kind === 'insert')
          .map((change) => change.row['code']),
      ).toEqual([
        'franchise_director',
        'due_diligence_reviewer',
        'admissions_officer',
        'cms_editor',
        'cms_publisher',
        'hq_finance_officer',
        'hq_finance_approver',
        'safeguarding_officer',
        'safeguarding_lead',
        'support_agent',
        'hq_support_agent',
        'support_specialist',
        'equivalence_approver',
        // Milestone 2 task 12.
        'course_author',
        'curriculum_reviewer',
        'ai_agent_author',
        'ai_governance_lead',
        'settlement_preparer',
        'settlement_approver',
        'financial_aid_officer',
        'procurement_approver',
        'quality_reviewer',
        'instructor',
        'ai_academic_reviewer',
        'payout_officer',
      ]);
    }

    const result = await applyRefdata(sync.writerPool, committed, { now: () => FIXED_START });
    expect(result.inserted).toBe(plan.changes.filter((c) => c.kind === 'insert').length);
  });

  it('changes nothing when the same files are applied twice', async () => {
    await applyRefdata(sync.writerPool, committed, { now: () => FIXED_START });
    const before = await snapshot(owner);

    const again = await applyRefdata(sync.writerPool, committed, { now: () => FIXED_START });

    expect(again.plan.changes).toEqual([]);
    expect(again).toMatchObject({ inserted: 0, updated: 0, deleted: 0 });
    expect(await snapshot(owner)).toEqual(before);
  });

  it('records each run with the checksum of the files and an audit event', async () => {
    const result = await applyRefdata(sync.writerPool, committed, { now: () => FIXED_START });

    const run = await owner.query(
      `SELECT checksum, status, inserted, updated, deleted, started_at, includes_fixtures
         FROM core.refdata_sync_runs WHERE id = $1`,
      [result.runId],
    );
    expect(run.rows).toEqual([
      {
        checksum: committed.checksum,
        status: 'applied',
        inserted: '0',
        updated: '0',
        deleted: '0',
        started_at: FIXED_START,
        includes_fixtures: true,
      },
    ]);
    const reader = await connect('app_audit_sealer', DB);
    try {
      const events = await reader.query(
        `SELECT tenant_id::text, category, action, outcome, reason_code, actor_type, target_type
           FROM audit.events WHERE target_id = $1`,
        [result.runId],
      );
      expect(events.rows).toEqual([
        {
          tenant_id: HQ_TENANT_ID,
          category: 'admin',
          action: 'core.refdata.applied',
          outcome: 'success',
          reason_code: 'refdata_sync_fixtures',
          actor_type: 'system',
          target_type: 'core.refdata_sync_run',
        },
      ]);
    } finally {
      await reader.end();
    }
  });

  it('writes nothing on a dry run', async () => {
    const files = await changedFiles((prod) => {
      (prod['ref.json']['languages'] as Json[]).push({
        code: 'fr',
        name: 'French',
        direction: 'ltr',
      });
    });
    const before = await snapshot(owner);
    const runs = await owner.query('SELECT count(*)::int AS n FROM core.refdata_sync_runs');

    const result = await applyRefdata(sync.writerPool, files, { dryRun: true });

    expect(result.plan.changes.map((change) => [change.kind, change.key])).toEqual([
      ['insert', 'fr'],
    ]);
    expect(await snapshot(owner)).toEqual(before);
    expect(
      (await owner.query('SELECT count(*)::int AS n FROM core.refdata_sync_runs')).rows,
    ).toEqual(runs.rows);
  });

  it.each([
    [
      'an approved program version',
      (_prod: Files, fix: Files) => {
        const program = (fix['curriculum.json']['programs'] as Json[])[0]!;
        (program['versions'] as Json[])[0]!['durationMonths'] = 9;
      },
      { set: 'fix', file: 'curriculum.json' } as const,
      'curriculum.program_versions',
    ],
    [
      'an approved country policy',
      (_prod: Files, fix: Files) => {
        (fix['compliance.json']['countryPolicies'] as Json[])[0]!['residencyRule'] = 'in_region';
      },
      { set: 'fix', file: 'compliance.json' } as const,
      'compliance.country_policies',
    ],
    [
      "a role's level",
      (prod: Files) => {
        const roles = prod['role-catalog.json']['roles'] as Json[];
        roles.find((role) => role['code'] === 'cms_editor')!['scopeLevel'] = 'franchise';
      },
      { set: 'prod', file: 'role-catalog.json' } as const,
      'core.roles',
    ],
    [
      'a tax rate',
      (_prod: Files, fix: Files) => {
        const tax = (fix['finance-tax.json']['taxCodes'] as Json[])[0]!;
        (tax['rates'] as Json[])[0]!['rateBp'] = 1500;
      },
      undefined,
      'finance.tax_rate_versions',
    ],
    [
      'an existing authorization, by adding a location (B1)',
      (_prod: Files, fix: Files) => {
        const authorization = (fix['compliance.json']['programAuthorizations'] as Json[])[0]!;
        (authorization['locations'] as Json[]).push({ type: 'country', ref: 'XA' });
      },
      { set: 'fix', file: 'compliance.json' } as const,
      'compliance.program_authorization_locations',
    ],
    [
      'an approved grade scheme version, by adding a band (B1)',
      (_prod: Files, fix: Files) => {
        const scheme = (fix['curriculum.json']['gradeSchemes'] as Json[])[0]!;
        ((scheme['versions'] as Json[])[0]!['bands'] as Json[]).push({
          code: 'E',
          minPercentBp: 3000,
          gradePointsX100: 50,
          isPassing: false,
          countsInGpa: true,
          countsAsAttempted: true,
        });
      },
      { set: 'fix', file: 'curriculum.json' } as const,
      'curriculum.grade_scheme_bands',
    ],
  ])('refuses a change to %s and writes nothing', async (_label, change, approve, table) => {
    await applyRefdata(sync.writerPool, committed, { now: () => FIXED_START });
    const before = await snapshot(owner);
    const files = await changedFiles(change, approve);

    const error = await applyRefdata(sync.writerPool, files).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RefdataRefusedError);
    expect((error as RefdataRefusedError).plan.refusals.map((refusal) => refusal.table)).toEqual([
      table,
    ]);
    expect(await snapshot(owner)).toEqual(before);
  });

  it('refuses a child row added to an existing approved row in the database too (B1)', async () => {
    await applyRefdata(sync.writerPool, committed, { now: () => FIXED_START });
    const authorization = committed.set.compliance.programAuthorizations[0]!;
    const scheme = committed.set.curriculum.gradeSchemes[0]!.versions[0]!;

    for (const statement of [
      `INSERT INTO compliance.program_authorization_locations
         (program_authorization_id, location_type, location_ref)
       VALUES ('${authorization.id}', 'country', 'XA')`,
      `INSERT INTO curriculum.grade_scheme_bands
         (grade_scheme_version_id, code, min_percent_bp, grade_points_x100, is_passing,
          counts_in_gpa, counts_as_attempted, position)
       VALUES ('${scheme.id}', 'E', 3000, 50, false, true, true, 9)`,
    ]) {
      await owner.query('BEGIN');
      const failure = await owner
        .query(statement)
        .then(() => 'allowed')
        .catch((error: { message: string }) => error.message);
      await owner.query('ROLLBACK');
      expect(failure).toContain('refdata.child_of_existing_row');
    }
  });

  it('refuses a child row after a no-op or real update of an approved parent in the same transaction (P-xmin)', async () => {
    await applyRefdata(sync.writerPool, committed, { now: () => FIXED_START });
    const authorization = committed.set.compliance.programAuthorizations[0]!;
    const course = committed.set.curriculum.courses[0]!;

    // A no-op update is refused outright.
    await owner.query('BEGIN');
    const noOp = await owner
      .query(`UPDATE compliance.program_authorizations SET valid_to = valid_to WHERE id = $1`, [
        authorization.id,
      ])
      .then(() => 'allowed')
      .catch((error: { message: string }) => error.message);
    await owner.query('ROLLBACK');
    expect(noOp).toContain('refdata.no_op_update');

    // A real, allowed update (retiring a version) makes the parent's xmin
    // the current transaction, yet a child still cannot be attached.
    await owner.query('BEGIN');
    await owner.query(`UPDATE curriculum.course_versions SET status = 'retired' WHERE id = $1`, [
      course.versions[0]!.id,
    ]);
    const child = await owner
      .query(
        `INSERT INTO curriculum.prerequisite_groups (id, course_version_id, group_no, kind)
         VALUES ('019b2a01-0000-7000-8000-000000000999', $1, 9, 'corequisite')`,
        [course.versions[0]!.id],
      )
      .then(() => 'allowed')
      .catch((error: { message: string }) => error.message);
    await owner.query('ROLLBACK');
    expect(child).toContain('refdata.child_of_existing_row');
  });

  it('refuses a TRUNCATE of a reference table, even by the table owner (N6)', async () => {
    await owner.query('BEGIN');
    const failure = await owner
      .query('TRUNCATE ref.languages CASCADE')
      .then(() => 'allowed')
      .catch((error: { message: string }) => error.message);
    await owner.query('ROLLBACK');
    expect(failure).toContain('refdata.row_never_deleted');
  });

  it('refuses a row removed from the files: reference rows are never deleted', async () => {
    const files = await changedFiles((prod) => {
      (prod['ref.json']['languages'] as Json[]).pop();
    });

    const error = await applyRefdata(sync.writerPool, files).catch((caught: unknown) => caught);

    expect((error as RefdataRefusedError).plan.refusals).toEqual([
      expect.objectContaining({ table: 'ref.languages', key: 'ur' }),
    ]);
  });

  it('refuses a direct change to an approved row in the database too, for the sync and for migrations', async () => {
    for (const client of [owner, await connect('app_refdata_sync', DB)]) {
      for (const statement of [
        `UPDATE curriculum.program_versions SET duration_months = duration_months + 1`,
        `UPDATE compliance.country_policies SET launch_status = 'approved'`,
        `UPDATE core.roles SET scope_level = 'franchise' WHERE code = 'cms_editor'`,
      ]) {
        await client.query('BEGIN');
        const outcome = await client
          .query(statement)
          .then(() => 'allowed')
          .catch((error: { code?: string }) => error.code);
        await client.query('ROLLBACK');
        expect([statement, outcome]).toEqual([statement, '23514']);
      }
      if (client !== owner) await client.end();
    }
  });

  it('lets an approved version be retired and nothing else', async () => {
    await owner.query('BEGIN');
    try {
      await owner.query(`UPDATE curriculum.course_versions SET status = 'retired'`);
      const back = await owner
        .query(`UPDATE curriculum.course_versions SET status = 'approved'`)
        .catch((error: { message: string }) => error.message);
      expect(back).toContain('refdata.retire_only');
    } finally {
      await owner.query('ROLLBACK');
    }
  });

  it('lets no app role but app_refdata_sync write the reference tables, and nobody delete a row (manifest, D2)', async () => {
    const tables = REFDATA_TABLES.map((table) => table.table);
    for (const role of LOGIN_ROLES) {
      const client = await connect(role, DB);
      try {
        for (const table of tables) {
          const column = Object.keys(REFDATA_TABLES.find((t) => t.table === table)!.columns)[0]!;
          for (const statement of [
            `UPDATE ${table} SET ${column} = ${column} WHERE false`,
            `DELETE FROM ${table} WHERE false`,
          ]) {
            await client.query('BEGIN');
            const outcome = await client
              .query(statement)
              .then(() => 'allowed')
              .catch((error: { code?: string }) => error.code);
            await client.query('ROLLBACK');
            const junction = [
              'core.role_permissions',
              'core.role_grantability',
              'core.role_removability',
              'core.role_conflicts',
            ].includes(table);
            const allowed =
              role === 'app_refdata_sync' && (statement.startsWith('UPDATE') || junction);
            expect([role, statement, outcome]).toEqual([
              role,
              statement,
              allowed ? 'allowed' : '42501',
            ]);
          }
        }
      } finally {
        await client.end();
      }
    }
  });

  it('emits core.role.access_changed for a role whose permissions change (task 13 sync follows)', async () => {
    await applyRefdata(sync.writerPool, committed, { now: () => FIXED_START });
    const editor = committed.set.roleCatalog.roles.find((role) => role.code === 'cms_editor')!;
    const relay = await connect('app_outbox_relay', DB);
    const count = async () =>
      (
        await relay.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM core.outbox
            WHERE event_type = 'core.role.access_changed' AND aggregate_id = $1`,
          [editor.id],
        )
      ).rows[0]!.n;
    try {
      const before = await count();
      const files = await changedFiles(
        (prod) => {
          const roles = prod['role-catalog.json']['roles'] as Json[];
          (roles.find((role) => role['code'] === 'cms_editor')!['permissions'] as string[]).push(
            'cms.content.publish',
          );
        },
        { set: 'prod', file: 'role-catalog.json' },
      );

      const result = await applyRefdata(sync.writerPool, files, { now: () => FIXED_START });
      expect(result.plan.changes.map((change) => [change.kind, change.table, change.key])).toEqual([
        ['insert', 'core.role_permissions', `${editor.id}|cms.content.publish`],
      ]);
      expect(await count()).toBe(before + 1);

      // Back to the committed catalog: the removal emits once more.
      const back = await applyRefdata(sync.writerPool, committed, { now: () => FIXED_START });
      expect(back.deleted).toBe(1);
      expect(await count()).toBe(before + 2);
    } finally {
      await relay.end();
    }
  });
});
