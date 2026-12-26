'use client';

import type { OwnLetter } from '@ivu/contracts';
import { useState } from 'react';
import { Banner, Button, DataTable, Select, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { buttonHref } from '@/lib/safeHref';
import { QueryState } from '@/lib/QueryState';
import { useMyPrograms } from '@/lib/useApi';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { useMyLetters, useRefresh } from './queries';
import { LETTER_STATUS, PURPOSES } from './words';

type Row = OwnLetter & Record<string, unknown>;

/**
 * Enrolment letters (CMS-SIS-07; task 58): the student asks for a letter about an active
 * programme enrollment; the registrar issues or refuses it, and an issued letter downloads through
 * a short-lived link once its file has passed the checks.
 */
export function LettersSection() {
  const q = useMyLetters();
  const viewer = useViewer();
  const [failed, setFailed] = useState('');
  const download = async (id: string) => {
    setFailed('');
    try {
      const link = await api.letterLink(viewer, id);
      // Only a safe link is followed, never a `javascript:` or look-alike address (ASVS V5.1.5).
      const href = buttonHref(link.url);
      if (!href) throw new Error('unsafe letter link');
      window.location.assign(href);
    } catch (e) {
      setFailed(e instanceof ApiError ? e.message : 'We could not open the letter. Try again.');
    }
  };
  return (
    <section className="app-group" aria-labelledby="help-letters">
      <h2 id="help-letters">Enrolment letters</h2>
      <QueryState q={q}>
        {(list) =>
          list.items.length === 0 ? (
            <p className="muted">No letters yet.</p>
          ) : (
            <LetterTable rows={list.items as Row[]} download={download} />
          )
        }
      </QueryState>
      {failed ? (
        <Banner tone="danger" title="The letter did not open.">
          {failed}
        </Banner>
      ) : null}
      {viewer.permissions.includes('sis.letter.request') ? <RequestLetter /> : null}
    </section>
  );
}

function LetterTable({ rows, download }: { rows: Row[]; download: (id: string) => void }) {
  return (
    <DataTable<Row>
      caption="Enrolment letters"
      rows={rows}
      columns={[
        {
          key: 'purpose',
          label: 'For',
          render: (l) => PURPOSES.find((p) => p.value === l.purpose)?.label ?? '',
        },
        { key: 'requestedAt', label: 'Asked', render: (l) => formatDate(l.requestedAt) },
        {
          key: 'status',
          label: 'Status',
          render: (l) => {
            const [label, tone] = LETTER_STATUS[l.status];
            return <StatusChip tone={tone}>{label}</StatusChip>;
          },
        },
        {
          key: 'id',
          label: 'Letter',
          render: (l) =>
            l.downloadable ? (
              <Button onClick={() => download(l.id)}>Download</Button>
            ) : l.status === 'issued' ? (
              <span className="muted">Being checked</span>
            ) : null,
        },
      ]}
    />
  );
}

/** Asks for a letter about one of the student's active programme enrollments, chosen if several. */
function RequestLetter() {
  const programs = useMyPrograms();
  const refresh = useRefresh();
  const keyFor = useIdempotencyKey();
  const [purpose, setPurpose] = useState('');
  const [chosen, setChosen] = useState('');
  // Each letter asked for starts a new key, so asking again on purpose is a new request.
  const [asked, setAsked] = useState(0);
  const [message, setMessage] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  const active = (programs.data ?? []).filter((p) => p.status === 'active');
  const enrollment = active.length === 1 ? active[0] : active.find((p) => p.id === chosen);
  const ask = async () => {
    if (!enrollment || !purpose) return;
    const body = { programEnrollmentId: enrollment.id, purpose: purpose as OwnLetter['purpose'] };
    setMessage(null);
    try {
      await api.requestOwnEnrolmentLetter(body, keyFor([asked, body]));
      await refresh('letters');
      setAsked((n) => n + 1);
      setMessage({ tone: 'success', text: 'The registrar will issue your letter.' });
      setPurpose('');
    } catch (e) {
      setMessage({
        tone: 'danger',
        text: e instanceof ApiError ? e.message : 'We could not send this. Try again.',
      });
    }
  };
  if (active.length === 0) return null;
  return (
    <>
      {active.length > 1 ? (
        <Select
          label="Which programme is it about?"
          options={active.map((p) => ({ value: p.id, label: p.programName }))}
          value={chosen}
          onChange={setChosen}
        />
      ) : (
        <p className="muted">The letter is about {active[0]?.programName}.</p>
      )}
      <Select
        label="What is the letter for?"
        options={PURPOSES}
        value={purpose}
        onChange={setPurpose}
      />
      <div>
        <Button onClick={() => void ask()} disabled={!purpose || !enrollment}>
          Ask for a letter
        </Button>
      </div>
      {message ? (
        <Banner tone={message.tone} title={message.tone === 'success' ? 'Asked.' : 'Not sent.'}>
          {message.text}
        </Banner>
      ) : null}
    </>
  );
}
