'use client';

import type { Membership as StaffMembership, StaffCheck } from '@ivu/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Select,
  StatusChip,
  type DataTableColumn,
} from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { useViewer } from '@/features/auth/useViewer';
import { showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { useFranchiseLaterPhase, useStaffMemberships } from '@/lib/useApi';
import { useStaffChecks } from './centre-queries';
import { InviteDialog } from './InviteDialog';
import type { StaffMember } from './model';
import { CHECK_KIND, CHECK_OUTCOME, StaffCheckDialog } from './StaffCheckDialog';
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
/** The current check of one kind for a member, in words (or a dash when none counts). */
function checkText(
  checks: StaffCheck[] | undefined,
  memberId: string,
  kinds: StaffCheck['kind'][],
) {
  const found = (checks ?? []).filter(
    (c) => c.current && c.membershipId === memberId && kinds.includes(c.kind),
  );
  if (found.length === 0) return <span className="muted">None recorded</span>;
  return found
    .map(
      (c) =>
        `${CHECK_KIND[c.kind]}: ${CHECK_OUTCOME[c.outcome]}${c.expiresOn ? ` until ${formatDate(c.expiresOn)}` : ''}`,
    )
    .join('; ');
}

/** Reason codes for ending access (task 3 contract: a code, never free text, AUD-5). */
const END_REASONS = [
  { value: 'contract_ended', label: 'Their contract ended' },
  { value: 'left_organisation', label: 'They left the franchise' },
  { value: 'role_not_needed', label: 'The role is no longer needed' },
];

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
 * Training, background checks and certifications are recorded per person (staff checks, OPS-05,
 * FMS-07); training reminders are later-phase.
 */
export function StaffPage({ laterPhase = showLaterPhaseData() }: { laterPhase?: boolean }) {
  const q = useStaffMemberships();
  const viewer = useViewer();
  const tenant = useAuth().tenantFor('franchise');
  const samples = useFranchiseLaterPhase(laterPhase);
  const client = useQueryClient();
  const [inviting, setInviting] = useState(false);
  const [ending, setEnding] = useState<StaffMember | null>(null);
  const [checking, setChecking] = useState<StaffMember | null>(null);
  const checks = useStaffChecks();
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
      render: (m) =>
        m.status === 'ended'
          ? ''
          : checkText(checks.data?.items, m.id, ['training', 'certification']),
    },
    {
      key: 'checks',
      label: 'Checks',
      render: (m) =>
        m.status === 'ended' ? '' : checkText(checks.data?.items, m.id, ['background_check']),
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
        m.status === 'ended' ? (
          '—'
        ) : (
          <div className="row">
            <Button
              onClick={() => {
                setDone('');
                setChecking(m);
              }}
            >
              Record a check
            </Button>
            {m.personId !== viewer.personId ? (
              <Button
                onClick={() => {
                  setDone('');
                  setEnding(m);
                }}
              >
                Remove access
              </Button>
            ) : null}
          </div>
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
      {checking ? (
        <StaffCheckDialog
          member={checking}
          onClose={() => setChecking(null)}
          onDone={() => {
            setChecking(null);
            setDone('Check saved.');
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
