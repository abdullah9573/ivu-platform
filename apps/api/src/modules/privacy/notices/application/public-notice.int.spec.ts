import { HttpException } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseClients } from '../../../../platform/index.js';
import { createTestClients } from '../../../../platform/db/testing/test-database.js';
import { readPublicNotice } from './public-notice.js';

// The published privacy notice text (click-through pass 2026-12-26; GDPR
// Art. 13): the fixture applicant notice of the test database, read as the
// public route reads it (app_api, read-only pool, no context). Read only.

/** The fixture applicant privacy notice, version 1 (apps/api/refdata/fixtures/privacy.json). */
const APPLICANT_NOTICE_V1 = '019b2a03-0000-7000-8000-000000000102';

async function statusOf(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
  } catch (error) {
    if (error instanceof HttpException)
      return [error.getStatus(), (error.getResponse() as { code?: unknown }).code];
    throw error;
  }
  return 'resolved';
}

describe('the public privacy notice text', () => {
  let api: DatabaseClients;
  beforeAll(() => {
    api = createTestClients('app_api');
  });
  afterAll(async () => {
    await api.close();
  });

  it('serves a published version with its text, with no person and no tenant', async () => {
    const notice = await readPublicNotice(api.reader, { fixtures: true }, APPLICANT_NOTICE_V1);
    expect(notice).toMatchObject({
      noticeVersionId: APPLICANT_NOTICE_V1,
      versionNo: 1,
      locale: 'en',
    });
    expect(notice.text).toMatch(/PLACEHOLDER, NOT LEGAL TEXT/);
  });

  it('answers 404 for an unknown version, never a partial notice', async () => {
    expect(
      await statusOf(
        readPublicNotice(api.reader, { fixtures: true }, '019b2a03-0000-7000-8000-0000000009ff'),
      ),
    ).toEqual([404, 'privacy.notice_not_found']);
  });

  it('never serves a fixture text where fixtures are not allowed (production)', async () => {
    expect(
      await statusOf(readPublicNotice(api.reader, { fixtures: false }, APPLICANT_NOTICE_V1)),
    ).toEqual([404, 'privacy.notice_not_found']);
  });
});
