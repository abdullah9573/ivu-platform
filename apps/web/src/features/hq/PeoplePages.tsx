'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { Banner, Button, DataTable, Dialog, EmptyState, Select, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { After, Columns, Facts, Note, PageHead, Panel } from '@/layouts/Screen';
import { ApprovalQueue } from './ApprovalQueue';
import { personLabel } from './approvals';
import { REMOVAL_REASONS, type Membership, type PrivilegedRemoval, type RoleGrant } from './model';
import { HqQueryState, HubPage, useHqQuery, useMayOpen } from './shared';

/** A role code as words: `finance_approver` reads "Finance approver". */
export const roleLabel = (code: string): string => {
  const words = code.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const MEMBERSHIP_TONE = { active: 'success', suspended: 'warning', ended: 'neutral' } as const;
const DECIDED_TONE = {
  approved: 'success',
  rejected: 'danger',
  revoked: 'neutral',
  requested: 'info',
} as const;

/** People and access: the hub of the staff, grant and removal pages (task 43). */
export function PeopleHub() {
  return (
    <HubPage
      title="People and access"
      intro="Who works for headquarters and what they may do. Every change to access needs a second person."
      links={[
        {
          href: '/hq/people/grants',
          label: 'Role requests',
          text: 'Approve or reject requests for a role. You never decide a request you made.',
        },
        {
          href: '/hq/people/removals',
          label: 'Remove a privileged holder',
          text: 'Ask for, or approve, the removal of a person with a privileged headquarters role.',
        },
        {
          href: '/hq/people/staff',
          label: 'Staff',
          text: 'People who work for headquarters, their titles and when their access ends.',
        },
      ]}
    />
  );
}

/**
 * Headquarters staff, laid out as 06-staff-portal page 03 ("Users and roles"): filters, the
 * people table and the chosen person's access on the right. The task 3 contract answers IDs,
 * titles and dates, never names or emails (data model 2.2, Decisions 14), so each person shows as
 * a short reference.
 */
export function StaffPage() {
  const viewer = useViewer();
  const mayOpen = useMayOpen();
  const q = useHqQuery('memberships', (v) => api.hqMemberships(v));
  const [kind, setKind] = useState('');
  const [access, setAccess] = useState('');
  const [chosenId, setChosenId] = useState<string | null>(null);
  return (
    <>
      <PageHead
        title="Staff"
        meta="Who works for headquarters. People get only the access their job needs, for a set time."
      />
      <HqQueryState q={q}>
        {(page) => {
          const shown = page.items.filter(
            (m) => (!kind || m.kind === kind) && (!access || m.status === access),
          );
          const chosen = shown.find((m) => m.id === chosenId) ?? shown[0];
          return page.items.length === 0 ? (
            <EmptyState title="No staff yet" text="People appear here once they join." />
          ) : (
            <>
              <div className="screen-filters">
                <Select
                  label="Kind"
                  value={kind}
                  onChange={setKind}
                  options={[
                    { value: 'staff', label: 'Staff' },
                    { value: 'contractor', label: 'Contractor' },
                    { value: 'owner', label: 'Owner' },
                  ]}
                />
                <Select
                  label="Access"
                  value={access}
                  onChange={setAccess}
                  options={[
                    { value: 'active', label: 'Active' },
                    { value: 'suspended', label: 'Suspended' },
                    { value: 'ended', label: 'Ended' },
                  ]}
                />
              </div>
              <Columns
                main={
                  <>
                    <DataTable<Membership & Record<string, unknown>>
                      caption="Headquarters staff"
                      rows={shown as (Membership & Record<string, unknown>)[]}
                      columns={[
                        {
                          key: 'personId',
                          label: 'Person',
                          render: (m) => (
                            <button
                              type="button"
                              className="ivu-text-btn"
                              aria-pressed={chosen?.id === m.id}
                              onClick={() => setChosenId(m.id)}
                            >
                              {personLabel(m.personId, viewer.personId)}
                            </button>
                          ),
                        },
                        { key: 'title', label: 'Title', render: (m) => m.title ?? '—' },
                        { key: 'kind', label: 'Kind', render: (m) => roleLabel(m.kind) },
                        {
                          key: 'status',
                          label: 'Access',
                          render: (m) => (
                            <StatusChip tone={MEMBERSHIP_TONE[m.status]}>
                              {m.status === 'active' && m.validTo
                                ? `Until ${formatDate(m.validTo)}`
                                : roleLabel(m.status)}
                            </StatusChip>
                          ),
                        },
                      ]}
                    />
                    <Note>
                      Every change to someone&apos;s access is recorded. Staff with access to
                      student records or money must use two-step sign-in.{' '}
                      {mayOpen('/hq/people/grants') ? (
                        <a href="/hq/people/grants">Role requests</a>
                      ) : null}
                    </Note>
                  </>
                }
                side={
                  chosen ? (
                    <Panel
                      eyebrow="Access for"
                      title={personLabel(chosen.personId, viewer.personId)}
                      subtitle={`${chosen.title ?? roleLabel(chosen.kind)} · headquarters`}
                      label="Access of the chosen person"
                    >
                      <Facts
                        rows={[
                          ['Kind', roleLabel(chosen.kind)],
                          ['Since', formatDate(chosen.validFrom)],
                          [
                            'Access ends on',
                            chosen.validTo ? formatDate(chosen.validTo) : 'No end date',
                          ],
                          [
                            'How it began',
                            chosen.origin === 'invitation'
                              ? 'Accepted an invitation'
                              : chosen.origin === 'new_person'
                                ? 'Added by an administrator'
                                : 'Set up at launch',
                          ],
                        ]}
                      />
                      {mayOpen('/hq/people/removals') && chosen.personId !== viewer.personId ? (
                        <Button href="/hq/people/removals" variant="danger">
                          Ask to remove this person
                        </Button>
                      ) : null}
                      <After>Roles are asked for and approved on Role requests.</After>
                    </Panel>
                  ) : null
                }
              />
            </>
          );
        }}
      </HqQueryState>
    </>
  );
}

/** Role requests waiting for a second person (task 3; FMS-09, TEN-05, SEC-02). */
export function GrantsPage() {
  const viewer = useViewer();
  const mayOpen = useMayOpen();
  const grants = useHqQuery('role-grants', (v) => api.hqRoleGrants(v));
  // The grantee, so the screen never offers a person the approval of their own grant.
  const members = useHqQuery(
    'memberships',
    (v) => api.hqMemberships(v),
    mayOpen('/hq/people/staff'),
  );
  // Unknown (not loaded, not permitted or failed) stays undefined, so no decision is offered.
  // TODO(M1-43): read the grantee from the grant once task 3 answers it (`personId`).
  const granteeOf = (g: RoleGrant): string | undefined =>
    members.data?.items.find((m) => m.id === g.membershipId)?.personId;
  return (
    <>
      <PageHead
        title="Role requests"
        meta="Who can do what. A role gives access only after a second person approves it, for a set time."
      />
      <HqQueryState q={grants}>
        {(page) => (
          <ApprovalQueue<RoleGrant & Record<string, unknown>>
            caption="Role requests"
            more={page.nextCursor !== null}
            rows={page.items as (RoleGrant & Record<string, unknown>)[]}
            queryKey={['hq', 'role-grants']}
            permission="core.role_grant.manage"
            facts={(g) => ({
              requestedBy: g.requestedBy,
              requestedAt: g.requestedAt,
              aboutPersonId: granteeOf(g),
              // A break-glass grant needs a second, different approver (data model 2.19.8).
              approvedBy: g.approvedBy ? [g.approvedBy] : [],
              pending: g.status === 'requested',
            })}
            status={(g) => (
              <StatusChip tone={DECIDED_TONE[g.status]}>{roleLabel(g.status)}</StatusChip>
            )}
            eyebrow="Role request"
            title={(g) => roleLabel(g.roleCode)}
            details={(g) => {
              const who = granteeOf(g);
              return [
                ['For', who ? personLabel(who, viewer.personId) : 'A staff member'],
                ['Kind', g.kind === 'break_glass' ? 'Emergency access' : 'Standard'],
                ['Access ends on', g.validTo ? formatDateTime(g.validTo) : 'No end date'],
                [
                  'First approval',
                  g.approvedBy
                    ? `${personLabel(g.approvedBy, viewer.personId)}${g.approvedAt ? `, ${formatDateTime(g.approvedAt)}` : ''}`
                    : g.kind === 'break_glass'
                      ? 'Not yet: needs two approvers'
                      : 'Not needed',
                ],
              ];
            }}
            rule="Every change to someone's access is recorded. Nobody approves their own request or a role for themselves; emergency access needs two different approvers and ends by itself."
            columns={[
              {
                key: 'membershipId',
                label: 'For',
                render: (g) => {
                  const who = granteeOf(g);
                  return who ? personLabel(who, viewer.personId) : 'A staff member';
                },
              },
              {
                key: 'kind',
                label: 'Kind',
                render: (g) =>
                  g.kind === 'break_glass' ? (
                    <>
                      <StatusChip tone="warning">Emergency access</StatusChip>
                      <br />
                      <span className="muted">
                        {g.purpose ?? ''}
                        {g.validTo ? ` Ends ${formatDateTime(g.validTo)}.` : ''} Needs two
                        approvers.
                        {g.approvedBy
                          ? ` First approval by ${personLabel(g.approvedBy, viewer.personId)}${g.approvedAt ? `, ${formatDateTime(g.approvedAt)}` : ''}.`
                          : ''}
                      </span>
                    </>
                  ) : (
                    'Standard'
                  ),
              },
            ]}
            actions={[
              {
                id: 'approve',
                label: 'Approve role',
                text: 'A standard role starts at once. Emergency access needs two different approvers: the first approval is recorded, and the role starts when a second person approves. This is recorded with your name.',
                stepUp: true,
                done: 'Approval recorded.',
              },
              {
                id: 'reject',
                label: 'Reject role',
                text: 'The request closes. The person who asked can ask again with more detail.',
                done: 'Role request rejected.',
              },
              {
                id: 'reject',
                label: 'Withdraw request',
                text: 'Your request closes and nobody can approve it.',
                ownOnly: true,
                done: 'Request withdrawn.',
              },
            ]}
            run={(g, action, _reason, key) =>
              action.id === 'approve'
                ? api.approveRoleGrant(viewer, g.id, key)
                : api.rejectRoleGrant(viewer, g.id, key)
            }
            emptyTitle="No role requests"
            emptyText="New requests appear here."
          />
        )}
      </HqQueryState>
    </>
  );
}

const REMOVAL_TONE = {
  pending: 'warning',
  approved: 'success',
  rejected: 'neutral',
  expired: 'neutral',
} as const;
const REMOVAL_WORD = {
  pending: 'Waiting for approval',
  approved: 'Removed',
  rejected: 'Refused',
  expired: 'Expired',
} as const;

/** The request form of a removal: the person and a reason code, nothing else (task 4). */
function RequestRemovalDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const viewer = useViewer();
  const members = useHqQuery('memberships', (v) => api.hqMemberships(v));
  // Nobody asks for their own removal (task 4: the target can never request).
  const people = (members.data?.items ?? []).filter(
    (m) => m.status === 'active' && m.personId !== viewer.personId,
  );
  const [personId, setPersonId] = useState('');
  const [reasonCode, setReasonCode] = useState('');
  // A retry of the same request reuses its key; a changed person or reason gets a new one.
  const keyFor = useIdempotencyKey();
  const send = useMutation({
    mutationFn: () => {
      const body = { personId, reasonCode };
      return api.requestPrivilegedRemoval(viewer, body, keyFor(body));
    },
    onSuccess: onDone,
  });
  return (
    <Dialog open title="Ask to remove a privileged holder" onClose={onClose}>
      <p>
        The person is signed out at once. A privacy officer or a security auditor must approve the
        removal within 24 hours; then the person&apos;s roles end and their account is locked. Every
        security auditor is told.
      </p>
      <Banner tone="info" title="You will confirm it is you.">
        Asking needs a fresh sign-in with your second step. If yours is not fresh, we take you to
        sign in again; then send the request once more.
      </Banner>
      <Select
        label="Person"
        value={personId}
        onChange={setPersonId}
        options={[
          ...people.map((m) => ({
            value: m.personId,
            label: `${personLabel(m.personId, viewer.personId)}${m.title ? `, ${m.title}` : ''}`,
          })),
        ]}
      />
      <Select
        label="Reason"
        value={reasonCode}
        onChange={setReasonCode}
        options={[...REMOVAL_REASONS.map((r) => ({ value: r.code, label: r.label }))]}
      />
      {send.error ? (
        <div role="alert">
          <Banner tone="danger" title="This was not sent.">
            {send.error instanceof ApiError ? send.error.message : 'Try again in a moment.'}
          </Banner>
        </div>
      ) : null}
      <div className="row">
        <Button
          variant="primary"
          disabled={!personId || !reasonCode || send.isPending}
          onClick={() => send.mutate()}
        >
          {send.isPending ? 'Sending' : 'Send removal request'}
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}

/** Two-person removal of HQ privileged holders (task 4; OPS-05, SEC-02, TEN-05). */
export function RemovalsPage() {
  const viewer = useViewer();
  const client = useQueryClient();
  const q = useHqQuery('privileged-removals', (v) => api.privilegedRemovals(v));
  const [asking, setAsking] = useState(false);
  const [sent, setSent] = useState(false);
  const mayRequest = viewer.permissions.includes('core.person.offboard');
  return (
    <>
      <PageHead
        title="Remove a privileged holder"
        meta="Two people: one asks, and a privacy officer or a security auditor approves. Neither can be the person being removed."
        actions={
          mayRequest ? (
            <Button
              variant="primary"
              onClick={() => {
                setSent(false);
                setAsking(true);
              }}
            >
              Ask to remove a person
            </Button>
          ) : undefined
        }
      />
      {sent ? (
        <div role="status">
          <Banner tone="success" title="Removal requested.">
            The person is signed out. The request waits for an approver for 24 hours.
          </Banner>
        </div>
      ) : null}
      {asking ? (
        <RequestRemovalDialog
          onClose={() => setAsking(false)}
          onDone={() => {
            setAsking(false);
            setSent(true);
            void client.invalidateQueries({ queryKey: ['hq', 'privileged-removals'] });
          }}
        />
      ) : null}
      <HqQueryState q={q}>
        {(page) => (
          <ApprovalQueue<PrivilegedRemoval & Record<string, unknown>>
            caption="Removal requests"
            more={page.nextCursor !== null}
            rows={page.items as (PrivilegedRemoval & Record<string, unknown>)[]}
            queryKey={['hq', 'privileged-removals']}
            permission="core.privileged_removal.approve"
            // Task 4: a holder of core.person.offboard on HQ never approves a removal.
            mayAct={!viewer.permissions.includes('core.person.offboard')}
            facts={(r) => ({
              requestedBy: r.requestedBy,
              requestedAt: r.createdAt,
              aboutPersonId: r.personId,
              // The server reports a request nobody decided within 24 hours as expired (task 4),
              // so the screen reads the status and never its own clock.
              pending: r.status === 'pending',
            })}
            status={(r) => (
              <StatusChip tone={REMOVAL_TONE[r.status]}>{REMOVAL_WORD[r.status]}</StatusChip>
            )}
            eyebrow="Removal request"
            title={(r) => `Remove ${personLabel(r.personId, viewer.personId)}`}
            details={(r) => [
              ['Person to remove', personLabel(r.personId, viewer.personId)],
              [
                'Reason',
                REMOVAL_REASONS.find((x) => x.code === r.reasonCode)?.label ??
                  roleLabel(r.reasonCode),
              ],
              ['Decide by', formatDateTime(r.expiresAt)],
            ]}
            rule="The person is already signed out. Approval ends their roles, locks their account and ends their headquarters membership, each recorded. A request nobody decides within 24 hours expires and does nothing."
            columns={[
              {
                key: 'reasonCode',
                label: 'Reason',
                render: (r) =>
                  REMOVAL_REASONS.find((x) => x.code === r.reasonCode)?.label ??
                  roleLabel(r.reasonCode),
              },
              { key: 'expiresAt', label: 'Decide by', render: (r) => formatDateTime(r.expiresAt) },
            ]}
            actions={[
              {
                id: 'approve',
                label: 'Approve removal',
                text: "The person's roles end, their account is locked and their headquarters membership ends. Each step is recorded.",
                stepUp: true,
                done: 'Removal approved.',
              },
              {
                id: 'reject',
                label: 'Refuse removal',
                text: 'The request closes and nothing changes. The person can sign in again.',
                done: 'Removal refused.',
              },
            ]}
            run={(r, action, _reason, key) =>
              api.decidePrivilegedRemoval(
                viewer,
                r.id,
                action.id === 'approve' ? 'approve' : 'reject',
                key,
              )
            }
            emptyTitle="No removal requests"
            emptyText="Requests appear here for 24 hours, until someone decides them."
          />
        )}
      </HqQueryState>
    </>
  );
}
