'use client';

import type { DuplicatePersonFlag } from '@ivu/contracts';
import { Banner, StatusChip, type DataTableColumn } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, type DuplicateStep } from '@/lib/api';
import { PageHead } from '@/layouts/Screen';
import { ApprovalQueue, type QueueAction } from './ApprovalQueue';
import { personLabel } from './approvals';
import { shortRef } from './admissions-words';
import { HqQueryState, useHqQuery } from './shared';

type Row = DuplicatePersonFlag & Record<string, unknown>;

/** A step offered in one of the two queues. */
type StepAction = QueueAction & { id: DuplicateStep };

const OPEN_ACTIONS: StepAction[] = [
  {
    id: 'keep-separate',
    label: 'Keep separate',
    text: 'Both records stay as they are. The flag closes.',
    done: 'Kept separate.',
  },
  {
    id: 'link',
    label: 'Propose a link',
    text: 'A second officer must approve the link before the application moves to the existing person.',
    stepUp: true,
    done: 'Link proposed. A second officer must approve it.',
  },
];

const PROPOSED_ACTIONS: StepAction[] = [
  {
    id: 'link-approval',
    label: 'Approve the link',
    text: "The application moves to the existing person's record. This is recorded and checked in the next access review.",
    stepUp: true,
    done: 'Linked to the existing person.',
  },
  {
    id: 'link-rejection',
    label: 'Reject the link',
    text: 'The flag goes back to the open queue for a new decision.',
    done: 'Link rejected.',
  },
];

/** The two people a flag is about, by reference only (never names, data model 2.2). */
function people(d: DuplicatePersonFlag, viewerId: string): [string, string][] {
  return [
    ['New person', personLabel(d.personId, viewerId, 'person')],
    ['Existing person', personLabel(d.otherPersonId, viewerId, 'person')],
  ];
}

/** The table columns: the two people, by reference only. */
function columnsFor(viewerId: string): DataTableColumn<Row>[] {
  return [
    {
      key: 'personId',
      label: 'New person',
      render: (d) => personLabel(d.personId, viewerId, 'person'),
    },
    {
      key: 'otherPersonId',
      label: 'Existing person',
      render: (d) => personLabel(d.otherPersonId, viewerId, 'person'),
    },
  ];
}

/** One queue of flags in one status, with the steps that status allows. */
function FlagQueue({ status }: { status: 'open' | 'link_proposed' }) {
  const viewer = useViewer();
  const proposed = status === 'link_proposed';
  const q = useHqQuery(`duplicate-persons-${status}`, (v) => api.duplicatePersons(v, status));
  return (
    <HqQueryState q={q}>
      {(page) => (
        <ApprovalQueue<Row>
          caption={proposed ? 'Links waiting for a second officer' : 'Possible duplicate persons'}
          more={page.nextCursor !== null}
          rows={page.items as Row[]}
          queryKey={['hq', `duplicate-persons-${status}`]}
          permission="admissions.duplicate_person.review"
          facts={(d) => ({
            // A proposal is decided by another officer than the one who proposed it.
            requestedBy: proposed ? (d.proposedBy ?? 'system') : 'system',
            requestedAt: proposed ? (d.proposedAt ?? d.createdAt) : d.createdAt,
            // Neither matched person decides their own link.
            aboutPersonId: [d.personId, d.otherPersonId],
            pending: true,
          })}
          status={() =>
            proposed ? (
              <StatusChip tone="info">Link proposed</StatusChip>
            ) : (
              <StatusChip tone="warning">Waiting for review</StatusChip>
            )
          }
          eyebrow={proposed ? 'Proposed link' : 'Possible duplicate'}
          title={(d) => `Application ${shortRef(d.applicationId)}`}
          details={(d) => [
            ...people(d, viewer.personId),
            ...(proposed && d.proposedBy !== null
              ? ([['Proposed by', personLabel(d.proposedBy, viewer.personId)]] as [
                  string,
                  string,
                ][])
              : []),
          ]}
          rule="Flagged, never refused. A link needs two different officers, and neither matched person decides it. Franchises never see this list."
          columns={columnsFor(viewer.personId)}
          actions={proposed ? PROPOSED_ACTIONS : OPEN_ACTIONS}
          run={(d, chosen, _reason, key) =>
            api.decideDuplicatePerson(viewer, d, chosen.id as DuplicateStep, key)
          }
          emptyTitle={proposed ? 'No links waiting' : 'No possible duplicates'}
          emptyText={
            proposed
              ? 'Links another officer proposed appear here.'
              : 'Flags from the duplicate check appear here.'
          }
        />
      )}
    </HqQueryState>
  );
}

/**
 * Possible duplicate persons (HQ-25; task 25; CMS-ADM-05, OPS-02): flagged at submission, never
 * refused, shown to HQ only, by reference only. An officer keeps two persons apart or proposes a
 * link; a second officer approves or rejects it. Real routes: `GET /v1/duplicate-persons` and
 * `POST /v1/duplicate-persons/{id}/{keep-separate|link|link-approval|link-rejection}`, each at the
 * row version read. Releasing a link (task 28c) stays on its own page.
 */
export function DuplicatesPage() {
  return (
    <>
      <PageHead
        title="Possible duplicate persons"
        meta="The duplicate check flagged these applicants when they applied. Nothing was refused. Decide whether each is a new person or someone already in the record."
      />
      <Banner tone="info" title="Franchises never see this list.">
        It shows references only, never names, and only to headquarters.
      </Banner>
      <FlagQueue status="open" />
      <FlagQueue status="link_proposed" />
    </>
  );
}
