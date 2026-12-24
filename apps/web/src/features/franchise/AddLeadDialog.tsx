'use client';

import { useState } from 'react';
import { Button, Checkbox, Dialog, Select, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { useLeadForm } from '@/lib/useApi';
import type { ConsentMethod, CreateLeadRequest, LeadForm } from './model';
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

type Values = typeof blank;
type Setter = (k: keyof Values) => (v: string) => void;

function validateLead(v: Values, consent: boolean) {
  const f: Record<string, string> = {};
  if (!v.givenName.trim()) f.givenName = 'Enter the given name.';
  if (!v.familyName.trim()) f.familyName = 'Enter the family name.';
  if (!/^\S+@\S+\.\S+$/.test(v.email.trim()))
    f.email = 'Enter an email address, like name@example.com.';
  if (!v.catalogEntryId) f.catalogEntryId = 'Choose a programme.';
  if (!v.campaignSource) f.campaignSource = 'Choose where the person heard of us.';
  if (!consent) f.consent = 'Ask the person for consent first. Without it, do not add them.';
  if (!v.method) f.method = 'Choose how they agreed.';
  return f;
}

function IdentityFields({ v, e, set }: { v: Values; e: Record<string, string>; set: Setter }) {
  return (
    <>
      <TextField
        label="Given name"
        value={v.givenName}
        error={e.givenName}
        autoComplete="off"
        onChange={(ev) => set('givenName')(ev.target.value)}
      />
      <TextField
        label="Family name"
        value={v.familyName}
        error={e.familyName}
        autoComplete="off"
        onChange={(ev) => set('familyName')(ev.target.value)}
      />
      <TextField
        label="Email"
        type="email"
        value={v.email}
        error={e.email}
        autoComplete="off"
        onChange={(ev) => set('email')(ev.target.value)}
      />
    </>
  );
}

function ConsentFields({
  v,
  e,
  consent,
  form,
  set,
  setConsent,
}: {
  v: Values;
  e: Record<string, string>;
  consent: boolean;
  form: { data?: LeadForm };
  set: Setter;
  setConsent: (c: boolean) => void;
}) {
  const entries = (form.data?.catalogEntries ?? []).map((c) => ({ value: c.id, label: c.title }));
  const notice = form.data?.notice;
  const hint = notice
    ? `They were shown the notice "${notice.title}", version ${notice.versionNo}.`
    : undefined;
  return (
    <>
      <Select
        label="Programme"
        value={v.catalogEntryId}
        error={e.catalogEntryId}
        onChange={set('catalogEntryId')}
        options={entries}
      />
      <Select
        label="Where they heard of us"
        value={v.campaignSource}
        error={e.campaignSource}
        onChange={set('campaignSource')}
        options={[...LEAD_SOURCES]}
      />
      <Checkbox
        label="The person agreed to be contacted by this franchise about IVU programmes"
        hint={hint}
        checked={consent}
        error={e.consent}
        onChange={setConsent}
      />
      <Select
        label="How they agreed"
        value={v.method}
        error={e.method}
        onChange={set('method')}
        options={METHODS}
      />
    </>
  );
}

function useSubmitLead(onDone: () => void) {
  const viewer = useViewer();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const [key, afterError] = useWriteKey();
  const submit = async (v: Values, noticeVersionId: string) => {
    setBusy(true);
    setFailed('');
    try {
      const body: CreateLeadRequest = {
        givenName: v.givenName.trim(),
        familyName: v.familyName.trim(),
        email: v.email.trim(),
        catalogEntryId: v.catalogEntryId,
        campaignSource: v.campaignSource,
        consent: { noticeVersionId, method: v.method as ConsentMethod },
      };
      await api.createLead(viewer, body, key);
      onDone();
    } catch (err) {
      afterError(err);
      setFailed(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return { busy, failed, submit };
}

/** Dialog for adding a new franchise lead with consent (OPS-02). */
export function AddLeadDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const form = useLeadForm();
  const [values, setValues] = useState(blank);
  const [consent, setConsent] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { busy, failed, submit } = useSubmitLead(onDone);
  const set: Setter = (name) => (val) => setValues((x) => ({ ...x, [name]: val }));
  const send = () => {
    const found = validateLead(values, consent);
    setErrors(found);
    const notice = form.data?.notice;
    if (!Object.keys(found).length && notice) void submit(values, notice.noticeVersionId);
  };
  return (
    <Dialog open title="Add a lead" onClose={onClose}>
      <IdentityFields v={values} e={errors} set={set} />
      <ConsentFields
        v={values}
        e={errors}
        consent={consent}
        form={form}
        set={set}
        setConsent={setConsent}
      />
      {form.data && !form.data.notice ? (
        <Failed message="No consent notice is published yet, so new leads cannot be added." />
      ) : null}
      {form.error ? (
        <Failed message="We could not load the programmes and the consent notice. Close this and try again." />
      ) : null}
      {failed ? <Failed message={failed} /> : null}
      <div className="row">
        <Button variant="primary" onClick={send} disabled={busy || !form.data?.notice}>
          {busy ? 'Sending' : form.data ? 'Add lead' : 'Loading'}
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}
