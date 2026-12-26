/**
 * The preview backend of tenant file uploads (task 6; screen plan FE-5b): the file record, its
 * presigned POST and the completion. The preview has no storage and no scanner: a completed
 * file becomes `available` at once, except one whose SHA-256 starts with `0000`, which is
 * rejected as infected so the screens can show that state. Never part of a production build.
 */
import type { FileRecord } from '@ivu/contracts';
import type { Api } from '@/lib/api';
import { ApiError, FRIENDLY } from '@/lib/errors';

const UPLOAD = 'core.file.upload';
/** The upload rules of the purposes the preview uses (apps/api file-purposes.ts). */
const PURPOSES: Partial<
  Record<string, { uploaders: string[]; types: string[]; maxBytes: number }>
> = {
  'franchise.staff_check': {
    uploaders: ['core.membership.manage'],
    types: ['application/pdf', 'image/png', 'image/jpeg'],
    maxBytes: 10 * 1024 * 1024,
  },
};
const delay = <T>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms));

let files = new Map<string, FileRecord>();
const done = new Map<string, string>();

/** Tests call this so one test's changes do not leak into the next. */
export const resetFilesStore = () => {
  files = new Map();
  done.clear();
};

/** The tenant of the session, with the upload code, or a refusal. */
function allow(viewer: { tenantId?: string; permissions: string[] }): string {
  if (!viewer.tenantId) throw new ApiError(404, 'We could not find this.');
  if (!viewer.permissions.includes(UPLOAD))
    throw new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
  return viewer.tenantId;
}

/**
 * True when a file may be named as evidence, as the API's assertCheckedFile: this tenant's,
 * of this purpose, available after the scan, and uploaded by the caller.
 */
export const isCheckedFile = (tenantId: string, id: string, purpose: string, personId: string) => {
  const f = files.get(id);
  return Boolean(
    f &&
    f.tenantId === tenantId &&
    f.purpose === purpose &&
    f.status === 'available' &&
    f.uploadedBy === personId,
  );
};

type FileCalls = Pick<
  Api,
  'createTenantFile' | 'completeTenantFile' | 'tenantFile' | 'sendToStorage'
>;

/** The tenant file calls of the preview backend. */
export const filesMockApi: FileCalls = {
  // The preview has no storage: the bytes stay in the browser.
  sendToStorage: async () => {
    await delay(null, 60);
  },
  createTenantFile: async (viewer, body, key) => {
    await delay(null);
    const tenantId = allow(viewer);
    // As file-purposes.ts for franchise.staff_check: who may upload, which types, how big.
    const rule = PURPOSES[body.purpose];
    if (!rule || !rule.uploaders.some((code) => viewer.permissions.includes(code)))
      throw new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
    if (!rule.types.includes(body.contentType) || body.sizeBytes > rule.maxBytes)
      throw new ApiError(422, 'This file type or size is not allowed here.');
    const scoped = `${tenantId}:${key}`;
    const id = done.get(scoped) ?? crypto.randomUUID();
    done.set(scoped, id);
    const record: FileRecord = files.get(id) ?? {
      id,
      tenantId,
      purpose: body.purpose,
      contentType: body.contentType,
      sizeBytes: body.sizeBytes,
      sha256: body.sha256,
      classification: 'confidential',
      retentionCategory: 'preview',
      status: 'awaiting_upload',
      scanStatus: 'pending',
      rejectionReason: null,
      uploadedBy: viewer.personId,
      createdAt: new Date().toISOString(),
      uploadExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      uploadedAt: null,
      scannedAt: null,
    };
    files.set(id, record);
    return {
      file: structuredClone(record),
      upload: {
        method: 'POST',
        url: 'https://files.example.com/upload',
        fields: { key: 'server-chosen', policy: 'preview' },
        expiresAt: record.uploadExpiresAt,
      },
    };
  },
  completeTenantFile: async (viewer, fileId) => {
    await delay(null);
    const tenantId = allow(viewer);
    const record = files.get(fileId);
    // Only the uploader completes their own upload.
    if (!record || record.tenantId !== tenantId || record.uploadedBy !== viewer.personId)
      throw new ApiError(404, 'We could not find this.');
    const now = new Date().toISOString();
    const rejected = record.sha256.startsWith('0000');
    Object.assign(record, {
      status: rejected ? 'rejected' : 'available',
      scanStatus: rejected ? 'infected' : 'clean',
      rejectionReason: rejected ? 'infected' : null,
      uploadedAt: now,
      scannedAt: now,
    });
    return structuredClone(record);
  },
  tenantFile: async (viewer, fileId) => {
    await delay(null);
    // As the API: reading a file needs core.file.read, not the upload code.
    if (!viewer.tenantId) throw new ApiError(404, 'We could not find this.');
    if (!viewer.permissions.includes('core.file.read'))
      throw new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
    const record = files.get(fileId);
    // As the API: only the uploader reads their file (404 for anyone else).
    if (!record || record.tenantId !== viewer.tenantId || record.uploadedBy !== viewer.personId)
      throw new ApiError(404, 'We could not find this.');
    return structuredClone(record);
  },
};
