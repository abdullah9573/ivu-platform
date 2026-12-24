'use client';

import { useState } from 'react';
import { Button, Checkbox, Dialog, Select, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { useLeadForm } from '@/lib/useApi';
import type { ConsentMethod, CreateLeadRequest } from './model';
import { errorText, Failed, useWriteKey } from './ui';

/** Campaign source codes and labels shared by `AddLeadDialog` and `LeadsPage`. */
export const LEAD_SOURCES = [
  { value: 'website', label: 'Website' },
  { value: 'open_day', label: 'Open day' },
  { value: 'referral', label: 'Referral' },
  { value: 'social_media', label: 'Social media' },
  { value: 'event', label: 'Event' },
  { value: 'other', label: 'Other' },
] as const;

const blank = {
  givenName: '',
  familyName: '',
  email: '',
  catalogEntryId: '',
  campaignSource: '',
  method: '',
};

const METHODS: { value: ConsentMethod; label: string }[] = [
  { value: 'recorded_verbal', label: 'They said yes on a recorded call' },
  { value: 'paper', label: 'They signed a paper form' },
  { value: 'web', label: 'They agreed on a web form' },
];

/** Dialog for adding a new franchise lead with consent (OPS-02). */
export function AddLeadDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const viewer = useViewer();
  const form = useLeadForm();
  const [values, setValues] = useState(blank);
  const [consent, setConsent] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const [key, afterError] = useWriteKey();
  const set = (name: keyof typeof blank) => (v: string) => setValues((x) => ({ ...x, [name]: v }));

  const send = async () => {
    const found: Record<string, string> = {};
    if (!values.givenName.trim()) found.givenName = 'Enter the given name.';
    if (!values.familyName.trim()) found.familyName = 'Enter the family name.';
    if (!/^\S+@\S+\.\S+$/.test(values.email.trim())) found.email = 'Enter an email address, like name@example.com.';
    if (!values.catalogEntryId) found.catalogEntryId = 'Choose a programme.';
    if (!values.campaignSource) found.campaignSource = 'Choose where the person heard of us.';
    if (!consent) found.consent = 'Ask the person for consent first. Without it, do not add them.';
    if (!values.method) found.method = 'Choose how they agreed.';
    setErrors(found);
    const notice = form.data?.notice;
    if (Object.keys(found).length || !notice) return;
    setBusy(true); setFailed('');
    try {
      const body: CreateLeadRequest = {
        givenName: values.givenName.trim(), familyName: values.familyName.trim(), email: values.email.trim(),
        catalogEntryId: values.catalogEntryId, campaignSource: values.campaignSource,
        consent: { noticeVersionId: notice.noticeVersionId, method: values.method as ConsentMethod },
      };
      await api.createLead(viewer, body, key); onDone();
    } catch (e) { afterError(e); setFailed(errorText(e)); } finally { setBusy(false); }
  };

  return (
    <Dialog open title="Add a lead" onClose={onClose}>
      <TextField label="Given name" value={values.givenName} error={errors.givenName} autoComplete="off" onChange={(e) => set('givenName')(e.target.value)} />
      <TextField label="Family name" value={values.familyName} error={errors.familyName} autoComplete="off" onChange={(e) => set('familyName')(e.target.value)} />
      <TextField label="Email" type="email" value={values.email} error={errors.email} autoComplete="off" onChange={(e) => set('email')(e.target.value)} />
      <Select label="Programme" value={values.catalogEntryId} error={errors.catalogEntryId} onChange={set('catalogEntryId')} options={(form.data?.catalogEntries ?? []).map((c) => ({ value: c.id, label: c.title }))} />
      <Select label="Where they heard of us" value={values.campaignSource} error={errors.campaignSource} onChange={set('campaignSource')} options={[...LEAD_SOURCES]} />
      <Checkbox label="The person agreed to be contacted by this franchise about IVU programmes" hint={form.data?.notice ? `They were shown the notice "${form.data.notice.title}", version ${form.data.notice.versionNo}.` : undefined} checked={consent} error={errors.consent} onChange={setConsent} />
      <Select label="How they agreed" value={values.method} error={errors.method} onChange={set('method')} options={METHODS} />
      {form.data && !form.data.notice ? <Failed message="No consent notice is published yet, so new leads cannot be added." /> : null}
      {form.error ? <Failed message="We could not load the programmes and the consent notice. Close this and try again." /> : null}
      {failed ? <Failed message={failed} /> : null}
      <div className="row">
        <Button variant="primary" onClick={() => void send()} disabled={busy || !form.data?.notice}>{busy ? 'Sending' : form.data ? 'Add lead' : 'Loading'}</Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}
