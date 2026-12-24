import { HttpException } from '@nestjs/common';
import type { Database } from '../../../../platform/index.js';
import type { ObjectStorage } from '../../../files/index.js';
import { issueCreditTransferDocumentDownload } from './credit-transfer-documents.js';

// The credit-transfer evidence download (task 56) stays off until task 12's
// nosniff header policy (owner approval on PR #113; owner decision
// 2026-12-21, RR-9): when off it answers 503 before it reads anything or
// signs a link. The database half is in equivalence.int.spec.ts.

const ID = '019b2a00-0000-7000-8000-0000000000a1';

describe('credit-transfer document download switch (M1-56, M1-6b)', () => {
  it('refuses with 503 and touches neither the database nor the storage when off', async () => {
    const db = new Proxy({}, { get: () => expect.fail('the database was used') }) as Database;
    const storage = new Proxy({}, { get: () => expect.fail('the storage was used') });
    const call = issueCreditTransferDocumentDownload(db, storage as ObjectStorage, {
      caller: { personId: ID, tenantIds: [ID] },
      requestId: ID,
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
