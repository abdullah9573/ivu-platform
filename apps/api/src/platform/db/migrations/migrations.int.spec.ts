import { connect, databaseInfo } from '../testing/test-database.js';

describe('migrations on a fresh database (D20)', () => {
  it('applies every committed migration to the fresh database', async () => {
    const client = await connect('app_migrator');
    try {
      const { rows } = await client.query<{ count: string }>(
        'SELECT count(*) FROM schema_migrations.applied',
      );

      expect(Number(rows[0]?.count)).toBe(databaseInfo().migrationCount);
    } finally {
      await client.end();
    }
  });

  it('produces exactly the committed schema snapshot (pg_dump --schema-only)', async () => {
    // To accept an intended change, run the integration tests with -u and
    // review the diff of apps/api/db/schema.snapshot.sql.
    await expect(databaseInfo().schemaSnapshot).toMatchFileSnapshot(
      '../../../../db/schema.snapshot.sql',
    );
  });

  it('gives no application role any grant on the migration history', async () => {
    const client = await connect('app_migrator');
    try {
      const { rows } = await client.query<{ grantee: string }>(
        `SELECT grantee FROM information_schema.role_table_grants
          WHERE table_schema = 'schema_migrations' AND grantee <> 'app_migrator'`,
      );

      expect(rows).toEqual([]);
    } finally {
      await client.end();
    }
  });
});
