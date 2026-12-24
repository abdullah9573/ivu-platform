'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Banner,
  Button,
  Checkbox,
  DataTable,
  Dialog,
  EmptyState,
  Select,
  TextField,
  type DataTableColumn,
} from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { useQueryParams } from '@/lib/router';
import { useLeadForm, useLeads } from '@/lib/useApi';
import {
  CONTACT_METHOD,
  DUPLICATE_CHECK,
  LEAD_STATUS,
  type ConsentMethod,
  type ContactMethod,
  type CreateLeadRequest,
  type Lead,
  type LeadCommand,
} from './model';
import { CentreTabs, StudentsTab } from './CentreTabs';
import {
  errorText,
  Failed,
  Loaded,
  LockedButton,
  PageHead,
  Saved,
  Status,
  refusedOutright,
  useWriteKey,
} from './ui';

/** How each lead command is offered. Whether it is offered is the server's decision. */
const COMMANDS: Record<LeadCommand, { label: string; title: string; text: string }> = {
  contacted: {
    label: 'Mark contacted',
    title: 'Mark this lead as contacted',
    text: 'Use this after you have spoken to the person.',
  },
  qualified: {
    label: 'Mark qualified',
    title: 'Mark this lead as qualified',
    text: 'Use this when the person wants to apply and meets the basic entry rules.',
  },
  'check-duplicate': {
    label: 'Check for duplicates',
    title: 'Check whether another centre has this person',
    text: 'The answer is only yes or no. If yes, IVU HQ decides which centre supports them. You will not see the other centre or its records. Each lead can be checked 3 times a day.',
  },
  lost: {
    label: 'Mark lost',
    title: 'Mark this lead as lost',
    text: 'Use this when the person does not want to apply. The lead stays in your history.',
  },
};

const ORDER: LeadCommand[] = ['contacted', 'qualified', 'check-duplicate', 'lost'];

const SOURCES = [
  { value: 'website', label: 'Website' },
  { value: 'open_day', label: 'Open day' },
  { value: 'referral', label: 'Referral' },
  { value: 'social_media', label: 'Social media' },
  { value: 'event', label: 'Event' },
  { value: 'other', label: 'Other' },
] as const;

const SOURCE_LABELS: Record<string, string> = Object.fromEntries(
  SOURCES.map((s) => [s.value, s.label]),
);

const CONTACT_METHODS: { value: ContactMethod; label: string }[] = [
  { value: 'phone', label: CONTACT_METHOD.phone },
  { value: 'email', label: CONTACT_METHOD.email },
  { value: 'in_person', label: CONTACT_METHOD.in_person },
  { value: 'message', label: CONTACT_METHOD.message },
];

const blank = {
  givenName: '',
  familyName: '',
  email: '',
  catalogEntryId: '',
  campaignSource: '',
  method: '',
};

/** How the person agreed (data model 2.5 `consent_events.method`); `api` is for systems only. */
const METHODS: { value: ConsentMethod; label: string }[] = [
  { value: 'recorded_verbal', label: 'They said yes on a recorded call' },
  { value: 'paper', label: 'They signed a paper form' },
  { value: 'web', label: 'They agreed on a web form' },
];

function AddLeadDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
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
    if (!/^\S+@\S+\.\S+$/.test(values.email.trim()))
      found.email = 'Enter an email address, like name@example.com.';
    if (!values.catalogEntryId) found.catalogEntryId = 'Choose a programme.';
    if (!values.campaignSource) found.campaignSource = 'Choose where the person heard of us.';
    // OPS-02: a lead is kept only with the person's consent to be contacted.
    if (!consent) found.consent = 'Ask the person for consent first. Without it, do not add them.';
    if (!values.method) found.method = 'Choose how they agreed.';
    setErrors(found);
    const notice = form.data?.notice;
    if (Object.keys(found).length || !notice) return;
    setBusy(true);
    setFailed('');
    try {
      const body: CreateLeadRequest = {
        givenName: values.givenName.trim(),
        familyName: values.familyName.trim(),
        email: values.email.trim(),
        catalogEntryId: values.catalogEntryId,
        campaignSource: values.campaignSource,
        consent: {
          noticeVersionId: notice.noticeVersionId,
          method: values.method as ConsentMethod,
        },
      };
      await api.createLead(viewer, body, key);
      onDone();
    } catch (e) {
      afterError(e);
      setFailed(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open title="Add a lead" onClose={onClose}>
      <TextField
        label="Given name"
        value={values.givenName}
        error={errors.givenName}
        autoComplete="off"
        onChange={(e) => set('givenName')(e.target.value)}
      />
      <TextField
        label="Family name"
        value={values.familyName}
        error={errors.familyName}
        autoComplete="off"
        onChange={(e) => set('familyName')(e.target.value)}
      />
      <TextField
        label="Email"
        type="email"
        value={values.email}
        error={errors.email}
        autoComplete="off"
        onChange={(e) => set('email')(e.target.value)}
      />
      <Select
        label="Programme"
        value={values.catalogEntryId}
        error={errors.catalogEntryId}
        onChange={set('catalogEntryId')}
        options={(form.data?.catalogEntries ?? []).map((c) => ({ value: c.id, label: c.title }))}
      />
      <Select
        label="Where they heard of us"
        value={values.campaignSource}
        error={errors.campaignSource}
        onChange={set('campaignSource')}
        options={[...SOURCES]}
      />
      <Checkbox
        label="The person agreed to be contacted by this franchise about IVU programmes"
        hint={
          form.data?.notice
            ? `They were shown the notice "${form.data.notice.title}", version ${form.data.notice.versionNo}.`
            : undefined
        }
        checked={consent}
        error={errors.consent}
        onChange={setConsent}
      />
      <Select
        label="How they agreed"
        value={values.method}
        error={errors.method}
        onChange={set('method')}
        options={METHODS}
      />
      {form.data && !form.data.notice ? (
        <Failed message="No consent notice is published yet, so new leads cannot be added." />
      ) : null}
      {form.error ? (
        <Failed message="We could not load the programmes and the consent notice. Close this and try again." />
      ) : null}
      {failed ? <Failed message={failed} /> : null}
      <div className="row">
        <Button variant="primary" onClick={() => void send()} disabled={busy || !form.data?.notice}>
          {busy ? 'Sending' : form.data ? 'Add lead' : 'Loading'}
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}

/** The message after a command, with the duplicate check's answer and nothing more (OPS-02). */
const doneText = (command: LeadCommand, lead: Lead): { title: string; text?: string } => {
  if (command !== 'check-duplicate')
    return { title: `Lead marked as ${LEAD_STATUS[lead.status].toLowerCase()}.` };
  if (lead.duplicateCheck === 'duplicate')
    return {
      title: 'Possible duplicate. IVU HQ will decide.',
      text: `Another centre may hold the same person. The lead is on hold until HQ decides (reference ${lead.disputeId ?? ''}).`,
    };
  return { title: 'No duplicate found.', text: 'You can go on working with this lead.' };
};

/** The detail of the selected lead, as the right column of screen design 07 page 04. */
function LeadPanel({
  lead,
  programmeTitle,
  onCommand,
}: {
  lead: Lead;
  programmeTitle: string;
  onCommand: (command: LeadCommand) => void;
}) {
  const allowed = ORDER.filter((c) => lead.allowedActions.includes(c));
  const consentLabel =
    lead.consent === 'given' || lead.consent === 'renewed'
      ? 'Consent given'
      : lead.consent === 'withdrawn'
        ? 'Consent withdrawn'
        : lead.consent === 'refused'
          ? 'Consent refused'
          : lead.consent === 'expired'
            ? 'Consent expired'
            : 'No consent recorded';
  return (
    <aside className="detail-panel" aria-label="Selected lead">
      <span className="muted">
        {LEAD_STATUS[lead.status]} lead · {formatDateTime(lead.createdAt)}
      </span>
      <h2>{lead.displayName}</h2>
      <span className="muted">Interested in {programmeTitle}</span>
      <dl className="facts">
        <div>
          <dt>Phone</dt>
          <dd>{lead.phoneMasked ?? 'Not given'}</dd>
        </div>
        <div>
          <dt>Consent</dt>
          <dd>{consentLabel}</dd>
        </div>
        <div>
          <dt>Came from</dt>
          <dd>{SOURCE_LABELS[lead.campaignSource] ?? lead.campaignSource}</dd>
        </div>
        {lead.firstContactMethod && lead.firstContactAt ? (
          <div>
            <dt>First contact</dt>
            <dd>
              {CONTACT_METHOD[lead.firstContactMethod]} · {formatDateTime(lead.firstContactAt)}
            </dd>
          </div>
        ) : null}
        <div>
          <dt>Duplicate check</dt>
          <dd>
            <Status>{DUPLICATE_CHECK[lead.duplicateCheck]}</Status>
          </dd>
        </div>
      </dl>
      {lead.duplicateCheck === 'duplicate' ? (
        <Banner tone="warning" title="This person may also be a lead elsewhere.">
          IVU HQ will decide which centre supports them. You will not see the other centre&apos;s
          details.
        </Banner>
      ) : null}
      {/* TODO(M1-41): the application link is sent by email once tasks 7 and 23 land; visits and
          notes come with centre bookings (Phase 4). */}
      <LockedButton>Send application link</LockedButton>
      <div className="row">
        <LockedButton>Book a visit</LockedButton>
        <LockedButton>Add a note</LockedButton>
      </div>
      {allowed.length ? (
        <div className="row">
          {allowed.map((c) => (
            <Button key={c} onClick={() => onCommand(c)}>
              {COMMANDS[c].label}
            </Button>
          ))}
        </div>
      ) : null}
      {/* Q-16: the counsellor makes offers to rule-eligible applicants; HQ grants exceptions. */}
      <p className="muted">
        IVU&apos;s entry rules decide eligibility; only IVU HQ grants exceptions. Your counsellor
        checks documents and makes offers to eligible applicants.
      </p>
    </aside>
  );
}

const sinceText = (l: Lead) =>
  `Enquired ${formatDate(l.createdAt)} · ${(SOURCE_LABELS[l.campaignSource] ?? l.campaignSource).toLowerCase()}`;

/**
 * Leads and students (SRS OPS-02, task 23), laid out as screen design 07 page 04: the tabs, the
 * list and the selected lead beside it. The list, the allowed commands and their results come
 * from the API for the session's tenant only; the duplicate check answers only yes or no.
 */
export function LeadsPage() {
  const q = useLeads();
  const form = useLeadForm();
  const viewer = useViewer();
  const client = useQueryClient();
  const tab = useQueryParams().get('tab') === 'students' ? 'students' : 'leads';
  const [selected, setSelected] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState<{ lead: Lead; command: LeadCommand; key: string } | null>(
    null,
  );
  const [contactMethod, setContactMethod] = useState<ContactMethod | ''>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<{ title: string; text?: string } | null>(null);
  const refresh = () => client.invalidateQueries({ queryKey: ['franchise', viewer.tenantId] });
  const entryTitles = new Map(
    (form.data?.catalogEntries ?? []).map((e) => [e.id, e.title] as const),
  );
  const programmeOf = (l: Lead) => entryTitles.get(l.catalogEntryId) ?? 'Programme';

  const confirm = async () => {
    if (!pending) return;
    if (pending.command === 'contacted' && !contactMethod) {
      setError('Choose how you first contacted this person.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const contact =
        pending.command === 'contacted' && contactMethod
          ? { method: contactMethod, contactedAt: new Date().toISOString() }
          : undefined;
      const lead = await api.leadCommand(
        viewer,
        pending.lead.id,
        pending.command,
        pending.key,
        contact,
      );
      setDone(doneText(pending.command, lead));
      setPending(null);
      setContactMethod('');
      await refresh();
    } catch (e) {
      // A definite refusal gets a new key for the next try (see useWriteKey).
      if (refusedOutright(e)) setPending((p) => (p ? { ...p, key: crypto.randomUUID() } : p));
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHead
        title="Leads and students"
        sub="People interested in studying through your centre. Only your centre's records are shown."
        side={
          <Button
            variant="primary"
            onClick={() => {
              setDone(null);
              setAdding(true);
            }}
          >
            Add a lead
          </Button>
        }
      />
      <CentreTabs current={tab} leads={q.data?.items.length} />
      {done ? <Saved title={done.title}>{done.text}</Saved> : null}
      {adding ? (
        <AddLeadDialog
          onClose={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            setDone({ title: 'Lead added.' });
            void refresh();
          }}
        />
      ) : null}
      {tab === 'students' ? (
        <StudentsTab />
      ) : (
        <Loaded q={q} back="/franchise" backLabel="Go to the dashboard">
          {(page) => {
            const leads = page.items;
            if (leads.length === 0)
              return <EmptyState title="No leads yet" text="New enquiries appear here." />;
            const current = leads.find((l) => l.id === selected) ?? leads[0];
            const columns: DataTableColumn<Lead & Record<string, unknown>>[] = [
              {
                key: 'displayName',
                label: 'Person',
                render: (l) => (
                  <>
                    <button
                      type="button"
                      className="ivu-text-btn"
                      aria-pressed={l.id === current?.id}
                      onClick={() => setSelected(l.id)}
                    >
                      {l.displayName}
                    </button>
                    <br />
                    <span className="muted">{sinceText(l)}</span>
                  </>
                ),
              },
              {
                key: 'catalogEntryId',
                label: 'Interested in',
                render: (l) => programmeOf(l),
              },
              {
                key: 'assignedMembershipId',
                label: 'Counsellor',
                render: (l) => (l.assignedMembershipId ? 'Assigned' : 'Not assigned'),
              },
              {
                key: 'status',
                label: 'Stage',
                render: (l) => <Status>{LEAD_STATUS[l.status]}</Status>,
              },
            ];
            return (
              <div className="split">
                <DataTable columns={columns} rows={leads.map((l) => ({ ...l }))} caption="Leads" />
                {current ? (
                  <LeadPanel
                    lead={current}
                    programmeTitle={programmeOf(current)}
                    onCommand={(c) => {
                      setDone(null);
                      setError('');
                      setContactMethod('');
                      setPending({ lead: current, command: c, key: crypto.randomUUID() });
                    }}
                  />
                ) : null}
              </div>
            );
          }}
        </Loaded>
      )}
      <Dialog
        open={Boolean(pending)}
        title={pending ? COMMANDS[pending.command].title : ''}
        onClose={() => setPending(null)}
      >
        <p>{pending ? COMMANDS[pending.command].text : null}</p>
        {pending?.command === 'contacted' ? (
          <Select
            label="How you first contacted them"
            value={contactMethod}
            onChange={(v) => setContactMethod(v as ContactMethod)}
            options={CONTACT_METHODS}
          />
        ) : null}
        {error ? <Failed message={error} /> : null}
        <div className="row">
          <Button variant="primary" onClick={() => void confirm()} disabled={busy}>
            {busy ? 'Saving' : pending ? COMMANDS[pending.command].label : 'Confirm'}
          </Button>
          <Button onClick={() => setPending(null)}>Cancel</Button>
        </div>
      </Dialog>
    </>
  );
}
