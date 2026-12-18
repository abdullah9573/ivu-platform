import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadMigrations, MigrationFileError, parseMigrationFileName } from './migration-files.js';

describe('parseMigrationFileName (D20)', () => {
  it('reads version, name and phase', () => {
    expect(parseMigrationFileName('20261217000100_login_roles.pre.sql')).toEqual({
      version: '20261217000100',
      name: 'login_roles',
      phase: 'pre',
    });
    expect(parseMigrationFileName('20261218000000_drop_old_column.post.sql')?.phase).toBe('post');
  });

  it.each([
    'login_roles.sql',
    '2026121700_short_version.pre.sql',
    '20261217000100_Upper.pre.sql',
    '20261217000100_no_phase.sql',
    '20261217000100_bad_phase.during.sql',
  ])('rejects %s', (name) => {
    expect(parseMigrationFileName(name)).toBeUndefined();
  });
});

describe('loadMigrations', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ivu-migrations-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function write(folder: string, file: string, sql: string): void {
    mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, folder, file), sql);
  }

  it('orders files from every schema folder by one global version', async () => {
    write('core', '20261217000300_third.pre.sql', 'SELECT 3;');
    write('app', '20261217000200_second.post.sql', 'SELECT 2;');
    write('roles', '20261217000100_first.pre.sql', 'SELECT 1;');

    const migrations = await loadMigrations(root);

    expect(migrations.map((m) => [m.folder, m.version, m.phase])).toEqual([
      ['roles', '20261217000100', 'pre'],
      ['app', '20261217000200', 'post'],
      ['core', '20261217000300', 'pre'],
    ]);
    expect(migrations[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(migrations[0]?.transactional).toBe(true);
  });

  it('marks a file that starts with the no-transaction marker', async () => {
    write('core', '20261217000100_index.pre.sql', '-- migration: no-transaction\nSELECT 1;');

    const [migration] = await loadMigrations(root);

    expect(migration?.transactional).toBe(false);
  });

  it('refuses two files with the same version, even in different folders', async () => {
    write('core', '20261217000100_a.pre.sql', 'SELECT 1;');
    write('sis', '20261217000100_b.pre.sql', 'SELECT 1;');

    await expect(loadMigrations(root)).rejects.toThrow(MigrationFileError);
  });

  it('refuses a badly named file, a file outside a folder and an empty file', async () => {
    write('core', 'notes.sql', 'SELECT 1;');
    await expect(loadMigrations(root)).rejects.toThrow(/notes\.sql/);

    rmSync(join(root, 'core'), { recursive: true });
    writeFileSync(join(root, '20261217000100_top.pre.sql'), 'SELECT 1;');
    await expect(loadMigrations(root)).rejects.toThrow(/folder/);

    rmSync(join(root, '20261217000100_top.pre.sql'));
    write('core', '20261217000100_empty.pre.sql', '-- nothing\n');
    await expect(loadMigrations(root)).rejects.toThrow(/no SQL/);
  });

  it('refuses a folder name that is not a lower-case schema name', async () => {
    write('Core', '20261217000100_a.pre.sql', 'SELECT 1;');

    await expect(loadMigrations(root)).rejects.toThrow(MigrationFileError);
  });
});
