'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { Banner, Button, Dialog, Select, Tabs, TextArea } from '@/design-system';
import { ResourcePage, type ResourceSpec } from '@/features/portals/ResourcePage';
import { api } from '@/lib/api';
import { useViewer } from '@/features/auth/useViewer';

const SPECS: Record<string, ResourceSpec> = {
  appeals: {
    resource: 'me/appeals',
    title: 'Appeals',
    intro: '',
    columns: [
      { key: 'subject', label: 'About' },
      { key: 'filed', label: 'Filed', kind: 'date' },
      { key: 'status', label: 'Status', kind: 'status' },
    ],
    emptyTitle: 'You have no appeals',
    emptyText: 'To appeal a grade, open Grades and choose the result.',
  },
  documents: {
    resource: 'me/documents',
    title: 'Letters and transcripts',
    intro: '',
    columns: [
      { key: 'subject', label: 'Document' },
      { key: 'requested', label: 'Requested', kind: 'date' },
      { key: 'status', label: 'Status', kind: 'status' },
    ],
    emptyTitle: 'No requests yet',
    emptyText: 'Ask for a letter or transcript and it appears here.',
  },
  support: {
    resource: 'me/tickets',
    title: 'Support',
    intro: '',
    columns: [
      { key: 'subject', label: 'Subject' },
      { key: 'opened', label: 'Opened', kind: 'date' },
      { key: 'status', label: 'Status', kind: 'status' },
    ],
    emptyTitle: 'No questions yet',
    emptyText: 'Ask us anything. A person replies.',
  },
};

const TABS = [
  { id: 'documents', label: 'Letters and transcripts' },
  { id: 'support', label: 'Support' },
  { id: 'appeals', label: 'Appeals' },
];

/** Documents, support tickets and appeals of the student. */
export function RequestsPage() {
  const client = useQueryClient();
  const viewer = useViewer();
  const [tab, setTab] = useState('documents');
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState('Official transcript');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState('');
  const keyFor = useIdempotencyKey();
  // Counts what was sent, so asking the same thing again later is a new request.
  const [round, setRound] = useState(0);
  const spec = SPECS[tab] as ResourceSpec;

  const canAdd = tab !== 'appeals';
  const submit = async () => {
    setBusy(true);
    const isDoc = tab === 'documents';
    const body = { subject: isDoc ? kind : text || 'Question' };
    await api.create(spec.resource, body, viewer, keyFor([round, spec.resource, body]));
    await client.invalidateQueries({ queryKey: ['rows', spec.resource] });
    setRound((n) => n + 1);
    setBusy(false);
    setOpen(false);
    setText('');
    setSent(isDoc ? 'We are preparing your document.' : 'We received your question.');
  };

  return (
    <>
      <h1>Requests</h1>
      <p className="hero-text">
        Ask for a letter, get help, or follow an appeal. A person answers.
      </p>
      <Tabs
        label="Request type"
        tabs={TABS}
        current={tab}
        onChange={(t) => {
          setTab(t);
          setSent('');
        }}
      />
      {sent ? (
        <div role="status">
          <Banner tone="success" title={sent}>
            We will tell you here and by email when it changes.
          </Banner>
        </div>
      ) : null}
      {canAdd ? (
        <div>
          <Button variant="primary" onClick={() => setOpen(true)}>
            {tab === 'documents' ? 'Ask for a document' : 'Ask a question'}
          </Button>
        </div>
      ) : null}
      <ResourcePage spec={spec} bare />
      <Dialog
        open={open}
        title={tab === 'documents' ? 'Ask for a document' : 'Ask a question'}
        onClose={() => setOpen(false)}
      >
        {tab === 'documents' ? (
          <Select
            label="Document"
            value={kind}
            onChange={setKind}
            options={['Official transcript', 'Enrolment letter', 'Fee statement'].map((v) => ({
              value: v,
              label: v,
            }))}
          />
        ) : (
          <TextArea
            label="Your question"
            value={text}
            onChange={setText}
            hint="Say what you were trying to do."
          />
        )}
        <div className="row">
          <Button
            variant="primary"
            onClick={submit}
            disabled={busy || (tab === 'support' && !text.trim())}
          >
            {busy ? 'Sending' : 'Send request'}
          </Button>
          <Button onClick={() => setOpen(false)}>Cancel</Button>
        </div>
      </Dialog>
    </>
  );
}
