import { connect } from './testing/test-database.js';

// Phase 0 checks named in Milestone 0 task 7 (database design D1, D10, risk
// "Aurora lacks pg_partman 5.2+ or uuidv7()"). They run against the pinned
// local image, which follows the chosen Aurora major (PostgreSQL 18). The
// Aurora facts (Aurora PostgreSQL 18.6 ships pg_partman 5.4.3; PostgreSQL 18
// has uuidv7() built in) come from docker/postgres/Dockerfile and
// docker/README.md (task 3) and are recorded in the decision log; the same
// tests run against Aurora on staging in Milestone 1 task 10.

describe('Phase 0 database checks', () => {
  it('runs PostgreSQL 18, the major that has uuidv7() built in (D1)', async () => {
    const client = await connect('app_api');
    try {
      const { rows } = await client.query<{ version: number }>(
        "SELECT current_setting('server_version_num')::int AS version",
      );

      expect(rows[0]?.version).toBeGreaterThanOrEqual(180_000);
      expect(rows[0]?.version).toBeLessThan(190_000);
    } finally {
      await client.end();
    }
  });

  it('has pg_partman 5.2 or newer with the UUIDv7 time encoder (D10)', async () => {
    const client = await connect('app_migrator');
    try {
      const { rows } = await client.query<{ version: string }>(
        "SELECT extversion AS version FROM pg_extension WHERE extname = 'pg_partman'",
      );
      const [major = 0, minor = 0] = (rows[0]?.version ?? '0.0').split('.').map(Number);
      expect(major > 5 || (major === 5 && minor >= 2)).toBe(true);

      const { rows: encoded } = await client.query<{ id: string; decoded: Date }>(
        `SELECT partman.uuid7_time_encoder('2026-12-17T00:00:00Z'::timestamptz)::text AS id,
                partman.uuid7_time_decoder(
                  partman.uuid7_time_encoder('2026-12-17T00:00:00Z'::timestamptz)::text) AS decoded`,
      );
      expect(encoded[0]?.decoded.toISOString()).toBe('2026-12-17T00:00:00.000Z');
    } finally {
      await client.end();
    }
  });

  it('generates version-7, time-ordered ids through app.uuidv7() as an app role (D1)', async () => {
    const client = await connect('app_api');
    try {
      const { rows } = await client.query<{ id: string; position: number }>(
        `SELECT app.uuidv7()::text AS id, g AS position
           FROM generate_series(1, 10000) AS g ORDER BY g`,
      );

      expect(rows).toHaveLength(10_000);
      for (const row of rows) {
        expect(row.id).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
      }
      const ids = rows.map((row) => row.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect([...ids].sort()).toEqual(ids);
    } finally {
      await client.end();
    }
  });
});
