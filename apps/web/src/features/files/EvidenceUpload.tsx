'use client';

import type { FilePurpose, FileRecord } from '@ivu/contracts';
import { useEffect, useId } from 'react';
import { Banner, Button } from '@/design-system';
import { useTenantUpload } from './useTenantUpload';

const STEP_TEXT = {
  sending: 'Uploading the file',
  scanning: 'Checking the file for viruses',
} as const;

/**
 * A file control for one evidence file of a staff form (task 6; screen plan FE-5b). It uploads
 * the chosen file at once and tells the form the file once it is uploaded (and, where the caller
 * may read files, checked), or nothing while it is not.
 * Accessible: a real file input with a label, and the progress and result announced politely.
 */
export function EvidenceUpload({
  purpose,
  label,
  hint,
  onReady,
}: {
  purpose: FilePurpose;
  label: string;
  hint?: string;
  onReady: (file: FileRecord | null) => void;
}) {
  const id = useId();
  const { state, upload, clear } = useTenantUpload(purpose);
  const ready = state.kind === 'ready' ? state.file : null;
  useEffect(() => onReady(ready), [ready, onReady]);

  return (
    <div className="ivu-field">
      {state.kind === 'ready' ? (
        <div className="row">
          <span>
            {label}: {state.name},{' '}
            {state.checked
              ? 'checked and ready'
              : 'uploaded; it is checked for viruses when you save'}
          </span>
          <Button onClick={clear}>Choose another file</Button>
        </div>
      ) : (
        <>
          <label className="ivu-label" htmlFor={id}>
            {label}
          </label>
          {hint ? <p className="muted">{hint}</p> : null}
          <input
            id={id}
            type="file"
            accept="application/pdf,image/png,image/jpeg"
            disabled={state.kind === 'working'}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void upload(file);
            }}
          />
        </>
      )}
      <div aria-live="polite">
        {state.kind === 'working' ? <p>{STEP_TEXT[state.step]}…</p> : null}
      </div>
      {state.kind === 'failed' ? (
        <Banner tone="danger" title="The file was not uploaded.">
          {state.message}
        </Banner>
      ) : null}
    </div>
  );
}
