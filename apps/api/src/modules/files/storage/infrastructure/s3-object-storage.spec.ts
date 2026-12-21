import { S3ObjectStorage } from './s3-object-storage.js';

// The presigned POST policy (Milestone 1 task 6, security review N3): it
// signs only the bucket, the exact key, the exact length, the content type
// and the SDK's own x-amz-* signing fields; nothing a client could use to
// tag, set an ACL or pick another key. Presigning is local: no S3 call.

const KEY =
  'tenants/019b2a00-0000-7000-8000-000000000001/files/019b2a00-0000-7000-8000-0000000000f1';

type Condition = Record<string, string> | [string, string | number, string | number];

describe('S3ObjectStorage presigned POST (M1-6)', () => {
  it('signs only the bucket, key, exact length, content type and signing fields', async () => {
    const storage = new S3ObjectStorage({
      bucket: 'ivu-test-files',
      region: 'us-east-1',
      endpoint: 'http://localhost:4566',
    });
    const post = await storage.presignUpload({
      key: KEY,
      contentType: 'application/pdf',
      sizeBytes: 1234,
      expiresInSeconds: 300,
    });
    const policy = JSON.parse(Buffer.from(post.fields.Policy!, 'base64').toString('utf8')) as {
      expiration: string;
      conditions: Condition[];
    };

    const names = policy.conditions.map((condition) =>
      Array.isArray(condition)
        ? `${condition[0]}:${String(condition[1])}`
        : Object.keys(condition)[0]!,
    );
    expect(names.sort()).toEqual(
      [
        'Content-Type',
        'X-Amz-Algorithm',
        'X-Amz-Credential',
        'X-Amz-Date',
        'bucket',
        'content-length-range:1234',
        'eq:$Content-Type',
        'key',
      ].sort(),
    );
    expect(policy.conditions).toContainEqual({ bucket: 'ivu-test-files' });
    expect(policy.conditions).toContainEqual({ key: KEY });
    expect(policy.conditions).toContainEqual(['content-length-range', 1234, 1234]);
    expect(policy.conditions).toContainEqual(['eq', '$Content-Type', 'application/pdf']);
    // No tagging, ACL, redirect or key prefix field can be sent.
    const text = JSON.stringify(policy).toLowerCase();
    for (const forbidden of ['tagging', 'acl', 'redirect', 'starts-with']) {
      expect(text).not.toContain(forbidden);
    }
    expect(Object.keys(post.fields).sort()).toEqual(
      [
        'Content-Type',
        'Policy',
        'X-Amz-Algorithm',
        'X-Amz-Credential',
        'X-Amz-Date',
        'X-Amz-Signature',
        'bucket',
        'key',
      ].sort(),
    );
    storage.client.destroy();
  });
});
