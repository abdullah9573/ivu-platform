'use client';

import type { SafeguardingReportReceipt } from '@ivu/contracts';
import { useState } from 'react';
import { Banner, Button, RadioGroup, TextArea } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { errorText, Failed, PageHead, useWriteKey } from './ui';

/** The longest description the API accepts (services safeguarding contract). */
const MAX_TEXT = 4000;

/** Words for a case's status; the reporter sees only this (never the officer's notes). */
const STATUS: Record<SafeguardingReportReceipt['status'], string> = {
  open: 'Received: a safeguarding officer is looking at it',
  closed: 'Closed by the safeguarding officer',
};

function Receipt({ receipt, onNew }: { receipt: SafeguardingReportReceipt; onNew: () => void }) {
  const viewer = useViewer();
  const [current, setCurrent] = useState(receipt);
  const [failed, setFailed] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    setBusy(true);
    setFailed('');
    try {
      setCurrent(await api.safeguardingReport(viewer, receipt.id));
    } catch (e) {
      setFailed(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="app-group" aria-labelledby="receipt-title">
      <div role="status">
        <Banner tone="success" title="Your report was sent">
          A safeguarding officer at IVU headquarters has it now. Nobody at your centre can read it.
        </Banner>
      </div>
      <h2 id="receipt-title">Your receipt</h2>
      <dl className="facts">
        <dt>Reference</dt>
        <dd>
          <code>{current.id}</code>
        </dd>
        <dt>Sent</dt>
        <dd>{formatDate(current.createdAt)}</dd>
        <dt>Status</dt>
        <dd>{STATUS[current.status]}</dd>
      </dl>
      <p className="muted">
        Keep the reference: this page does not list your reports. You can check the status here
        before you leave the page.
      </p>
      {failed ? <Failed message={failed} /> : null}
      <div className="row">
        <Button onClick={() => void refresh()} disabled={busy}>
          {busy ? 'Checking' : 'Check the status'}
        </Button>
        <Button onClick={onNew}>Report another concern</Button>
      </div>
    </section>
  );
}

/** The report form; it answers the receipt once the report is sent. */
function ReportForm({ onSent }: { onSent: (receipt: SafeguardingReportReceipt) => void }) {
  const viewer = useViewer();
  const [priority, setPriority] = useState<'high' | 'standard'>('standard');
  const [description, setDescription] = useState('');
  const [error, setError] = useState('');
  const [failed, setFailed] = useState('');
  const [busy, setBusy] = useState(false);
  const [key, afterError] = useWriteKey();

  const send = async () => {
    const text = description.trim();
    if (!text) return setError('Say what happened.');
    if (text.length > MAX_TEXT) return setError(`Keep it under ${MAX_TEXT} characters.`);
    setError('');
    setFailed('');
    setBusy(true);
    try {
      // The tenant only from the session (TEN-01); without one there is nowhere to report.
      const tenantId = viewer.tenantId;
      if (!tenantId) throw new ApiError(404, 'Choose your centre first, then report.');
      onSent(
        await api.createSafeguardingReport(viewer, tenantId, { priority, description: text }, key),
      );
    } catch (e) {
      afterError(e);
      setFailed(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="app-group">
      <RadioGroup
        legend="How urgent is it?"
        options={[
          { value: 'high', label: 'Someone may be in danger now or soon' },
          { value: 'standard', label: 'Not urgent, but it needs looking at' },
        ]}
        value={priority}
        onChange={(v) => setPriority(v as 'high' | 'standard')}
      />
      <TextArea
        label="What happened"
        hint="Say who, what, where and when, as far as you know. Do not add medical details."
        value={description}
        error={error}
        rows={8}
        onChange={setDescription}
      />
      {failed ? <Failed message={failed} /> : null}
      <div className="row">
        <Button variant="primary" onClick={() => void send()} disabled={busy}>
          {busy ? 'Sending' : 'Send report'}
        </Button>
      </div>
    </section>
  );
}

/**
 * Report a safeguarding concern as centre staff (SRS REG-04, OPS-09; screen plan SAF-01; design
 * system and screen design 07 page 12). The report goes to the HQ safeguarding officers, never to
 * the centre; the reporter sees a receipt with the status only. There is no list of reports
 * (no list route): the receipt is the only record the reporter keeps.
 */
export function SafeguardingReportPage() {
  const [receipt, setReceipt] = useState<SafeguardingReportReceipt | null>(null);
  return (
    <>
      <PageHead
        title="Report a safeguarding concern"
        sub="For anything that puts a student, a child or an adult at risk."
      />
      <Banner tone="warning" title="In an emergency">
        Call your local emergency services first. Then report it here.
      </Banner>
      {receipt ? (
        <Receipt receipt={receipt} onNew={() => setReceipt(null)} />
      ) : (
        <ReportForm onSent={setReceipt} />
      )}
    </>
  );
}
