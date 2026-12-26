'use client';

import type {
  DecideEligibilityExceptionRequest,
  EligibilityExceptionSummary,
} from '@ivu/contracts';
import { StatusChip, type DataTableColumn } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { PageHead } from '@/layouts/Screen';
import { ApprovalQueue, type QueueAction } from './ApprovalQueue';
import { personLabel } from './approvals';
import { REQUEST_REASON, RULE_RESULT, shortRef } from './admissions-words';
import { HqQueryState, useHqQuery } from './shared';

type Row = EligibilityExceptionSummary & { id: string } & Record<string, unknown>;

type Decision = DecideEligibilityExceptionRequest;

const APPROVE_TEXT =
  'Two officers approve an exception. If nobody has approved yet, a second officer must also approve; if one has, your approval completes it and the applicant may receive an offer.';
const REFUSE_TEXT =
  'The rule result stands and the request closes. The counsellor sees your reason.';

/** One decision with the reason code it sends (the API takes codes only, SEC-08). */
function action(decision: Decision['decision'], reasonCode: Decision['reasonCode'], label: string) {
  return {
    id: `${decision}-${reasonCode}`,
    label,
    text: decision === 'approve' ? APPROVE_TEXT : REFUSE_TEXT,
    // Every exception decision needs a fresh step-up (the API asks for it).
    stepUp: true,
    done: decision === 'approve' ? 'Approval recorded.' : 'Exception refused.',
    body: { decision, reasonCode } as Decision,
  } satisfies QueueAction & { body: Decision };
}

/** The decisions an officer may take; an approval needs two different officers. */
const ACTIONS = [
  action('approve', 'meets_program_intent', 'Approve: meets the programme intent'),
  action('approve', 'equivalent_experience', 'Approve: equivalent experience'),
  action('approve', 'alternative_evidence', 'Approve: alternative evidence'),
  action('refuse', 'does_not_meet_criteria', 'Refuse: does not meet the criteria'),
  action('refuse', 'insufficient_evidence', 'Refuse: not enough evidence'),
];

/** The table columns: what the rule said and why the counsellor asked. */
const COLUMNS: DataTableColumn<Row>[] = [
  { key: 'ruleReasonCode', label: 'Rule result', render: (e) => RULE_RESULT[e.ruleReasonCode] },
  {
    key: 'requestReasonCode',
    label: "Counsellor's reason",
    render: (e) => REQUEST_REASON[e.requestReasonCode],
  },
];

/** The panel's facts of one request (references only, never personal data). */
function detailsOf(e: Row, viewerId: string): [string, string][] {
  return [
    ['Rule result', RULE_RESULT[e.ruleReasonCode]],
    ["Counsellor's reason", REQUEST_REASON[e.requestReasonCode]],
    ['Programme version', shortRef(e.programVersionId)],
    ['Rule version', shortRef(e.ruleVersionId)],
    [
      'First approval',
      e.firstApprovedBy === null ? 'None yet' : personLabel(e.firstApprovedBy, viewerId),
    ],
  ];
}

/**
 * Eligibility exceptions (HQ-24; task 26; CMS-ADM-03, OPS-03, Q-16): the rule decides first;
 * only HQ admissions officers decide an exception, two different ones to approve it, never the
 * requester; every decision carries a reason code. No AI decides here. Real route:
 * `GET /v1/eligibility-exceptions`, `POST /v1/applications/{id}/eligibility/exception-decision`.
 */
export function ExceptionsPage() {
  const viewer = useViewer();
  const q = useHqQuery('eligibility-exceptions', (v) => api.eligibilityExceptions(v));
  return (
    <>
      <PageHead
        title="Eligibility exceptions"
        meta="The entry rule decides first. When it does not pass an applicant, a counsellor may ask headquarters for an exception. Two officers must approve one; a franchise cannot enrol an applicant the rule refused."
      />
      <HqQueryState q={q}>
        {(page) => (
          <ApprovalQueue<Row>
            caption="Eligibility exceptions"
            more={page.nextCursor !== null}
            rows={page.items.map((e) => ({ ...e, id: e.applicationId }))}
            queryKey={['hq', 'eligibility-exceptions']}
            permission="admissions.eligibility_exception.decide"
            facts={(e) => ({
              requestedBy: e.requestedBy,
              requestedAt: e.requestedAt,
              aboutPersonId: null,
              approvedBy: e.firstApprovedBy === null ? [] : [e.firstApprovedBy],
              pending: true,
            })}
            status={(e) =>
              e.firstApprovedBy === null ? (
                <StatusChip tone="warning">Waiting for a decision</StatusChip>
              ) : (
                <StatusChip tone="info">Waiting for a second approval</StatusChip>
              )
            }
            eyebrow="Eligibility exception"
            title={(e) => e.applicationNumber}
            details={(e) => detailsOf(e, viewer.personId)}
            rule="The entry rule decides first. Two different officers approve an exception, never the one who asked; a refusal by either ends it. Every decision carries its reason."
            columns={COLUMNS}
            actions={ACTIONS}
            run={(e, chosen, _reason, key) => {
              const body = ACTIONS.find((a) => a.id === chosen.id)?.body;
              if (body === undefined) throw new Error('unknown decision');
              return api.decideEligibilityException(viewer, e.applicationId, body, key);
            }}
            emptyTitle="No exceptions waiting"
            emptyText="Requests from counsellors appear here."
          />
        )}
      </HqQueryState>
    </>
  );
}
