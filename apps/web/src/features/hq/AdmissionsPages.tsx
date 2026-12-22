'use client';

import { Banner, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { ApprovalQueue } from './ApprovalQueue';
import { personLabel } from './approvals';
import { PageHead } from '@/layouts/Screen';
import type { DuplicatePersonFlag, EligibilityException } from './model';
import { HqQueryState, HubPage, useHqQuery } from './shared';

/** Admissions: the hub of the exception and duplicate-person queues (task 43). */
export function AdmissionsHub() {
  return (
    <HubPage
      title="Admissions"
      intro="Decisions only headquarters may take. A franchise can never override them."
      links={[
        {
          href: '/hq/admissions/exceptions',
          label: 'Eligibility exceptions',
          text: 'Applicants the entry rule did not pass, sent by a counsellor for your decision.',
        },
        {
          href: '/hq/admissions/duplicates',
          label: 'Possible duplicate persons',
          text: 'New applicants who may already be in the record. Decide whether they are one person.',
        },
      ]}
    />
  );
}

const EXCEPTION_WORD = {
  exception_requested: 'Waiting for a decision',
  exception_approved: 'Exception approved',
  not_eligible: 'Exception refused',
} as const;
const EXCEPTION_TONE = {
  exception_requested: 'warning',
  exception_approved: 'success',
  not_eligible: 'neutral',
} as const;

/**
 * Eligibility exceptions (task 26; CMS-ADM-03, OPS-03, Q-16): the rule decides first, only the
 * HQ admissions officer decides an exception, and every decision carries its reason. No AI
 * decides here.
 */
export function ExceptionsPage() {
  const viewer = useViewer();
  const q = useHqQuery('eligibility-exceptions', (v) => api.eligibilityExceptions(v));
  return (
    <>
      <PageHead
        title="Eligibility exceptions"
        meta="The entry rule decides first. When it does not pass an applicant, a counsellor may ask you for an exception. Only you decide; a franchise cannot enrol an applicant the rule refused."
      />
      <HqQueryState q={q}>
        {(page) => (
          <ApprovalQueue<EligibilityException & Record<string, unknown>>
            caption="Eligibility exceptions"
            more={page.nextCursor !== null}
            rows={page.items as (EligibilityException & Record<string, unknown>)[]}
            queryKey={['hq', 'eligibility-exceptions']}
            permission="admissions.eligibility_exception.decide"
            facts={(e) => ({
              requestedBy: e.requestedBy,
              requestedAt: e.requestedAt,
              aboutPersonId: null,
              pending: e.status === 'exception_requested',
            })}
            status={(e) => (
              <StatusChip tone={EXCEPTION_TONE[e.status]}>{EXCEPTION_WORD[e.status]}</StatusChip>
            )}
            eyebrow="Eligibility exception"
            title={(e) => e.applicationNumber}
            details={(e) => [
              ['Programme', e.programTitle],
              ['Rule result', e.ruleOutcome === 'borderline' ? 'Borderline' : 'Not eligible'],
              ['Rule version', e.ruleVersion],
              ["Counsellor's reason", e.reason],
            ]}
            rule="The entry rule decides first. Only headquarters decides an exception, and every decision carries its reason. A franchise cannot enrol an applicant the rule refused."
            columns={[
              { key: 'programTitle', label: 'Programme' },
              {
                key: 'ruleOutcome',
                label: 'Rule result',
                render: (e) => (
                  <>
                    {e.ruleOutcome === 'borderline' ? 'Borderline' : 'Not eligible'}
                    <br />
                    <span className="muted">{e.ruleVersion}</span>
                  </>
                ),
              },
              { key: 'reason', label: "Counsellor's reason", render: (e) => e.reason },
            ]}
            actions={[
              {
                id: 'approve',
                label: 'Approve exception',
                text: 'The applicant may receive an offer. The rule result stays in the record next to your decision.',
                reason: 'Reason for approving',
                stepUp: true,
                done: 'Exception approved.',
              },
              {
                id: 'refuse',
                label: 'Refuse exception',
                text: 'The rule result stands. The counsellor is told, with your reason.',
                reason: 'Reason for refusing',
                done: 'Exception refused.',
              },
            ]}
            run={(e, action, reason, key) =>
              api.decideEligibilityException(
                viewer,
                e,
                action.id === 'approve' ? 'approve' : 'refuse',
                { reason },
                key,
              )
            }
            emptyTitle="No exceptions waiting"
            emptyText="Requests from counsellors appear here."
          />
        )}
      </HqQueryState>
    </>
  );
}

const DUPLICATE_WORD = {
  open: 'Waiting for review',
  kept_separate: 'Kept separate',
  linked: 'Linked',
} as const;

/**
 * Possible duplicate persons (task 25): flagged at submission, never refused, shown to HQ only,
 * by ID only. The reviewer keeps the two persons apart or links the new one to the existing one.
 */
export function DuplicatesPage() {
  const viewer = useViewer();
  const q = useHqQuery('duplicate-persons', (v) => api.duplicatePersons(v));
  return (
    <>
      <PageHead
        title="Possible duplicate persons"
        meta="The duplicate check flagged these applicants when they applied. Nothing was refused. Decide whether each is a new person or someone already in the record."
      />
      <Banner tone="info" title="Franchises never see this list.">
        It shows references only, never names, and only to headquarters.
      </Banner>
      <HqQueryState q={q}>
        {(page) => (
          <ApprovalQueue<DuplicatePersonFlag & Record<string, unknown>>
            caption="Possible duplicate persons"
            more={page.nextCursor !== null}
            rows={page.items as (DuplicatePersonFlag & Record<string, unknown>)[]}
            queryKey={['hq', 'duplicate-persons']}
            permission="admissions.duplicate_person.review"
            facts={(d) => ({
              requestedBy: 'system',
              requestedAt: d.flaggedAt,
              // Neither matched person may decide their own link (two persons).
              aboutPersonId: [d.personId, d.matchedPersonId],
              pending: d.status === 'open',
            })}
            status={(d) => (
              <StatusChip tone={d.status === 'linked' ? 'info' : 'neutral'}>
                {DUPLICATE_WORD[d.status]}
              </StatusChip>
            )}
            eyebrow="Possible duplicate"
            title={(d) => d.applicationNumber}
            details={(d) => [
              ['New person', personLabel(d.personId, viewer.personId, 'person')],
              ['Existing person', personLabel(d.matchedPersonId, viewer.personId, 'person')],
              [
                'Matched on',
                d.matchedOn === 'name_and_birth_date'
                  ? 'Name and date of birth'
                  : 'Name, date of birth and national ID',
              ],
            ]}
            rule="Flagged, never refused. Franchises never see this list, and it shows references only, never names."
            columns={[
              {
                key: 'personId',
                label: 'New person',
                render: (d) => personLabel(d.personId, viewer.personId, 'person'),
              },
              {
                key: 'matchedPersonId',
                label: 'Existing person',
                render: (d) => personLabel(d.matchedPersonId, viewer.personId, 'person'),
              },
              {
                key: 'matchedOn',
                label: 'Matched on',
                render: (d) =>
                  d.matchedOn === 'name_and_birth_date'
                    ? 'Name and date of birth'
                    : 'Name, date of birth and national ID',
              },
            ]}
            actions={[
              {
                id: 'keep-separate',
                label: 'Keep separate',
                text: 'Both records stay as they are. The flag closes.',
                done: 'Kept separate.',
              },
              {
                id: 'link',
                label: 'Link to existing person',
                text: "The application moves to the existing person's record. This is recorded and checked in the next access review.",
                stepUp: true,
                done: 'Linked to the existing person.',
              },
            ]}
            run={(d, action, _reason, key) =>
              api.decideDuplicatePerson(
                viewer,
                d.id,
                action.id === 'link' ? 'link' : 'keep-separate',
                key,
              )
            }
            emptyTitle="No possible duplicates"
            emptyText="Flags from the duplicate check appear here."
          />
        )}
      </HqQueryState>
    </>
  );
}
