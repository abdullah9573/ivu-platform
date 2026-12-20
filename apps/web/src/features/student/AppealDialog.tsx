'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { Button, Dialog, TextArea, useToast } from '@/design-system';
import { api } from '@/lib/api';
import { useViewer } from '@/features/auth/useViewer';

/** A student asks for a released grade to be looked at again. A person who did not mark it decides. */
export function AppealDialog({
  subject,
  onClose,
}: {
  subject: string | null;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const viewer = useViewer();
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const keyFor = useIdempotencyKey();

  const send = async () => {
    if (reason.trim().length < 20) {
      setError('Tell us what you think is wrong, in a sentence or two.');
      return;
    }
    setBusy(true);
    const target = subject ?? 'Grade';
    try {
      const body = { subject: target, reason };
      await api.create('me/appeals', body, viewer, keyFor(body));
      await client.invalidateQueries({ queryKey: ['rows', 'me/appeals'] });
      toast('Appeal sent. A person who did not mark the work will review it.');
      setReason('');
      onClose();
    } catch {
      setError('We could not send this. Your text is kept. Try again in a moment.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={subject !== null} title="Appeal this grade" onClose={onClose}>
      <p>{subject}</p>
      <TextArea
        label="What do you think is wrong?"
        value={reason}
        onChange={setReason}
        error={error}
      />
      <div className="row">
        <Button variant="primary" onClick={send} disabled={busy}>
          {busy ? 'Sending' : 'Send appeal'}
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}
