'use client';

import type { FileContentType, FilePurpose, FileRecord } from '@ivu/contracts';
import { useState } from 'react';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';

// The shared tenant file upload of staff forms (task 6; screen plan FE-5b): the API makes the
// file record and a presigned POST, the browser sends the bytes straight to storage (only the
// configured upload origin, which the Content Security Policy allows), the API is told it is
// done, and, for a caller who may read files, the form waits for the malware scan. Only an
// `available` file counts as evidence; the API checks that on save in every case.

/** The types a staff evidence file may have (the files module allows only these). */
export const EVIDENCE_TYPES: readonly FileContentType[] = [
  'application/pdf',
  'image/png',
  'image/jpeg',
];
/** The largest evidence file (10 MiB, the staff-check purpose's limit). */
export const MAX_EVIDENCE_BYTES = 10 * 1024 * 1024;
/** How long to wait for the scan before asking the person to try again later. */
const SCAN_WAIT_MS = 30_000;
const SCAN_POLL_MS = 1_500;

/** Where one upload stands. */
export type UploadState =
  | { kind: 'idle' }
  | { kind: 'working'; step: 'sending' | 'scanning' }
  /** `checked` is false when the caller may not read the file: the form's save waits for the scan. */
  | { kind: 'ready'; file: FileRecord; name: string; checked: boolean }
  | { kind: 'failed'; message: string };

/** SHA-256 of the bytes, lower-case hex, as the API checks it. */
export async function sha256Hex(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Why a chosen file cannot be sent, or null. */
export function fileProblem(file: File): string | null {
  if (!(EVIDENCE_TYPES as readonly string[]).includes(file.type))
    return 'Choose a PDF, PNG or JPEG file.';
  if (file.size === 0) return 'This file is empty.';
  if (file.size > MAX_EVIDENCE_BYTES) return 'Choose a file of 10 MB or less.';
  return null;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls the file until the scan has decided, or gives up after a while. */
async function untilScanned(
  viewer: ReturnType<typeof useViewer>,
  fileId: string,
): Promise<FileRecord> {
  const deadline = Date.now() + SCAN_WAIT_MS;
  for (;;) {
    const file = await api.tenantFile(viewer, fileId);
    if (file.status === 'available' || file.status === 'rejected') return file;
    if (Date.now() > deadline)
      throw new ApiError(504, 'The file check is taking longer than usual. Try again in a minute.');
    await wait(SCAN_POLL_MS);
  }
}

/**
 * Uploads one evidence file for a purpose. Every attempt starts over with new idempotency keys,
 * so a second attempt makes a new record rather than replaying a refused one; an abandoned record
 * is never named as evidence and expires with its upload window (task 6).
 */
export function useTenantUpload(purpose: FilePurpose) {
  const viewer = useViewer();
  const [state, setState] = useState<UploadState>({ kind: 'idle' });

  const upload = async (file: File) => {
    const problem = fileProblem(file);
    if (problem) return setState({ kind: 'failed', message: problem });
    setState({ kind: 'working', step: 'sending' });
    try {
      const body = {
        purpose,
        contentType: file.type as FileContentType,
        sizeBytes: file.size,
        sha256: await sha256Hex(file),
      };
      const started = await api.createTenantFile(viewer, body, crypto.randomUUID());
      await api.sendToStorage(started.upload, file);
      const completed = await api.completeTenantFile(viewer, started.file.id, crypto.randomUUID());
      // Reading a file's status needs `core.file.read`, which an uploader may not hold (the
      // franchise administrator does not): then the form's save is the check, and the API
      // refuses the evidence until the scan has passed (franchise.evidence_not_checked).
      if (!viewer.permissions.includes('core.file.read'))
        return setState({ kind: 'ready', file: completed, name: file.name, checked: false });
      setState({ kind: 'working', step: 'scanning' });
      const checked = await untilScanned(viewer, started.file.id);
      if (checked.status === 'rejected')
        return setState({ kind: 'failed', message: 'The file check refused this file.' });
      setState({ kind: 'ready', file: checked, name: file.name, checked: true });
    } catch (e) {
      const message = e instanceof ApiError ? e.message : 'We could not upload this file.';
      setState({ kind: 'failed', message });
    }
  };

  return { state, upload, clear: () => setState({ kind: 'idle' }) };
}
