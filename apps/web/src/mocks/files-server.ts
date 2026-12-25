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

type FileCalls = Pick<Api, 'createTenantFile' | 'completeTenantFile' | 'tenantFile'>;

/** The tenant file calls of the preview backend. */
export const filesMockApi: FileCalls = {
  createTenantFile: async (viewer, body, key) => {
    await delay(null);
    const tenantId = allow(viewer);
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
    if (!record || record.tenantId !== tenantId) throw new ApiError(404, 'We could not find this.');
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
    const record = files.get(fileId);
    if (!record || record.tenantId !== allow(viewer))
      throw new ApiError(404, 'We could not find this.');
    return structuredClone(record);
  },
};
