import { alignPolicyRoleOrder } from './schema-snapshot.js';
import {
  checkedName,
  restoreDatabaseNames,
  rewriteDatabaseNames,
  scratchPhysicalName,
  templateFor,
  templateNames,
} from './shared-postgres.js';
import { isSharedTestMode, parseStateFile } from './shared-state.js';
import { SCRATCH_DATABASES } from './test-database.js';

// The pure parts of the shared local test path (owner decision 2026-12-24).

describe('shared test stack helpers', () => {
  it('is on only with IVU_TEST_SHARED=1', () => {
    expect(isSharedTestMode({ IVU_TEST_SHARED: '1' })).toBe(true);
    expect(isSharedTestMode({ IVU_TEST_SHARED: 'true' })).toBe(false);
    expect(isSharedTestMode({})).toBe(false);
  });

  it('reads KEY=value lines of the state file and ignores the rest', () => {
    const values = parseStateFile('A_PORT=57432\n# note\nSECRET=test-only-ab=c\nbad line\n');
    expect(values.get('A_PORT')).toBe('57432');
    expect(values.get('SECRET')).toBe('test-only-ab=c');
    expect(values.size).toBe(2);
  });

  it('refuses names that could break out of SQL', () => {
    expect(checkedName('ivu_run_1_abc')).toBe('ivu_run_1_abc');
    for (const bad of ['Ivu', 'ivu;drop', "ivu'", 'a'.repeat(64), '1ivu']) {
      expect(() => checkedName(bad)).toThrow(/unsafe/);
    }
  });

  it('fits every scratch database name of a run into 63 bytes', () => {
    const run = 'ivu_run_9999999_ffffff';
    for (const scratch of SCRATCH_DATABASES) {
      expect(scratchPhysicalName(run, scratch)).toBe(`${run}__${scratch}`);
    }
  });

  it('copies each scratch database from the template the container path uses', () => {
    const templates = templateNames('0123456789ab');
    expect(templateFor('scratch_empty', templates)).toBe('template0');
    expect(templateFor('scratch_refdata', templates)).toBe(templates.pre);
    expect(templateFor('scratch_checks', templates)).toBe(templates.fixture);
    expect(templateFor('scratch_ledger', templates)).toBe(templates.main);
  });

  it('points DATABASE <logical name> at the run database and leaves others alone', () => {
    const physical = (name: string) =>
      name === 'scratch_checks' ? 'ivu_run_1_a__scratch_checks' : undefined;
    expect(rewriteDatabaseNames("ALTER DATABASE scratch_checks SET app.x = 'on'", physical)).toBe(
      "ALTER DATABASE ivu_run_1_a__scratch_checks SET app.x = 'on'",
    );
    expect(
      rewriteDatabaseNames('REVOKE TEMPORARY ON DATABASE scratch_other FROM PUBLIC', physical),
    ).toBe('REVOKE TEMPORARY ON DATABASE scratch_other FROM PUBLIC');
    expect(
      rewriteDatabaseNames('REVOKE TEMPORARY ON DATABASE scratch_m1_roles FROM PUBLIC', (name) =>
        name === 'scratch_m1_roles' ? 'r__scratch_m1_roles' : undefined,
      ),
    ).toBe('REVOKE TEMPORARY ON DATABASE r__scratch_m1_roles FROM PUBLIC');
    expect(rewriteDatabaseNames('SELECT 1 FROM pg_database', physical)).toBe(
      'SELECT 1 FROM pg_database',
    );
  });

  it('names the logical databases again in results', () => {
    const run = 'ivu_run_1_abcdef';
    expect(restoreDatabaseNames(`role x in database ${run}__scratch_checks`, run)).toBe(
      'role x in database scratch_checks',
    );
    expect(restoreDatabaseNames(`database "${run}" is busy`, run)).toBe('database "ivu" is busy');
    expect(restoreDatabaseNames(`${run}__scratch_m1_roles`, run)).toBe('scratch_m1_roles');
    expect(restoreDatabaseNames('ivu_run_2_abcdef__scratch_checks', run)).toBe(
      'ivu_run_2_abcdef__scratch_checks',
    );
  });

  it('takes the committed role order of a policy only when the role set is the same', () => {
    const committed = [
      'CREATE POLICY p ON s.t FOR SELECT TO app_api, app_worker USING (true);',
      'CREATE POLICY q ON s.t FOR INSERT TO app_api, app_worker WITH CHECK (true);',
    ].join('\n');
    const received = [
      'CREATE POLICY p ON s.t FOR SELECT TO app_worker, app_api USING (true);',
      'CREATE POLICY q ON s.t FOR INSERT TO app_worker, app_scoring WITH CHECK (true);',
    ].join('\n');
    expect(alignPolicyRoleOrder(received, committed).split('\n')).toEqual([
      'CREATE POLICY p ON s.t FOR SELECT TO app_api, app_worker USING (true);',
      'CREATE POLICY q ON s.t FOR INSERT TO app_worker, app_scoring WITH CHECK (true);',
    ]);
  });
});
