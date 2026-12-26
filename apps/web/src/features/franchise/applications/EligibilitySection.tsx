'use client';

import type { EligibilityView, ExceptionRequestReason, StaffApplication } from '@ivu/contracts';
import { useState } from 'react';
import { Banner, Button, DataTable, type DataTableColumn } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { Loaded, Status } from '../ui';
import { CheckDialog, ReasonDialog, useCommand } from './dialogs';
import { useAfterCommand, useEligibility } from './queries';
import { BLOCKER, EXCEPTION_REASON, FINDING, METHOD, OUTCOME } from './words';

type Open = 'check' | 'exception' | null;

const checkColumns: DataTableColumn<EligibilityView['checks'][number] & Record<string, unknown>>[] =
  [
    { key: 'checkCode', label: 'Check', render: (c) => c.checkCode.replaceAll('_', ' ') },
    { key: 'finding', label: 'Finding', render: (c) => FINDING[c.finding] },
    { key: 'method', label: 'How', render: (c) => METHOD[c.method] },
    { key: 'recordedAt', label: 'Recorded', render: (c) => formatDate(c.recordedAt) },
  ];

/** The commands the server allows now; the rule decides, the screen never does. */
function Actions({ view, open }: { view: EligibilityView; open: (o: Open) => void }) {
  const viewer = useViewer();
  const after = useAfterCommand(view.applicationId);
  const evaluate = useCommand(() => undefined);
  const can = (a: EligibilityView['allowedActions'][number]) => view.allowedActions.includes(a);
  return (
    <>
      {evaluate.failed ? (
        <Banner tone="danger" title="The rule did not run.">
          {evaluate.failed}
        </Banner>
      ) : null}
      <div className="row">
        {can('record_check') && view.rule ? (
          <Button onClick={() => open('check')}>Record a finding</Button>
        ) : null}
        {can('evaluate') ? (
          <Button
            onClick={() =>
              void evaluate.run(async (key) =>
                after(await api.evaluateEligibility(viewer, view.applicationId, key)),
              )
            }
            disabled={evaluate.busy}
          >
            {evaluate.busy ? 'Running' : 'Run the eligibility rule'}
          </Button>
        ) : null}
        {can('request_exception') ? (
          <Button onClick={() => open('exception')}>Ask headquarters for an exception</Button>
        ) : null}
      </div>
    </>
  );
}

/** The dialog of the eligibility command chosen. */
function EligibilityDialogs(p: {
  view: EligibilityView;
  application: StaffApplication;
  open: Open;
  close: () => void;
}) {
  const { view, application, open, close } = p;
  const viewer = useViewer();
  const after = useAfterCommand(view.applicationId);
  return (
    <>
      {open === 'check' && view.rule ? (
        <CheckDialog
          rule={view.rule}
          documents={application.documents}
          send={async (body, key) =>
            after(await api.recordEligibilityCheck(viewer, view.applicationId, body, key))
          }
          onClose={close}
          onDone={close}
        />
      ) : null}
      {open === 'exception' ? (
        <ReasonDialog<ExceptionRequestReason>
          title="Ask headquarters for an exception"
          text="Two admissions officers at headquarters decide. You are told the result here."
          button="Send request"
          reasons={EXCEPTION_REASON}
          send={async (reasonCode, key) =>
            after(
              await api.requestEligibilityException(
                viewer,
                view.applicationId,
                { reasonCode },
                key,
              ),
            )
          }
          onClose={close}
          onDone={close}
        />
      ) : null}
    </>
  );
}

function Body({ view, application }: { view: EligibilityView; application: StaffApplication }) {
  const [open, setOpen] = useState<Open>(null);
  const close = () => setOpen(null);
  return (
    <>
      <p>
        Result: <Status>{OUTCOME[view.outcome]}</Status>
      </p>
      {view.rule === null ? (
        <p className="muted">No eligibility rule is in force for this programme yet.</p>
      ) : null}
      {view.outcome === 'not_eligible' ? (
        <Banner tone="warning" title="You cannot override this result.">
          Only the admissions officers at headquarters can grant an exception.
        </Banner>
      ) : null}
      {view.offerBlockers.length ? (
        <ul aria-label="Before an offer">
          {view.offerBlockers.map((b) => (
            <li key={b}>{BLOCKER[b]}</li>
          ))}
        </ul>
      ) : null}
      {view.offerBlockers.includes('identity_not_confirmed') ? (
        // HQ has no queue of applications waiting for an identity check yet: the counsellor passes
        // this reference on (IdentityChecksPage).
        <p className="muted">
          Reference for headquarters&apos; identity check: <code>{view.applicationId}</code>
        </p>
      ) : null}
      {view.checks.length ? (
        <DataTable
          columns={checkColumns}
          rows={view.checks.map((c) => ({ ...c }))}
          caption="Findings"
        />
      ) : null}
      <Actions view={view} open={setOpen} />
      <EligibilityDialogs view={view} application={application} open={open} close={close} />
    </>
  );
}

/**
 * The eligibility part of an application (CMS-ADM-03, OPS-03; Milestone 1 task 26): the rule's
 * checks, the findings recorded, the outcome and what blocks an offer. The counsellor records
 * findings and runs the rule; a "not eligible" result only goes to headquarters as a request.
 */
export function EligibilitySection({ application }: { application: StaffApplication }) {
  const q = useEligibility(application.id);
  return (
    <section className="app-group">
      <h2>Eligibility</h2>
      <Loaded q={q} back="/franchise/applications" backLabel="Back to applications">
        {(view) => <Body view={view} application={application} />}
      </Loaded>
    </section>
  );
}
