'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import {
  Banner,
  Button,
  DataTable,
  EmptyState,
  StatusChip,
  TextArea,
  type DataTableColumn,
} from '@/design-system';
import type { Permission } from '@/features/auth/permissions';
import { useViewer } from '@/features/auth/useViewer';
import { ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { After, Columns, Facts, Note, Panel } from '@/layouts/Screen';
import { mayDecide, personLabel, type RequestFacts } from './approvals';

/** One decision a queue offers, such as "Approve role" or "Reject role". */
export interface QueueAction {
  /** The command's name, passed to `run`. */
  id: string;
  /** The button: a verb and what it acts on (Design voice). */
  label: string;
  /** What happens next, said under the buttons before the person decides. */
  text: string;
  /** Asks for a written reason of at least 20 characters, sent with the command. */
  reason?: string;
  /** An approval: the API asks for a fresh step-up sign-in before it saves it (task 37 helper). */
  stepUp?: boolean;
  /** Offered to the requester on their own request instead of to others (a withdrawal). */
  ownOnly?: boolean;
  /** The success message once saved. */
  done: string;
}

/** Props of ApprovalQueue. */
export interface ApprovalQueueProps<T extends { id: string } & Record<string, unknown>> {
  caption: string;
  rows: T[];
  columns: DataTableColumn<T>[];
  /** The request facts of a row: who asked, about whom, and whether it still waits. */
  facts: (row: T) => RequestFacts & { requestedAt: string };
  /** A row's status word. */
  status: (row: T) => ReactNode;
  /** The panel's title for a row, such as "Finance approver for staff member 00009004". */
  title: (row: T) => string;
  /** The panel's label and value rows for a row. */
  details: (row: T) => [string, ReactNode][];
  /** The rule the panel states, such as "Two different people must approve every role." */
  rule: ReactNode;
  /** The panel's small line above the title, such as "Role request". */
  eyebrow: string;
  /** The permission that lets a person decide. */
  permission: Permission;
  actions: QueueAction[];
  /** Sends one command. The idempotency key makes a retried click safe. */
  run: (row: T, action: QueueAction, reason: string, key: string) => Promise<unknown>;
  /**
   * False when the viewer may not decide here at all, whatever the row (task 4: a holder of
   * `core.person.offboard` on HQ never approves a removal).
   */
  mayAct?: boolean;
  /** True when the list has more rows than this page shows (keyset `nextCursor`). */
  more?: boolean;
  /** The cache key to refresh after a decision. */
  queryKey: unknown[];
  emptyTitle: string;
  emptyText: string;
}

/** "Requested by you, Mon 21 Dec, 09:30 (your time)": every approval says who asked and when. */
export function RequestedBy({ by, at, viewerId }: { by: string; at: string; viewerId: string }) {
  return (
    <span className="requested-by">
      Requested by {personLabel(by, viewerId)}
      <br />
      <span className="muted">{formatDateTime(at)}</span>
    </span>
  );
}

/**
 * A queue of requests waiting for a second person, laid out as the screen designs' list with a
 * side panel (06-staff-portal pages 02 and 03): the table on the left, the chosen request on the
 * right with its facts, the rule, and the decision buttons. Each request says who asked and when;
 * the buttons show only to a person who may decide and who is neither the requester nor the
 * person the request is about (`mayDecide`). Approvals say that the API asks for a fresh step-up
 * sign-in, and the API client answers that challenge by signing in again (RFC 9470, task 37).
 */
export function ApprovalQueue<T extends { id: string } & Record<string, unknown>>({
  caption,
  rows,
  columns,
  facts,
  status,
  title,
  details,
  rule,
  eyebrow,
  permission,
  actions,
  run,
  queryKey,
  emptyTitle,
  emptyText,
  mayAct = true,
  more = false,
}: ApprovalQueueProps<T>) {
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [reasonFor, setReasonFor] = useState<QueueAction | null>(null);
  const [reasonError, setReasonError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');
  /** The request the result banner belongs to: it never shows beside another request. */
  const [doneFor, setDoneFor] = useState<string | null>(null);
  /** The request the panel's typed reason and error belong to. */
  const [panelFor, setPanelFor] = useState<string | undefined>(undefined);

  // The chosen row, else the first one still waiting, else the first row.
  const chosen =
    rows.find((r) => r.id === chosenId) ?? rows.find((r) => facts(r).pending) ?? rows[0];
  // When the shown request changes for any reason (a choice, a refetch that drops the chosen row,
  // the next page), the typed reason and any error belong to the old one: start afresh.
  if (chosen?.id !== panelFor) {
    setPanelFor(chosen?.id);
    setReason('');
    setReasonFor(null);
    setReasonError('');
    setError('');
  }

  const choose = (row: T) => {
    setChosenId(row.id);
    setReason('');
    setReasonFor(null);
    setReasonError('');
    setError('');
    setDone('');
  };

  /** What this person may do on a row: nothing, the requester's own actions, or the decision. */
  const offeredOn = (row: T): QueueAction[] => {
    const f = facts(row);
    if (!f.pending) return [];
    if (f.requestedBy === viewer.personId)
      return actions.filter((a) => a.ownOnly && viewer.permissions.includes(permission));
    return mayAct && mayDecide(f, viewer, permission) ? actions.filter((a) => !a.ownOnly) : [];
  };

  const decide = async (row: T, action: QueueAction) => {
    if (action.reason && reasonFor?.id !== action.id) {
      setReasonFor(action);
      setReasonError('');
      return;
    }
    if (action.reason && reason.trim().length < 20) {
      setReasonError('Write at least one full sentence, 20 characters or more.');
      return;
    }
    // Keep the panel on this request, so the result never sits beside another request.
    setChosenId(row.id);
    setBusy(true);
    setError('');
    try {
      // A retry of the same decision reuses its key; a changed reason gets a new one (CMS-FIN-02).
      const text = action.reason ? reason.trim() : '';
      await run(row, action, text, keyFor([row.id, action.id, action.label, text]));
      await client.invalidateQueries({ queryKey });
      setDone(action.done);
      setDoneFor(row.id);
      setReason('');
      setReasonFor(null);
    } catch (e) {
      setError(
        e instanceof ApiError ? e.message : 'We could not save this. Try again in a moment.',
      );
    } finally {
      setBusy(false);
    }
  };

  /** Why a waiting row shows no decision buttons to this person. */
  const whyNot = (row: T): string => {
    const f = facts(row);
    if (f.requestedBy === viewer.personId) return 'You asked for this';
    if (!mayAct || !viewer.permissions.includes(permission)) return 'Waiting for another person';
    if (f.aboutPersonId === undefined) return 'Approval closed: who this is for is not shown here';
    if (f.approvedBy?.includes(viewer.personId)) return 'You gave the first approval';
    return 'Waiting for another person';
  };

  const table: DataTableColumn<T>[] = [
    {
      key: '_open',
      label: 'Request',
      render: (r) => (
        <button
          type="button"
          className="ivu-text-btn"
          aria-pressed={chosen?.id === r.id}
          onClick={() => choose(r)}
        >
          {title(r)}
        </button>
      ),
    },
    ...columns,
    {
      key: '_requested',
      label: 'Requested',
      render: (r) => {
        const f = facts(r);
        return <RequestedBy by={f.requestedBy} at={f.requestedAt} viewerId={viewer.personId} />;
      },
    },
    {
      key: '_status',
      label: 'Status',
      render: (r) => {
        if (!facts(r).pending) return status(r);
        if (offeredOn(r).some((a) => !a.ownOnly)) return status(r);
        return (
          <>
            {status(r)}
            <br />
            <span className="muted">{whyNot(r)}</span>
          </>
        );
      },
    },
  ];

  const panel = chosen
    ? (() => {
        const f = facts(chosen);
        const offered = offeredOn(chosen);
        const [first, ...rest] = offered;
        return (
          <Panel
            boxed
            eyebrow={eyebrow}
            title={title(chosen)}
            label={`${eyebrow}: ${title(chosen)}`}
          >
            <RequestedBy by={f.requestedBy} at={f.requestedAt} viewerId={viewer.personId} />
            <Facts rows={[...details(chosen), ['Status', status(chosen)]]} />
            <Note>{rule}</Note>
            {done && doneFor === chosen.id ? (
              <div role="status">
                <Banner tone="success" title={done}>
                  The decision is saved and recorded with your name.
                </Banner>
              </div>
            ) : null}
            {error ? (
              <div role="alert">
                <Banner tone="danger" title="This was not saved.">
                  {error}
                </Banner>
              </div>
            ) : null}
            {offered.length === 0 ? (
              f.pending ? (
                <StatusChip tone="neutral">{whyNot(chosen)}</StatusChip>
              ) : null
            ) : (
              <>
                {f.requestedBy === viewer.personId ? (
                  <StatusChip tone="neutral">You asked for this</StatusChip>
                ) : null}
                {offered.some((a) => a.stepUp) ? (
                  <Banner tone="info" title="You will confirm it is you.">
                    Approvals need a fresh sign-in with your second step. If yours is not fresh, we
                    take you to sign in again; then choose this approval once more.
                  </Banner>
                ) : null}
                {reasonFor?.reason ? (
                  <TextArea
                    label={reasonFor.reason}
                    value={reason}
                    error={reasonError}
                    onChange={setReason}
                  />
                ) : null}
                <div className="screen-actions">
                  {first ? (
                    <Button
                      variant={first.ownOnly ? 'secondary' : 'primary'}
                      disabled={busy}
                      onClick={() => void decide(chosen, first)}
                    >
                      {busy ? 'Saving' : first.label}
                    </Button>
                  ) : null}
                  {rest.map((a) => (
                    <Button key={a.label} disabled={busy} onClick={() => void decide(chosen, a)}>
                      {a.label}
                    </Button>
                  ))}
                </div>
                <After>{(reasonFor ?? first)?.text}</After>
              </>
            )}
          </Panel>
        );
      })()
    : null;

  return (
    <>
      {/* A decided request that has left the list: its result shows above the table, apart
          from the panel, so it never reads as the result of the request now shown there. */}
      {done && doneFor !== chosen?.id ? (
        <div role="status">
          <Banner tone="success" title={done}>
            The decision is saved and recorded with your name.
          </Banner>
        </div>
      ) : null}
      {more ? (
        <Banner tone="info" title="More requests are waiting.">
          This page does not show them all. Decide these, and the next ones appear.
        </Banner>
      ) : null}
      {rows.length === 0 ? (
        <EmptyState title={emptyTitle} text={emptyText} />
      ) : (
        <Columns main={<DataTable caption={caption} rows={rows} columns={table} />} side={panel} />
      )}
    </>
  );
}
