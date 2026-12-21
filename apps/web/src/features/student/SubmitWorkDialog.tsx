'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { Banner, Button, Dialog, FileField } from '@/design-system';
import { api } from '@/lib/api';

/** Props of SubmitWorkDialog. */
export interface SubmitWorkDialogProps {
  courseId: string;
  assignment: { id: string; title: string } | null;
  onClose: () => void;
}

/** Hands in the file for one assignment. */
export function SubmitWorkDialog({ courseId, assignment, onClose }: SubmitWorkDialogProps) {
  const qc = useQueryClient();
  const keyFor = useIdempotencyKey();
  const [files, setFiles] = useState<string[]>([]);
  const [err, setErr] = useState('');
  const send = useMutation({
    mutationFn: () =>
      api.submitAssignment(courseId, assignment!.id, files, keyFor([assignment!.id, files])),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['course', courseId] }),
  });
  const submit = () => {
    if (files.length === 0) {
      setErr('Add the file you want to hand in.');
      return;
    }
    setErr('');
    send.mutate();
  };
  const close = () => {
    setFiles([]);
    setErr('');
    send.reset();
    onClose();
  };

  return (
    <Dialog open={assignment !== null} title={`Submit: ${assignment?.title ?? ''}`} onClose={close}>
      {send.isSuccess ? (
        <div className="app-group">
          <Banner tone="success" title="We have your work.">
            Receipt {send.data.receipt}. You will get an email receipt. You can submit again until
            the due date.
          </Banner>
          <div>
            <Button variant="primary" onClick={close}>
              Close
            </Button>
          </div>
        </div>
      ) : (
        <div className="app-group">
          <FileField
            label="Your file"
            hint="PDF, Word or a zip file."
            files={files}
            error={err}
            onChange={(f) => {
              setFiles(f);
              setErr('');
            }}
          />
          {send.isError ? (
            <Banner tone="danger" title="We could not send your work.">
              Your file is still here. Check your connection and select Submit my work again. It
              will not be sent twice.
            </Banner>
          ) : null}
          <div className="row">
            <Button variant="primary" disabled={send.isPending} onClick={submit}>
              {send.isPending ? 'Sending…' : 'Submit my work'}
            </Button>
            <Button onClick={close}>Cancel</Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
