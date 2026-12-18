import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LOGIN_ROLES, LOGIN_ROLE_SETTINGS } from '../roles.js';
import { loadMigrations } from './migration-files.js';
import { checkMigrationSafety } from './migration-safety.js';
import { MIGRATIONS_DIR } from './paths.js';

describe('the committed migrations (D20, threat model PG-13)', () => {
  it('load in one global order without naming errors', async () => {
    const migrations = await loadMigrations(MIGRATIONS_DIR);

    expect(migrations.length).toBeGreaterThan(0);
  });

  it('pass every migration-safety rule', async () => {
    const migrations = await loadMigrations(MIGRATIONS_DIR);

    expect(migrations.flatMap((migration) => checkMigrationSafety(migration))).toEqual([]);
  });

  it('create exactly the login roles and timeouts listed in roles.ts (D17)', async () => {
    const sql = await readFile(
      join(MIGRATIONS_DIR, 'roles', '20261217000100_login_roles.pre.sql'),
      'utf8',
    );
    const rows = [...sql.matchAll(/\('(app_[a-z_]+)', '(\d+s)', '(\d+s)'\)/g)].map((match) => [
      match[1],
      match[2],
      match[3],
    ]);

    expect(rows).toEqual(
      LOGIN_ROLES.map((role) => [
        role,
        LOGIN_ROLE_SETTINGS[role].statementTimeout,
        LOGIN_ROLE_SETTINGS[role].transactionTimeout,
      ]),
    );
  });
});
