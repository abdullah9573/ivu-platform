import { HttpException } from '@nestjs/common';
import type { Database } from '../../../../platform/index.js';
import type { ObjectStorage } from '../../../files/index.js';
import { issueStaffDocumentDownload } from './staff-documents.js';

// Staff document downloads (task 26) stay off until task 12's nosniff
// header policy (owner approval on PR #113; owner decision 2026-12-21,
// RR-9): a process that has not turned them on answers 503 before it reads
// anything or signs a link. The database half is in eligibility.int.spec.ts.

const ID = '019b2a00-0000-7000-8000-0000000000a1';

describe('staff document downloads switch (M1-26, M1-6b)', () => {
  it('refuses with 503 and touches neither the database nor the storage when off', async () => {
    const db = new Proxy({}, { get: () => expect.fail('the database was used') }) as Database;
    const storage = new Proxy({}, { get: () => expect.fail('the storage was used') });
    const call = issueStaffDocumentDownload(db, storage as ObjectStorage, {
      caller: { personId: ID, tenantIds: [ID] },
      tenantId: ID,
      applicationId: ID,
      documentId: ID,
      expect: 'evidence',
      route: '/v1/example',
      enabled: false,
    });
    await expect(call).rejects.toBeInstanceOf(HttpException);
    await call.catch((error: HttpException) => {
      expect(error.getStatus()).toBe(503);
      expect(error.getResponse()).toEqual({ code: 'files.reviewer_reads_unavailable' });
    });
  });
});
