'use client';

import type { CreatedInvitation, Membership as StaffMembership } from '@ivu/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Button,
  DataTable,
  Dialog,
  EmptyState,
  RadioGroup,
  Select,
  StatusChip,
  TextField,
  type DataTableColumn,
} from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { useViewer } from '@/features/auth/useViewer';
import { showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { useFranchiseLaterPhase, useStaffMemberships } from '@/lib/useApi';
import type { StaffMember } from './model';
import {
  ComingLater,
  errorText,
  Failed,
  Loaded,
  LockedButton,
  PageHead,
  Saved,
  SampleNote,
  useWriteKey,
} from './ui';

const KIND: Record<StaffMembership['kind'], string> = {
  staff: 'Staff member',
  contractor: 'Contractor',
  owner: 'Owner',
};
/** Reason codes for ending access (task 3 contract: a code, never free text, AUD-5). */
const END_REASONS = [
  { value: 'contract_ended', label: 'Their contract ended' },
  { value: 'left_organisation', label: 'They left the franchise' },
  { value: 'role_not_needed', label: 'The role is no longer needed' },
];

function InviteDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const viewer = useViewer();
  const [email, setEmail] = useState('');
  const [kind, setKind] = useState<'staff' | 'contractor'>('staff');
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const [created, setCreated] = useState<CreatedInvitation | null>(null);
  const [key, afterError] = useWriteKey();

  const send = async () => {
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) {
      setError('Enter an email address, like name@example.com.');
      return;
    }
    setError('');
    setBusy(true);
    setFailed('');
    try {
      const answer = await api.inviteStaff(
        viewer,
        { kind, email: email.trim(), ...(title.trim() ? { title: title.trim() } : {}) },
        key,
      );
      setCreated(answer);
      onDone();
    } catch (e) {
      afterError(e);
      setFailed(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (created)
    return (
      <Dialog open title="Invitation created" onClose={onClose}>
        {/* TODO(M1-7): the invitation is emailed once notifications exist; then no code is shown. */}
        {created.token ? (
          <>
            <p>
              Give this invitation code to the person yourself. It is shown only once, works only
              for the email you entered, and ends on {formatDate(created.expiresAt)}.
            </p>
            <p>
              <code className="invitation-code">{created.token}</code>
            </p>
          </>
        ) : (
          <p>
            This invitation was already created, so its code is not shown again. If the code is
            lost, ask support to revoke the invitation, then invite the person again.
          </p>
        )}
        <p>After they accept, ask for their role. A second sign-in step is needed for staff.</p>
        <div className="row">
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        </div>
      </Dialog>
    );

  return (
    <Dialog open title="Invite a staff member" onClose={onClose}>
      <TextField
        label="Email"
        type="email"
        value={email}
        error={error}
        autoComplete="off"
        onChange={(e) => setEmail(e.target.value)}
      />
      <RadioGroup
        legend="They will work as"
        options={[
          { value: 'staff', label: KIND.staff },
          { value: 'contractor', label: KIND.contractor },
        ]}
        value={kind}
        onChange={(v) => setKind(v as 'staff' | 'contractor')}
      />
      <TextField
        label="Job title (optional)"
        value={title}
        maxLength={200}
        onChange={(e) => setTitle(e.target.value)}
      />
      {failed ? <Failed message={failed} /> : null}
      <div className="row">
        <Button variant="primary" onClick={() => void send()} disabled={busy}>
          {busy ? 'Sending' : 'Send invitation'}
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}

function EndDialog({
  membership,
  onClose,
  onDone,
}: {
  membership: StaffMembership;
  onClose: () => void;
  onDone: () => void;
}) {
  const viewer = useViewer();
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const [key, afterError] = useWriteKey();

  const send = async () => {
    if (!reason) {
      setError('Choose a reason.');
      return;
    }
    setError('');
    setBusy(true);
    setFailed('');
    try {
      await api.endMembership(viewer, membership.id, reason, key);
      onDone();
    } catch (e) {
      afterError(e);
      setFailed(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open title="Remove this person's access" onClose={onClose}>
      <p>
        They lose access and are signed out everywhere at once. Their past work stays in the record.
        This cannot be undone here: to give access again, send a new invitation.
      </p>
      <Select
        label="Reason"
        value={reason}
        error={error}
        onChange={setReason}
        options={END_REASONS}
      />
      {failed ? <Failed message={failed} /> : null}
      <div className="row">
        <Button variant="primary" onClick={() => void send()} disabled={busy}>
          {busy ? 'Saving' : 'Remove access'}
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}

/**
 * Staff of the centre (SRS OPS-05; task 3 contract), laid out as screen design 07 page 11: add a
 * person by invitation, see each person with their name and remove a person's access. Names are
 * shown only to same-tenant staff administrators (owner decision 2026-12-21); emails never are.
 * Training, background checks and reminders are later-phase.
 */
export function StaffPage({ laterPhase = showLaterPhaseData() }: { laterPhase?: boolean }) {
  const q = useStaffMemberships();
  const viewer = useViewer();
  const tenant = useAuth().tenantFor('franchise');
  const samples = useFranchiseLaterPhase(laterPhase);
  const client = useQueryClient();
  const [inviting, setInviting] = useState(false);
  const [ending, setEnding] = useState<StaffMember | null>(null);
  const [done, setDone] = useState('');
  const refresh = () =>
    client.invalidateQueries({ queryKey: ['franchise', viewer.tenantId, 'memberships'] });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const active = items.filter((m) => m.status !== 'ended').length;

  const columns: DataTableColumn<StaffMember & Record<string, unknown>>[] = [
    // TODO(M1-3): the display name comes from the task 3 staff list once its contract has it
    // (follow-up in docs/milestones/m1-pilot.md); the mock already returns it.
    {
      key: 'displayName',
      label: 'Name',
      render: (m) => <strong>{m.displayName ?? 'Name not available'}</strong>,
    },
    {
      key: 'title',
      label: 'Role',
      render: (m) =>
        m.status === 'ended'
          ? `Former ${(m.title ?? KIND[m.kind]).toLowerCase()}`
          : (m.title ?? KIND[m.kind]),
    },
    {
      key: 'training',
      label: 'Training',
      render: (m) => (m.status === 'ended' ? '' : <span className="muted">Coming later</span>),
    },
    {
      key: 'checks',
      label: 'Checks',
      render: (m) => (m.status === 'ended' ? '' : <span className="muted">Coming later</span>),
    },
    {
      key: 'validTo',
      label: 'Access ends',
      // Status is a word (Design principle 5): active, suspended or ended, never colour alone.
      render: (m) =>
        m.status === 'ended' ? (
          <StatusChip tone="neutral">
            {`Left ${m.validTo ? formatDate(m.validTo) : ''} · access removed`}
          </StatusChip>
        ) : (
          <>
            <StatusChip tone={m.status === 'active' ? 'success' : 'warning'}>
              {m.status === 'active' ? 'Active' : 'Suspended'}
            </StatusChip>{' '}
            {m.validTo ? `until ${formatDate(m.validTo)}` : 'no end date'}
          </>
        ),
    },
    {
      key: '_actions',
      label: 'Action',
      // The API refuses to end the caller's own access; the button is hidden for it too.
      render: (m) =>
        m.status !== 'ended' && m.personId !== viewer.personId ? (
          <Button
            onClick={() => {
              setDone('');
              setEnding(m);
            }}
          >
            Remove access
          </Button>
        ) : (
          '—'
        ),
    },
  ];

  return (
    <>
      <PageHead
        title="Staff"
        sub={`${tenant?.tenantName ?? ''} · ${active} ${active === 1 ? 'person' : 'people'}`}
        side={
          <Button
            variant="primary"
            onClick={() => {
              setDone('');
              setInviting(true);
            }}
          >
            Add a person
          </Button>
        }
      />
      {done ? <Saved title={done} /> : null}
      {inviting ? (
        <InviteDialog
          onClose={() => setInviting(false)}
          onDone={() => {
            setDone('Invitation created.');
          }}
        />
      ) : null}
      {ending ? (
        <EndDialog
          membership={ending}
          onClose={() => setEnding(null)}
          onDone={() => {
            setEnding(null);
            setDone('Access removed. They are signed out everywhere.');
            void refresh();
          }}
        />
      ) : null}
      <Loaded q={q} back="/franchise" backLabel="Go to the dashboard">
        {() =>
          items.length === 0 ? (
            <EmptyState title="No staff yet" text="Add a person to see them here." />
          ) : (
            <>
              <DataTable columns={columns} rows={items.map((m) => ({ ...m }))} caption="Staff" />
              {q.hasNextPage ? (
                <div>
                  <Button onClick={() => void q.fetchNextPage()} disabled={q.isFetchingNextPage}>
                    {q.isFetchingNextPage ? 'Loading' : 'Show more people'}
                  </Button>
                </div>
              ) : null}
            </>
          )
        }
      </Loaded>
      <div className="cols-2">
        <section className="app-group">
          <h2>What local staff can do</h2>
          <p>
            Your staff can help students, book rooms and run exams. They can never change grades,
            rubrics or certificates. Those stay with IVU HQ.
          </p>
          <p>
            When someone leaves, press <strong>Remove access</strong>. They are signed out
            everywhere at once.
          </p>
        </section>
        <section className="app-group">
          <h2>Training due this month</h2>
          {laterPhase && samples.data ? (
            <>
              <SampleNote />
              {samples.data.staffTraining.map((t) => (
                <div key={t.course}>
                  <h3>{t.course}</h3>
                  <p className="muted">{t.who}</p>
                  <LockedButton>Remind</LockedButton>
                </div>
              ))}
            </>
          ) : (
            <ComingLater what="Staff training and reminders" />
          )}
        </section>
      </div>
    </>
  );
}
