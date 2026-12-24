import { HttpException } from '@nestjs/common';
import { AUDIT_DETAIL_SCHEMAS } from '../../../../platform/audit/index.js';
import type { Database } from '../../../../platform/index.js';
import type { ObjectStorage } from '../../storage/domain/object-storage.js';
import {
  REVIEWER_DOWNLOAD_ACTION,
  REVIEW_CASE_TYPES,
  issueReviewerDownload,
} from './reviewer-reads.js';

// The reviewer read rule stays off until task 12's nosniff header policy
// serves the downloads (security review of task 6b; owner decision
// 2026-12-21, RR-9): a process that has not turned it on answers 503
// before it reads anything or signs a link. The database half is in
// franchise-evidence-reads.int.spec.ts.

const TENANT = '019b2a00-0000-7000-8000-0000000000a1';
const FILE = '019b2a00-0000-7000-8000-0000000000f1';

describe('reviewer downloads switch (M1-6b)', () => {
  it('refuses with 503 and touches neither the database nor the storage when off', async () => {
    const db = new Proxy({}, { get: () => expect.fail('the database was used') }) as Database;
    const storage = new Proxy({}, { get: () => expect.fail('the storage was used') });
    const call = issueReviewerDownload(db, storage as ObjectStorage, {
      caller: { personId: TENANT, tenantIds: [TENANT], grants: [] },
      tenantId: TENANT,
      fileId: FILE,
      purpose: 'franchise.teach_out_plan',
      reviewCase: { type: 'franchise.teach_out_plan', id: FILE },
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

describe('reviewer download audit details (M1-6b, D12)', () => {
  it('lists exactly the case types the registered detail schema accepts', () => {
    const schema = AUDIT_DETAIL_SCHEMAS.find((item) => item.action === REVIEWER_DOWNLOAD_ACTION);
    const caseType = schema?.jsonSchema.properties['case_type'];
    expect(caseType !== undefined && 'enum' in caseType ? [...caseType.enum] : []).toEqual([
      ...REVIEW_CASE_TYPES,
    ]);
  });
});
