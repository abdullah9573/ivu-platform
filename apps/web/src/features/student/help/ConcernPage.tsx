'use client';

import type { SafeguardingReportReceipt } from '@ivu/contracts';
import { useState } from 'react';
import { Banner, Button, RadioGroup, TextArea } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';

/**
 * Report a safeguarding concern as a student or applicant (OPS-09, REG-04; task 45). It goes to
 * the designated safeguarding officers; the reporter sees only the report's status, never the
 * officer, the notes or the outcome.
 */
export function ConcernPage() {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [priority, setPriority] = useState<'standard' | 'high'>('standard');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<SafeguardingReportReceipt | null>(null);
  const send = async () => {
    if (!text.trim()) return setError('Say what happened.');
    const body = { priority, description: text.trim() };
    setError('');
    try {
      setReceipt(await api.reportConcern(viewer, body, keyFor(body)));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not send this. Try again.');
    }
  };
  if (receipt)
    return (
      <>
        <h1>Your report is with a safeguarding officer</h1>
        <p>
          Sent {formatDateTime(receipt.createdAt)}. Reference {receipt.id.slice(0, 8)}. Status:{' '}
          {receipt.status === 'open' ? 'open' : 'closed'}. An officer reads every report and may
          contact you.
        </p>
        <Button href="/app/help">Go back to help</Button>
      </>
    );
  return (
    <>
      <h1>Report a safeguarding concern</h1>
      <Banner tone="warning" title="If someone is in immediate danger">
        Call your local emergency number first, then report it here.
      </Banner>
      <RadioGroup
        legend="How urgent is it?"
        options={[
          { value: 'standard', label: 'I am worried, but no one is in danger right now' },
          { value: 'high', label: 'Someone may be at risk soon' },
        ]}
        value={priority}
        onChange={(v) => setPriority(v as 'standard' | 'high')}
      />
      <TextArea label="What happened?" value={text} onChange={setText} rows={6} />
      {error ? (
        <Banner tone="danger" title="This was not sent.">
          {error}
        </Banner>
      ) : null}
      <div>
        <Button variant="primary" onClick={() => void send()}>
          Send the report
        </Button>
      </div>
    </>
  );
}
