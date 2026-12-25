import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { HttpException } from '@nestjs/common';
import type { DatabaseClients } from '../../../platform/db/clients.js';
import { LOGIN_ROLES } from '../../../platform/db/roles.js';
import {
  STUDENT_SCOPE_FIXTURE_SQL,
  fixtureStudentId,
  fixtureTenantId,
} from '../../../platform/db/testing/academic-fixtures.js';
import { probe, probeContext, rowCount } from '../../../platform/db/testing/cross-tenant-kit.js';
import {
  SECTION_SCOPE_FIXTURE_SQL,
  fixtureSectionId,
} from '../../../platform/db/testing/section-fixtures.js';
import { hqContext } from '../../../platform/db/testing/tenancy-fixtures.js';
import { connect, createTestClients } from '../../../platform/db/testing/test-database.js';
import { withTransactionContext } from '../../../platform/index.js';
import { issueVideoPlayback } from './application/playback.js';
import { FakeVideoProvider } from './infrastructure/fake-video-provider.js';

// Signed playback of section videos (Milestone 2 task 26; LMS-CLASS-02).
// Classmates of two franchises share section S1; a restricted recording's
// URL works for a member until it expires, and a non-member, a former member
// or franchise staff outside the section get 404. Fake data only.

const DB = 'scratch_classroom_videos';
const FRANCHISE_A = fixtureTenantId(0xa);
const FRANCHISE_B = fixtureTenantId(0xb);
const S1 = fixtureSectionId(1);
const S2 = fixtureSectionId(2);
const MEMBER = fixtureStudentId(1); // franchise A, in S1
const CLASSMATE = fixtureStudentId(2); // franchise B, in S1
const OTHER = fixtureStudentId(3); // franchise A, in S2 only
const LEFT = fixtureStudentId(4); // franchise A, left S1 last year
const TEACHER = fixtureStudentId(0x7e); // S1's teacher
const STAFF_A = fixtureStudentId(0x5a); // franchise A staff, no section
const RECORDING = '019b2a26-0000-7000-8000-0000000000a1';
const PROCESSING = '019b2a26-0000-7000-8000-0000000000a2';
const S2_VIDEO = '019b2a26-0000-7000-8000-0000000000a3';
const NOW = new Date('2027-02-02T09:00:00Z');
const SECRET = 'example-video-signing-secret-for-tests-00';

const FIXTURE_ROWS = `
  ALTER TABLE sis.student_tenant_links NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE sis.section_memberships NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE classroom.videos NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE classroom.video_captions NO FORCE ROW LEVEL SECURITY;
  INSERT INTO sis.student_tenant_links VALUES
    ('${MEMBER}', '${FRANCHISE_A}', '2026-01-01', NULL),
    ('${CLASSMATE}', '${FRANCHISE_B}', '2026-01-01', NULL),
    ('${OTHER}', '${FRANCHISE_A}', '2026-01-01', NULL),
    ('${LEFT}', '${FRANCHISE_A}', '2026-01-01', NULL);
  INSERT INTO sis.section_memberships (student_id, section_id, valid_from, valid_to) VALUES
    ('${MEMBER}', '${S1}', '2026-01-01', NULL),
    ('${CLASSMATE}', '${S1}', '2026-01-01', NULL),
    ('${OTHER}', '${S2}', '2026-01-01', NULL),
    ('${LEFT}', '${S1}', '2025-01-01', '2025-12-31');
  INSERT INTO sis.section_staff (section_id, person_id, roster_role, created_by, updated_by)
    VALUES ('${S1}', '${TEACHER}', 'teacher', '${TEACHER}', '${TEACHER}');
  INSERT INTO classroom.videos (id, section_id, kind, title, provider, provider_ref, status) VALUES
    ('${RECORDING}', '${S1}', 'recording', 'Example class 1', 'local-fake', 'fake_rec01', 'ready'),
    ('${PROCESSING}', '${S1}', 'lesson', 'Example lesson', 'local-fake', 'fake_les01', 'processing'),
    ('${S2_VIDEO}', '${S2}', 'recording', 'Example class S2', 'local-fake', 'fake_rec02', 'ready');
  INSERT INTO classroom.video_captions (video_id, language, label, provider_ref) VALUES
    ('${RECORDING}', 'en', 'English', 'fake_cap01'), ('${RECORDING}', 'ur', 'Urdu', 'fake_cap02');
  ALTER TABLE classroom.video_captions FORCE ROW LEVEL SECURITY;
  ALTER TABLE classroom.videos FORCE ROW LEVEL SECURITY;
  ALTER TABLE sis.section_memberships FORCE ROW LEVEL SECURITY;
  ALTER TABLE sis.student_tenant_links FORCE ROW LEVEL SECURITY;
`;

async function statusOf(call: Promise<unknown>): Promise<{ status: number; code: unknown }> {
  try {
    await call;
    return { status: 200, code: undefined };
  } catch (error) {
    if (!(error instanceof HttpException)) throw error;
    return { status: error.getStatus(), code: (error.getResponse() as { code?: unknown }).code };
  }
}

describe('signed playback of section videos (M2-26, LMS-CLASS-02)', () => {
  let migrator: pg.Client;
  let api: DatabaseClients;
  const fake = new FakeVideoProvider({ nodeEnv: 'test', secret: SECRET });
  const play = (personId: string, videoId: string, provider = fake) =>
    issueVideoPlayback(api.reader, provider, 300, { personId, now: NOW }, videoId);

  beforeAll(async () => {
    migrator = await connect('app_migrator', DB);
    await migrator.query(STUDENT_SCOPE_FIXTURE_SQL);
    await migrator.query(SECTION_SCOPE_FIXTURE_SQL);
    await migrator.query(FIXTURE_ROWS);
    api = createTestClients('app_api', DB);
  });

  afterAll(async () => {
    await api?.close();
    await migrator?.end();
  });

  it('gives a member signed URLs that expire, captions included', async () => {
    const playback = await play(MEMBER, RECORDING);
    expect(playback).toMatchObject({
      videoId: RECORDING,
      kind: 'recording',
      expiresAt: '2027-02-02T09:05:00.000Z',
    });
    expect(playback.captions.map((caption) => caption.language)).toEqual(['en', 'ur']);
    for (const url of [playback.url, ...playback.captions.map((caption) => caption.url)]) {
      expect(fake.verify(url, NOW)).toBe('valid');
      expect(fake.verify(url, new Date('2027-02-02T09:05:00Z'))).toBe('expired');
    }
    // Made for this member only: the URL names them and the signature binds it.
    expect(new URL(playback.url).searchParams.get('viewer')).toBe(MEMBER);
  });

  it('serves a classmate of another franchise and the section teacher', async () => {
    expect((await play(CLASSMATE, RECORDING)).videoId).toBe(RECORDING);
    expect((await play(TEACHER, RECORDING)).videoId).toBe(RECORDING);
  });

  it('refuses a non-member, a former member and franchise staff outside the section (404)', async () => {
    for (const person of [OTHER, LEFT, STAFF_A]) {
      expect(await statusOf(play(person, RECORDING))).toEqual({ status: 404, code: undefined });
    }
    expect(await statusOf(play(MEMBER, S2_VIDEO))).toEqual({ status: 404, code: undefined });
  });

  it('answers 409 while the video is processing and 503 without a provider', async () => {
    expect(await statusOf(play(MEMBER, PROCESSING))).toEqual({
      status: 409,
      code: 'classroom.video_not_ready',
    });
    expect(
      await statusOf(
        issueVideoPlayback(api.reader, null, 300, { personId: MEMBER, now: NOW }, RECORDING),
      ),
    ).toEqual({ status: 503, code: 'classroom.video_provider_unavailable' });
  });

  it('lets no login role write videos, and shows nothing outside the section scope', async () => {
    for (const role of LOGIN_ROLES) {
      const clients = createTestClients(role, DB);
      try {
        for (const context of [probeContext([FRANCHISE_A]), probeContext([], OTHER)]) {
          const read = await probe(clients, context, async (tx) =>
            rowCount(
              await tx.execute(
                sql`SELECT 1 FROM classroom.videos WHERE section_id = ${S1}::uuid
                    UNION ALL SELECT 1 FROM classroom.video_captions WHERE section_id = ${S1}::uuid`,
              ),
            ),
          );
          // Refused (no grant) or nothing seen: never a row of S1.
          const seen = read.kind === 'ok' ? Number(read.value) : 0;
          expect({ role, kind: read.kind === 'error' ? read.code : 'checked', seen }).toEqual({
            role,
            kind: 'checked',
            seen: 0,
          });
          for (const write of [
            sql`INSERT INTO classroom.videos (section_id, kind, title, provider, provider_ref)
                VALUES (${S1}::uuid, 'lesson', 'Planted', 'local-fake', 'fake_planted')`,
            sql`UPDATE classroom.videos SET status = 'ready'`,
            sql`DELETE FROM classroom.video_captions`,
          ]) {
            const outcome = await probe(clients, context, (tx) => tx.execute(write));
            expect({ role, outcome: outcome.kind }).toEqual({ role, outcome: 'refused' });
          }
        }
      } finally {
        await clients.close();
      }
    }
  });

  it('gives app_api_hq every video only with all-tenant scope', async () => {
    const hq = createTestClients('app_api_hq', DB);
    try {
      const count = (context: Parameters<typeof withTransactionContext>[1]) =>
        withTransactionContext(hq.writer, context, async (tx) =>
          rowCount(await tx.execute(sql`SELECT 1 FROM classroom.videos`)),
        );
      expect(await count(hqContext())).toBe(3);
      expect(await count({ tenantIds: [FRANCHISE_A], personId: null, scopeAll: false })).toBe(0);
    } finally {
      await hq.close();
    }
  });
});
