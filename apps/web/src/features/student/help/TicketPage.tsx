'use client';

import { useState } from 'react';
import { Banner, Button, StatusChip, TextArea } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { NotFoundPage } from '@/features/not-found/NotFoundPage';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useParams } from '@/lib/router';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { useMyTicket, useRefresh } from './queries';
import { TICKET_STATUS, TOPIC } from './words';

/**
 * One of the person's own requests (`GET /v1/me/tickets/{id}`): its messages, a reply while it is
 * open, and withdrawing it with the row version read. A ticket that is not the person's own answers
 * 404 and shows "not found".
 */
export function TicketPage() {
  const { id = '' } = useParams();
  const q = useMyTicket(id);
  const refresh = useRefresh();
  const [error, setError] = useState('');
  if (q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 400))
    return <NotFoundPage />;
  const act = async (work: () => Promise<unknown>) => {
    setError('');
    try {
      await work();
      await refresh('tickets');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not send this. Try again.');
    }
  };
  return (
    <QueryState q={q}>
      {(t) => {
        const [label, tone] = TICKET_STATUS[t.status];
        const open = t.status !== 'closed';
        return (
          <>
            <h1>{TOPIC[t.topic]}</h1>
            <p>
              <StatusChip tone={tone}>{label}</StatusChip>
            </p>
            <ol className="app-group" aria-label="Messages">
              {t.messages.map((m) => (
                <li key={m.id}>
                  <strong>{m.from === 'requester' ? 'You' : 'Support team'}</strong>{' '}
                  <span className="muted">{formatDateTime(m.createdAt)}</span>
                  <p>{m.text ?? 'This message is no longer kept.'}</p>
                </li>
              ))}
            </ol>
            {error ? (
              <Banner tone="danger" title="This was not sent.">
                {error}
              </Banner>
            ) : null}
            {open ? <ReplyBox ticketId={t.id} rowVersion={t.rowVersion} act={act} /> : null}
            <div>
              <Button href="/app/help">Go back to help</Button>
            </div>
          </>
        );
      }}
    </QueryState>
  );
}

/** A reply to an open request, and withdrawing it with the row version read. */
function ReplyBox(p: {
  ticketId: string;
  rowVersion: number;
  act: (work: () => Promise<unknown>) => Promise<void>;
}) {
  const viewer = useViewer();
  const replyKey = useIdempotencyKey();
  const withdrawKey = useIdempotencyKey();
  const [text, setText] = useState('');
  // Each sent reply starts a new key, so the same words sent again on purpose are a new message.
  const [sent, setSent] = useState(0);
  return (
    <>
      <TextArea label="Your reply" value={text} onChange={setText} />
      <div className="row">
        <Button
          variant="primary"
          disabled={!text.trim()}
          onClick={() =>
            void p.act(async () => {
              const body = text.trim();
              await api.addTicketMessage(
                viewer,
                p.ticketId,
                body,
                replyKey([p.ticketId, sent, body]),
              );
              setText('');
              setSent((n) => n + 1);
            })
          }
        >
          Send reply
        </Button>
        <Button
          onClick={() =>
            void p.act(() =>
              api.withdrawTicket(
                viewer,
                p.ticketId,
                p.rowVersion,
                withdrawKey([p.ticketId, p.rowVersion]),
              ),
            )
          }
        >
          Withdraw my request
        </Button>
      </div>
    </>
  );
}
