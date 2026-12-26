'use client';

import {
  TICKET_TOPICS,
  type MyTicketSummary,
  type OpenTicketRequest,
  type TicketTopic,
} from '@ivu/contracts';
import { useState } from 'react';
import { Banner, Button, Checkbox, DataTable, Select, StatusChip, TextArea } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useNavigate } from '@/lib/router';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { LettersSection } from './LettersSection';
import { useMyTickets, useRefresh } from './queries';
import { KINDS, TICKET_STATUS, TOPIC } from './words';

type Kind = (typeof KINDS)[number]['value'];
type Row = MyTicketSummary & Record<string, unknown>;

/**
 * Help (screen plan STU-08; CMS-SVC-02, REG-06): the person's own requests from `GET /v1/me/tickets`, a
 * form that opens one, the student's enrolment letters, and the way to report a safeguarding
 * concern. Every request goes to the team that handles it; the server routes it and starts its
 * response timers.
 */
export function HelpPage() {
  const q = useMyTickets();
  return (
    <>
      <h1>Help</h1>
      <Banner tone="info" title="Worried about someone's safety?">
        <a href="/app/help/concern">Report a safeguarding concern</a>. A trained officer reads every
        report. If someone is in immediate danger, call your local emergency number first.
      </Banner>
      <section className="app-group" aria-labelledby="help-requests">
        <h2 id="help-requests">Your requests</h2>
        <QueryState q={q}>
          {(page) =>
            page.items.length === 0 ? (
              <p className="muted">No requests yet.</p>
            ) : (
              <TicketTable rows={page.items as Row[]} />
            )
          }
        </QueryState>
      </section>
      <NewRequest />
      <LettersSection />
    </>
  );
}

/** The person's own requests, newest first. */
function TicketTable({ rows }: { rows: Row[] }) {
  return (
    <DataTable<Row>
      caption="Your requests"
      rows={rows}
      columns={[
        {
          key: 'topic',
          label: 'About',
          render: (t) => (
            <a href={`/app/help/tickets/${encodeURIComponent(t.id)}`}>{TOPIC[t.topic]}</a>
          ),
        },
        { key: 'createdAt', label: 'Opened', render: (t) => formatDate(String(t.createdAt)) },
        {
          key: 'status',
          label: 'Status',
          render: (t) => {
            const [label, tone] = TICKET_STATUS[t.status];
            return <StatusChip tone={tone}>{label}</StatusChip>;
          },
        },
      ]}
    />
  );
}

/** The send step of a new request: the body, its key, then the request's own page. */
function useOpenRequest() {
  const viewer = useViewer();
  const navigate = useNavigate();
  const refresh = useRefresh();
  const keyFor = useIdempotencyKey();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async (body: OpenTicketRequest) => {
    setBusy(true);
    setError('');
    try {
      const opened = await api.openTicket(viewer, body, keyFor(body));
      await refresh('tickets');
      navigate(`/app/help/tickets/${encodeURIComponent(opened.id)}`);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not send this. Try again.');
      setBusy(false);
    }
  };
  return { send, error, setError, busy };
}

/** Opens a request: what kind, its topic, and what the person needs. */
function NewRequest() {
  const { send: open, error, setError, busy } = useOpenRequest();
  const [kind, setKind] = useState<Kind>('support');
  const [topic, setTopic] = useState('');
  const [text, setText] = useState('');
  const [aboutCentre, setAboutCentre] = useState(false);
  const topics = (TICKET_TOPICS[kind] as readonly TicketTopic[]).map((t) => ({
    value: t,
    label: TOPIC[t] ?? t,
  }));
  const send = () => {
    if (!topic || !text.trim()) return setError('Choose a topic and say what you need.');
    void open({
      kind,
      topic,
      priority: 'standard',
      description: text.trim(),
      // A complaint about the person's own centre goes to HQ; the centre never sees it (REG-06).
      ...(kind === 'complaint' && aboutCentre ? { aboutMyFranchise: true } : {}),
    });
  };
  return (
    <section className="app-group" aria-labelledby="help-new">
      <h2 id="help-new">Ask for help</h2>
      <Select
        label="What is it?"
        options={KINDS}
        value={kind}
        onChange={(v) => {
          setKind(v as Kind);
          setTopic('');
        }}
      />
      <Select label="Topic" options={topics} value={topic} onChange={setTopic} />
      {kind === 'complaint' ? (
        <Checkbox
          label="It is about my centre"
          hint="Headquarters handles it, and your centre never sees it."
          checked={aboutCentre}
          onChange={setAboutCentre}
        />
      ) : null}
      <TextArea label="What do you need?" value={text} onChange={setText} rows={5} />
      {error ? (
        <Banner tone="danger" title="This was not sent.">
          {error}
        </Banner>
      ) : null}
      <div>
        <Button variant="primary" onClick={send} disabled={busy}>
          Send my request
        </Button>
      </div>
    </section>
  );
}
