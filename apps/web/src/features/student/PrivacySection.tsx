'use client';

import type { CreateSelfPrivacyRequestRequest, SelfPrivacyRequest } from '@ivu/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, Checkbox, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError, httpBlob } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { ownKey } from './help/queries';

type Kind = SelfPrivacyRequest['kind'];
type Field = NonNullable<CreateSelfPrivacyRequestRequest['rectifyFields']>[number];

const KIND: Record<Kind, string> = {
  access: 'A copy of my data',
  rectify: 'A correction',
  erase: 'Deleting my data',
};

const STATUS: Record<
  SelfPrivacyRequest['status'],
  [string, 'info' | 'warning' | 'success' | 'danger']
> = {
  received: ['Received', 'info'],
  in_progress: ['Being handled', 'info'],
  awaiting_approval: ['Being checked', 'warning'],
  approved: ['Approved', 'success'],
  completed: ['Done', 'success'],
  rejected: ['Refused', 'danger'],
};

const FIELDS: { value: Field; label: string }[] = [
  { value: 'given_name', label: 'Given name' },
  { value: 'family_name', label: 'Family name' },
  { value: 'preferred_name', label: 'Preferred name' },
  { value: 'date_of_birth', label: 'Date of birth' },
  { value: 'email', label: 'Email' },
  { value: 'phone', label: 'Phone' },
  { value: 'address', label: 'Address' },
  { value: 'nationality', label: 'Nationality' },
  { value: 'other', label: 'Something else' },
];

/**
 * Privacy and my data (SEC-08; task 46): the person's own requests on `/v1/me/privacy-requests`,
 * asking for a copy, a correction (which parts, never the values) or an erasure, and downloading a
 * released copy through its single-use link. The privacy officers decide every request; a lawful
 * reason to keep some data is theirs to apply.
 */
export function PrivacySection() {
  const viewer = useViewer();
  const q = useQuery({
    queryKey: ownKey(viewer.personId, 'privacy-requests'),
    queryFn: () => api.myPrivacyRequests(viewer),
    retry: false,
  });
  return (
    <>
      <QueryState q={q}>
        {(page) =>
          page.items.length === 0 ? (
            <p className="muted">You have not asked for anything yet.</p>
          ) : (
            <ul className="schedule" aria-label="Your privacy requests">
              {page.items.map((r) => (
                <RequestRow key={r.id} request={r} />
              ))}
            </ul>
          )
        }
      </QueryState>
      <AskForm />
    </>
  );
}

/** The export link the contract allows (`ExportLinkSchema`): this request's export, one token. */
const EXPORT_PATH = /^\/v1\/me\/privacy-requests\/[0-9a-f-]{36}\/export\?token=[A-Za-z0-9_-]{43}$/;

/** Saves bytes as a file, and frees the copy in memory right after. */
function saveFile(blob: Blob, name: string) {
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 0);
}

/** One own request: what, when it is due, its status, and the download once released. */
function RequestRow({ request: r }: { request: SelfPrivacyRequest }) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [error, setError] = useState('');
  const [label, tone] = STATUS[r.status];
  const download = async () => {
    setError('');
    try {
      const link = await api.exportLink(viewer, r.id, keyFor([r.id, Date.now()]));
      // The link is an API path for this account only, read with the sign-in token; only the
      // contract's exact shape is followed, never another path (ASVS V5.1.3).
      if (!EXPORT_PATH.test(link.url)) throw new Error('unexpected export link');
      const bytes = await httpBlob(link.url.replace(/^\/v1/, ''));
      saveFile(new Blob([bytes], { type: 'application/json' }), 'ivu-privacy-export.json');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not download your data. Try again.');
    }
  };
  return (
    <li>
      <span>
        {KIND[r.kind]}
        {r.rectifyFields?.length
          ? ` (${r.rectifyFields.map((f) => FIELDS.find((x) => x.value === f)?.label ?? f).join(', ')})`
          : ''}{' '}
        · asked {formatDate(r.receivedAt)} · answer by {formatDate(r.dueAt)}
        {r.status === 'rejected' && r.refusalBasis
          ? ` · reason: ${r.refusalBasis.replaceAll('_', ' ')}`
          : ''}
      </span>
      <StatusChip tone={tone}>{label}</StatusChip>
      {r.exportAvailable ? <Button onClick={() => void download()}>Download my data</Button> : null}
      {error ? <span role="alert">{error}</span> : null}
    </li>
  );
}

/** Asks for a copy, a correction or an erasure. */
function AskForm() {
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const [fields, setFields] = useState<Field[]>([]);
  const [confirmErase, setConfirmErase] = useState(false);
  const [asked, setAsked] = useState(0);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const ask = async (body: CreateSelfPrivacyRequestRequest) => {
    setMessage(null);
    try {
      await api.askPrivacy(viewer, body, keyFor([asked, body]));
      setAsked((n) => n + 1);
      await client.invalidateQueries({ queryKey: ownKey(viewer.personId, 'privacy-requests') });
      setMessage({ ok: true, text: 'A privacy officer answers within the time shown.' });
    } catch (e) {
      setMessage({
        ok: false,
        text: e instanceof ApiError ? e.message : 'We could not send this.',
      });
    }
  };
  const toggle = (f: Field, on: boolean) =>
    setFields((cur) => (on ? [...cur, f] : cur.filter((x) => x !== f)));
  return (
    <>
      <div className="row">
        <Button onClick={() => void ask({ kind: 'access' })}>Ask for a copy of my data</Button>
        <Button onClick={() => setConfirmErase(true)}>Ask to delete my data</Button>
      </div>
      {confirmErase ? (
        <EraseConfirm
          yes={() => {
            setConfirmErase(false);
            void ask({ kind: 'erase' });
          }}
          no={() => setConfirmErase(false)}
        />
      ) : null}
      <RectifyFields fields={fields} toggle={toggle} />
      <div>
        <Button
          disabled={fields.length === 0}
          onClick={() => void ask({ kind: 'rectify', rectifyFields: fields })}
        >
          Ask for a correction
        </Button>
      </div>
      {message ? (
        <Banner tone={message.ok ? 'success' : 'danger'} title={message.ok ? 'Sent.' : 'Not sent.'}>
          {message.text}
        </Banner>
      ) : null}
    </>
  );
}

/** The second step before asking for an erasure, so a slip never sends one. */
function EraseConfirm({ yes, no }: { yes: () => void; no: () => void }) {
  return (
    <Banner tone="warning" title="Ask to delete your data?">
      A privacy officer checks the request. Records the law requires us to keep, such as your
      academic record, are kept. <Button onClick={yes}>Yes, ask to delete my data</Button>{' '}
      <Button onClick={no}>Cancel</Button>
    </Banner>
  );
}

/** Which parts of the record are wrong: codes only, never the values. */
function RectifyFields({
  fields,
  toggle,
}: {
  fields: Field[];
  toggle: (f: Field, on: boolean) => void;
}) {
  return (
    <fieldset className="ivu-radio">
      <legend>Ask for a correction: what is wrong?</legend>
      {FIELDS.map((f) => (
        <Checkbox
          key={f.value}
          label={f.label}
          checked={fields.includes(f.value)}
          onChange={(on) => toggle(f.value, on)}
        />
      ))}
    </fieldset>
  );
}
