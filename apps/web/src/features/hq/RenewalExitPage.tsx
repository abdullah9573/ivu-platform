'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { CheckRow, PageHead } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { formatCalendarDay } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState, useHqQuery } from './shared';

const TENANT_ID = 't-franchise';
const STEP_WORD: Record<string, string> = {
  identities: 'Staff sign-in access removed',
  domains: 'Domains released',
  integrations: 'External integrations disconnected',
  local_copies: 'Local copies destroyed',
  export: 'Final archive exported',
};
const RENEWAL_WORD: Record<string, string> = {
  open: 'Open',
  renewed: 'Renewed',
  not_renewed: 'Not renewed',
};

/** Franchise renewals, exit closing panel and offboarding (tasks 50–52; design 07-15). */
export function RenewalExitPage() {
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const canRenew = viewer.permissions.includes('franchise.renewal.manage');
  const canExit = viewer.permissions.includes('franchise.exit.approve');
  const canOffboard = viewer.permissions.includes('core.tenant.offboard');
  const canReview = viewer.permissions.includes('core.offboarding.review');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const run = async (work: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setError('');
    try {
      await work();
      await client.invalidateQueries({ queryKey: ['hq'] });
      setDone(message);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not save this. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHead title="Renewals and exit" meta="Agreement renewals, student transfers and closing checklists." />
      <Banner tone="info" title="Students stay protected.">
        Suspending a franchise stops new recruitment only. Current students keep full access to classes, grades and records.
      </Banner>
      {done ? <div role="status"><Banner tone="success" title={done}>Saved to the franchise record.</Banner></div> : null}
      {error ? <div role="alert"><Banner tone="danger" title="This was not saved.">{error}</Banner></div> : null}
      {canRenew || viewer.permissions.includes('franchise.contract.read') ? (
        <RenewalSection canRenew={canRenew} busy={busy} run={run} keyFor={keyFor} />
      ) : null}
      {canExit || canOffboard ? (
        <ExitSection canExit={canExit} busy={busy} run={run} keyFor={keyFor} />
      ) : null}
      {canOffboard || canReview ? (
        <OffboardingSection canOffboard={canOffboard} canReview={canReview} busy={busy} run={run} keyFor={keyFor} />
      ) : null}
    </>
  );
}

function RenewalSection({ canRenew, busy, run, keyFor }: { canRenew: boolean; busy: boolean; run: (w: () => Promise<unknown>, m: string) => Promise<void>; keyFor: ReturnType<typeof useIdempotencyKey> }) {
  const viewer = useViewer();
  const q = useHqQuery('franchise-renewal', (v) => api.franchiseRenewal(v, TENANT_ID));
  return (
    <section className="app-group" aria-label="Renewals">
      <h2>Renewal</h2>
      <HqQueryState q={q}>
        {(r) => (
          <>
            <p className="muted">
              Current agreement ends {r.currentVersion ? formatCalendarDay(r.currentVersion.expiresOn) : 'not set'} ·{' '}
              {r.case ? RENEWAL_WORD[r.case.status] ?? r.case.status : 'No open case'}
            </p>
            {canRenew && r.case?.status === 'open' ? (
              <div className="row">
                <Button disabled={busy} onClick={() => void run(() => api.decideFranchiseRenewal(viewer, TENANT_ID, { decision: 'renew', rowVersion: r.case!.rowVersion }, keyFor(['ren-y', r.case!.id])), 'Agreement renewed.')}>Approve renewal</Button>
                <Button variant="danger" disabled={busy} onClick={() => void run(() => api.decideFranchiseRenewal(viewer, TENANT_ID, { decision: 'not_renew', reasonCode: 'hq_decision', rowVersion: r.case!.rowVersion }, keyFor(['ren-n', r.case!.id])), 'Marked non-renewed.')}>Do not renew</Button>
              </div>
            ) : null}
          </>
        )}
      </HqQueryState>
    </section>
  );
}

function ExitSection({ canExit, busy, run, keyFor }: { canExit: boolean; busy: boolean; run: (w: () => Promise<unknown>, m: string) => Promise<void>; keyFor: ReturnType<typeof useIdempotencyKey> }) {
  const viewer = useViewer();
  const q = useHqQuery('franchise-exit', (v) => api.franchiseExitCase(v, TENANT_ID));
  return (
    <section className="app-group" aria-label="Closing">
      <h2>Closing</h2>
      <HqQueryState q={q}>
        {(ex) => (
          <>
            <ul className="screen-checks">
              <CheckRow state={ex.studentsMovedAt ? 'done' : 'todo'} title="Students moved to a continuing centre" sub={ex.studentsMovedAt ? 'Moved' : 'Waiting'} status={null} />
              <CheckRow state={ex.refunds.refundsInFlight === 0 && ex.refunds.payments.length === 0 ? 'done' : 'todo'} title="Refunds owed" sub={`${ex.refunds.payments.length} payments remaining`} status={null} />
              <CheckRow state={ex.accessRemovedAt ? 'done' : 'todo'} title="Local access removed" sub={ex.accessRemovedAt ? 'Removed' : 'Waiting'} status={null} />
            </ul>
            {canExit ? (
              <div className="row">
                {!ex.studentsMovedAt ? <Button disabled={busy} onClick={() => void run(() => api.runExitStep(viewer, TENANT_ID, 'move-students', keyFor(['ex-m', ex.id])), 'Students moved.')}>Move students</Button> : null}
                {!ex.accessRemovedAt ? <Button variant="danger" disabled={busy} onClick={() => void run(() => api.runExitStep(viewer, TENANT_ID, 'remove-access', keyFor(['ex-a', ex.id])), 'Local access removed.')}>Remove local access</Button> : null}
              </div>
            ) : null}
          </>
        )}
      </HqQueryState>
    </section>
  );
}

function OffboardingSection({ canOffboard, canReview, busy, run, keyFor }: { canOffboard: boolean; canReview: boolean; busy: boolean; run: (w: () => Promise<unknown>, m: string) => Promise<void>; keyFor: ReturnType<typeof useIdempotencyKey> }) {
  const viewer = useViewer();
  const q = useHqQuery('tenant-offboarding', (v) => api.tenantOffboarding(v, TENANT_ID));
  return (
    <section className="app-group" aria-label="Offboarding">
      <h2>Offboarding checklist</h2>
      <HqQueryState q={q}>
        {(ob) => {
          const steps = [
            { key: 'identities', done: Boolean(ob.identitiesCheckedAt) },
            { key: 'domains', done: Boolean(ob.domainsRevokedAt) },
            { key: 'integrations', done: Boolean(ob.integrationsDisabledAt) },
            { key: 'local_copies', done: Boolean(ob.localCopiesDeletedAt) },
            { key: 'export', done: Boolean(ob.exportId) },
          ];
          const allDone = steps.every((s) => s.done);
          return (
            <>
              <div className="row"><StatusChip tone={ob.status === 'closed' ? 'success' : 'warning'}>{ob.status === 'closed' ? 'Closed' : ob.status === 'submitted' ? 'Waiting for review' : 'Open'}</StatusChip></div>
              <ul className="screen-checks">
                {steps.map((s) => <CheckRow key={s.key} state={s.done ? 'done' : 'todo'} title={STEP_WORD[s.key] ?? s.key} sub={s.done ? 'Done' : 'Waiting'} status={null} />)}
              </ul>
              <div className="row">
                {canOffboard && ob.status === 'open' && allDone ? <Button disabled={busy} onClick={() => void run(() => api.runOffboardingStep(viewer, TENANT_ID, 'submit', keyFor(['ob-s'])), 'Submitted for independent review.')}>Submit for review</Button> : null}
                {canReview && ob.status === 'submitted' && ob.submittedBy !== viewer.personId ? <Button variant="primary" disabled={busy} onClick={() => void run(() => api.runOffboardingStep(viewer, TENANT_ID, 'review', keyFor(['ob-r'])), 'Independent review complete.')}>Complete independent review</Button> : null}
              </div>
            </>
          );
        }}
      </HqQueryState>
    </section>
  );
}
