'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Banner,
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Select,
  type DataTableColumn,
} from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { useQueryParams } from '@/lib/router';
import { useLeadForm, useLeads } from '@/lib/useApi';
import { AddLeadDialog, LEAD_SOURCES } from './AddLeadDialog';
import {
  CONTACT_METHOD,
  DUPLICATE_CHECK,
  LEAD_STATUS,
  type ContactMethod,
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

const SOURCE_LABELS: Record<string, string> = Object.fromEntries(
  LEAD_SOURCES.map((s) => [s.value, s.label]),
);

const CONTACT_METHODS: { value: ContactMethod; label: string }[] = [
  { value: 'phone', label: CONTACT_METHOD.phone },
  { value: 'email', label: CONTACT_METHOD.email },
  { value: 'in_person', label: CONTACT_METHOD.in_person },
  { value: 'message', label: CONTACT_METHOD.message },
];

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
