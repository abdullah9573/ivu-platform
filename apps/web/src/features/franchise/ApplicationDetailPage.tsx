'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Banner,
  Button,
  DataTable,
  Dialog,
  NextStepCard,
  RadioGroup,
  TextArea,
  TextField,
  type DataTableColumn,
} from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { useParams } from '@/lib/router';
import { useFranchiseApplication } from '@/lib/useApi';
import {
  APPLICATION_STATUS,
  DOCUMENT_KIND,
  ELIGIBILITY,
  METHOD,
  OFFER_STATUS,
  type ApplicationCommandBody,
  type ApplicationDetail,
  type ApplicationDocument,
  type EligibilityDecision,
  type VerificationMethod,
} from './model';
import { errorText, Failed, Loaded, PageHead, Saved, Status, useWriteKey } from './ui';

const BACK = '/franchise/applications';
const BACK_LABEL = 'Go back to all applications';
const MIN_REASON = 20;

type Open =
  | { kind: 'verify'; document: ApplicationDocument }
  | { kind: 'request-exception' | 'withdraw-offer' | 'waitlist' }
  | { kind: 'make-offer' };

/** The commands that only need a written reason. */
const REASONED = {
  'request-exception': {
    title: 'Ask headquarters for an exception',
    text: 'The admissions officer at headquarters decides. You cannot change the result yourself. Say why this applicant should be considered.',
    label: 'Send request',
    note: 'Why should headquarters consider this applicant?',
    done: 'Exception request sent to headquarters.',
  },
  'withdraw-offer': {
    title: 'Withdraw this offer',
    text: 'The applicant is told the offer is withdrawn and why. The offer stays in the history.',
    label: 'Withdraw offer',
    note: 'Reason for withdrawing',
    done: 'Offer withdrawn.',
  },
  waitlist: {
    title: 'Put this applicant on the waitlist',
    text: 'The applicant is told they are on the waitlist. You can make an offer later.',
    label: 'Put on waitlist',
    note: 'Reason for the waitlist',
    done: 'Applicant put on the waitlist.',
  },
} as const;

const METHODS: { value: VerificationMethod; label: string }[] = [
  { value: 'file', label: METHOD.file },
  { value: 'video_call', label: METHOD.video_call },
  { value: 'post', label: METHOD.post },
];

function UpNext({ a, open }: { a: ApplicationDetail; open: (o: Open) => void }) {
  const unchecked = a.documents.filter((d) => !d.verification);
  const first = unchecked[0];
  const latest = a.eligibilityHistory.at(-1)?.outcome;
  if (a.allowedActions.includes('verify-document') && first)
    return (
      <NextStepCard
        title={`Check ${unchecked.length} ${unchecked.length === 1 ? 'document' : 'documents'}`}
        meta="Look at each document and record how you checked it"
        actionLabel="Check document"
        onAction={() => open({ kind: 'verify', document: first })}
      />
    );
  if (a.allowedActions.includes('make-offer'))
    return (
      <NextStepCard
        title="Make an offer"
        meta="The applicant is eligible and every document is checked"
        actionLabel="Make an offer"
        onAction={() => open({ kind: 'make-offer' })}
      />
    );
  if (a.allowedActions.includes('request-exception'))
    return (
      <NextStepCard
        title="This applicant is not eligible"
        meta="Only headquarters can grant an exception"
        actionLabel="Ask headquarters for an exception"
        onAction={() => open({ kind: 'request-exception' })}
      />
    );
  if (latest === 'exception_requested')
    return <NextStepCard title="Waiting for headquarters to decide the exception" />;
  if (a.equivalence === 'pending')
    return <NextStepCard title="Waiting for the equivalence check at headquarters" />;
  if (a.offer?.status === 'issued')
    return (
      <NextStepCard
        title="Waiting for the applicant to reply"
        meta={`Reply by ${formatDate(a.offer.expiresAt)}`}
      />
    );
  return null;
}

const documentColumns = (
  a: ApplicationDetail,
  open: (o: Open) => void,
): DataTableColumn<ApplicationDocument & Record<string, unknown>>[] => [
  { key: 'kind', label: 'Document', render: (d) => DOCUMENT_KIND[d.kind] },
  { key: 'fileName', label: 'File' },
  {
    key: 'verification',
    label: 'Check',
    render: (d) =>
      d.verification ? (
        <>
          <Status>{d.verification.result === 'matches' ? 'Matches' : 'Does not match'}</Status>{' '}
          <span className="muted">
            {METHOD[d.verification.method]}, {d.verification.by},{' '}
            {formatDateTime(d.verification.at)}
          </span>
        </>
      ) : (
        <Status>Not checked</Status>
      ),
  },
  {
    key: 'foreign',
    label: 'Issued abroad',
    render: (d) => (d.foreign ? 'Yes' : 'No'),
  },
  {
    key: '_actions',
    label: 'Action',
    render: (d) =>
      !d.verification && a.allowedActions.includes('verify-document') ? (
        <Button onClick={() => open({ kind: 'verify', document: d })}>Check document</Button>
      ) : (
        '—'
      ),
  },
];

const historyColumns: DataTableColumn<EligibilityDecision & Record<string, unknown>>[] = [
  { key: 'at', label: 'When', render: (e) => formatDateTime(e.at) },
  { key: 'outcome', label: 'Result', render: (e) => <Status>{ELIGIBILITY[e.outcome]}</Status> },
  { key: 'decidedBy', label: 'Decided by' },
  { key: 'ruleVersion', label: 'Rules' },
  { key: 'reason', label: 'Reason' },
];

const EQUIVALENCE: Record<ApplicationDetail['equivalence'], string> = {
  not_needed: '',
  pending: 'Waiting for headquarters',
  approved: 'Approved by headquarters',
  refused: 'Refused by headquarters',
};

function CommandDialog({
  a,
  current,
  onClose,
  onDone,
}: {
  a: ApplicationDetail;
  current: Open;
  onClose: () => void;
  onDone: (message: string, next: ApplicationDetail) => void;
}) {
  const viewer = useViewer();
  const [key, afterError] = useWriteKey();
  const [method, setMethod] = useState<VerificationMethod | undefined>();
  const [result, setResult] = useState<'matches' | 'does_not_match' | undefined>();
  const [reason, setReason] = useState('');
  const [offerKind, setOfferKind] = useState<'conditional' | 'unconditional' | undefined>();
  const [conditions, setConditions] = useState('');
  const [replyBy, setReplyBy] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');

  const send = async (body: ApplicationCommandBody, message: string) => {
    setBusy(true);
    setFailed('');
    try {
      onDone(message, await api.applicationCommand(viewer, a.id, body, key));
    } catch (e) {
      afterError(e);
      setFailed(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const submit = () => {
    const found: Record<string, string> = {};
    if (current.kind === 'verify') {
      if (!method) found.method = 'Choose how you checked it.';
      if (!result) found.result = 'Choose the result.';
      setErrors(found);
      if (Object.keys(found).length || !method || !result) return;
      void send(
        { command: 'verify-document', documentId: current.document.id, method, result },
        'Document check recorded.',
      );
      return;
    }
    if (current.kind === 'make-offer') {
      const lines = conditions
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (!offerKind) found.kind = 'Choose the kind of offer.';
      if (offerKind === 'conditional' && lines.length === 0)
        found.conditions = 'Write at least one condition, one per line.';
      if (!replyBy) found.replyBy = 'Choose the date the applicant must reply by.';
      setErrors(found);
      if (Object.keys(found).length || !offerKind) return;
      void send(
        {
          command: 'make-offer',
          kind: offerKind,
          conditions: offerKind === 'conditional' ? lines : [],
          // A calendar date: the server ends the day in the intake's zone, not the browser's.
          replyBy,
        },
        'Offer sent. The applicant gets an email and replies in their portal.',
      );
      return;
    }
    if (reason.trim().length < MIN_REASON) {
      setErrors({ reason: 'Write at least one full sentence, 20 characters or more.' });
      return;
    }
    setErrors({});
    void send({ command: current.kind, reason: reason.trim() }, REASONED[current.kind].done);
  };

  const title =
    current.kind === 'verify'
      ? `Check the ${DOCUMENT_KIND[current.document.kind].toLowerCase()}`
      : current.kind === 'make-offer'
        ? 'Make an offer'
        : REASONED[current.kind].title;
  const label =
    current.kind === 'verify'
      ? 'Save check'
      : current.kind === 'make-offer'
        ? 'Send offer'
        : REASONED[current.kind].label;

  return (
    <Dialog open title={title} onClose={onClose}>
      {current.kind === 'verify' ? (
        <>
          <p>
            Record how you checked {current.document.fileName}. An offer can be made only when every
            document matches. The eligibility result is not changed here.
          </p>
          <RadioGroup
            legend="How did you check it?"
            options={METHODS}
            value={method}
            onChange={(v) => setMethod(v as VerificationMethod)}
          />
          {errors.method ? (
            <span className="ivu-error" role="alert">
              {errors.method}
            </span>
          ) : null}
          <RadioGroup
            legend="Result"
            options={[
              { value: 'matches', label: 'It matches the application' },
              { value: 'does_not_match', label: 'It does not match' },
            ]}
            value={result}
            onChange={(v) => setResult(v as 'matches' | 'does_not_match')}
          />
          {errors.result ? (
            <span className="ivu-error" role="alert">
              {errors.result}
            </span>
          ) : null}
        </>
      ) : current.kind === 'make-offer' ? (
        <>
          <p>The applicant gets an email and accepts or declines in their portal.</p>
          <RadioGroup
            legend="Kind of offer"
            options={[
              { value: 'unconditional', label: 'Unconditional' },
              { value: 'conditional', label: 'Conditional: the applicant must meet conditions' },
            ]}
            value={offerKind}
            onChange={(v) => setOfferKind(v as 'conditional' | 'unconditional')}
          />
          {errors.kind ? (
            <span className="ivu-error" role="alert">
              {errors.kind}
            </span>
          ) : null}
          {offerKind === 'conditional' ? (
            <TextArea
              label="Conditions, one per line"
              value={conditions}
              error={errors.conditions}
              onChange={setConditions}
            />
          ) : null}
          <TextField
            label="Reply by"
            type="date"
            value={replyBy}
            error={errors.replyBy}
            onChange={(e) => setReplyBy(e.target.value)}
          />
        </>
      ) : (
        <>
          <p>{REASONED[current.kind].text}</p>
          <TextArea
            label={REASONED[current.kind].note}
            value={reason}
            error={errors.reason}
            onChange={setReason}
          />
        </>
      )}
      {failed ? <Failed message={failed} /> : null}
      <div className="row">
        <Button variant="primary" onClick={submit} disabled={busy}>
          {busy ? 'Saving' : label}
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}

function Detail({ a }: { a: ApplicationDetail }) {
  const viewer = useViewer();
  const client = useQueryClient();
  const [current, setCurrent] = useState<Open | null>(null);
  const [done, setDone] = useState('');
  const latest = a.eligibilityHistory.at(-1);
  const open = (o: Open) => {
    setDone('');
    setCurrent(o);
  };
  const hasForeign = a.documents.some((d) => d.foreign);

  return (
    <>
      <PageHead
        title={a.applicantName}
        sub={`${a.applicationNumber} · ${a.programme} · ${a.intake}`}
        side={<Status>{APPLICATION_STATUS[a.status]}</Status>}
      />
      {done ? <Saved title={done} /> : null}
      <UpNext a={a} open={open} />

      <section className="app-group">
        <h2>Documents</h2>
        {a.documents.length === 0 ? (
          <p>No documents yet.</p>
        ) : (
          <DataTable
            columns={documentColumns(a, open)}
            rows={a.documents.map((d) => ({ ...d }))}
            caption="Documents"
          />
        )}
      </section>

      <section className="app-group">
        <h2>Eligibility</h2>
        <p>
          Result: <Status>{ELIGIBILITY[latest?.outcome ?? 'pending']}</Status>
        </p>
        {latest?.outcome === 'not_eligible' ? (
          <Banner tone="warning" title="You cannot override this result.">
            Only the admissions officer at headquarters can grant an exception.
          </Banner>
        ) : null}
        {hasForeign ? (
          <p>
            Qualification issued abroad: equivalence check{' '}
            <Status>{EQUIVALENCE[a.equivalence] || 'Not needed'}</Status>
          </p>
        ) : null}
        {a.allowedActions.includes('request-exception') ? (
          <div>
            <Button onClick={() => open({ kind: 'request-exception' })}>
              Ask headquarters for an exception
            </Button>
          </div>
        ) : null}
        {a.eligibilityHistory.length ? (
          <DataTable
            columns={historyColumns}
            rows={a.eligibilityHistory.map((e) => ({ ...e }))}
            caption="Eligibility history"
          />
        ) : null}
      </section>

      <section className="app-group">
        <h2>Offer</h2>
        {a.offer ? (
          <>
            <p>
              {a.offer.kind === 'conditional' ? 'Conditional offer' : 'Unconditional offer'}:{' '}
              <Status>{OFFER_STATUS[a.offer.status]}</Status>. Reply by{' '}
              {formatDate(a.offer.expiresAt)}. Made by {a.offer.issuedBy}.
            </p>
            {a.offer.conditions.length ? (
              <ul className="schedule" aria-label="Conditions">
                {a.offer.conditions.map((c) => (
                  <li key={c.code}>
                    <span>{c.description}</span>
                    <span>
                      {c.status === 'pending'
                        ? 'Waiting'
                        : c.status === 'met'
                          ? 'Met'
                          : c.status === 'waived'
                            ? 'Waived'
                            : 'Not met'}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : (
          <p>
            No offer yet. An offer can be made when the applicant is eligible and every document is
            checked.
          </p>
        )}
        <div className="row">
          {a.allowedActions.includes('make-offer') ? (
            <Button onClick={() => open({ kind: 'make-offer' })}>Make an offer</Button>
          ) : null}
          {a.allowedActions.includes('withdraw-offer') ? (
            <Button onClick={() => open({ kind: 'withdraw-offer' })}>Withdraw offer</Button>
          ) : null}
          {a.allowedActions.includes('waitlist') ? (
            <Button onClick={() => open({ kind: 'waitlist' })}>Put on waitlist</Button>
          ) : null}
        </div>
      </section>

      {current ? (
        <CommandDialog
          a={a}
          current={current}
          onClose={() => setCurrent(null)}
          onDone={(message, next) => {
            client.setQueryData(['franchise', viewer.tenantId, 'applications', a.id], next);
            void client.invalidateQueries({
              queryKey: ['franchise', viewer.tenantId, 'applications'],
              exact: true,
            });
            setCurrent(null);
            setDone(message);
          }}
        />
      ) : null}
      <div>
        <Button href={BACK}>{BACK_LABEL}</Button>
      </div>
    </>
  );
}

/**
 * One application: documents, the eligibility result and its history, and the offer (SRS OPS-03,
 * CMS-ADM-02..04, Q-16). The counsellor checks documents and offers to rule-eligible applicants;
 * a "not eligible" result is never overridden here, only sent to headquarters. A 404 from the API,
 * which is also the answer for another tenant's application, shows "not found".
 */
export function ApplicationDetailPage() {
  const { id = '' } = useParams();
  const q = useFranchiseApplication(id);
  return (
    <Loaded q={q} back={BACK} backLabel={BACK_LABEL}>
      {(a) => <Detail a={a} />}
    </Loaded>
  );
}
