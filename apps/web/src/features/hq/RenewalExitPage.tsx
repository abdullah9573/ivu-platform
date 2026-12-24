'use client';

import type { RemediationCategory } from '@ivu/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Banner, Button, Select, StatusChip, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { CheckRow, PageHead } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { formatCalendarDay } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState, useHqQuery } from './shared';

const STEP_WORD: Record<string, string> = {
  identities: 'Staff sign-in access removed',
  domains: 'Domains released',
  integrations: 'External integrations disconnected',
  local_copies: 'Local copies destroyed',
  export: 'Final archive exported',
};
const RENEWAL_WORD: Record<string, string> = { open: 'Open', renewed: 'Renewed', not_renewed: 'Not renewed' };
const OFFBOARDING_STEPS = ['identities', 'domains', 'integrations', 'local-copies'] as const;
const REMEDIATION_CATS = [
  { value: 'compliance', label: 'Compliance' },
  { value: 'finance', label: 'Finance' },
  { value: 'academic_quality', label: 'Academic quality' },
  { value: 'student_support', label: 'Student support' },
  { value: 'safeguarding', label: 'Safeguarding' },
  { value: 'staffing', label: 'Staffing' },
  { value: 'teach_out', label: 'Teach-out' },
  { value: 'other', label: 'Other' },
];
type RunFn = (w: () => Promise<unknown>, m: string) => Promise<void>;

/** Franchise renewals, exit closing panel and offboarding (tasks 50–52; design 07-15). */
export function RenewalExitPage({ tenantId: tenantIdProp }: { tenantId?: string }) {
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const [selectedTenant, setSelectedTenant] = useState(tenantIdProp ?? '');
  useEffect(() => {
    if (tenantIdProp) return;
    const fromQuery = new URLSearchParams(window.location.search).get('tenantId');
    if (fromQuery) setSelectedTenant(fromQuery);
  }, [tenantIdProp]);
  const tenantId = selectedTenant.trim();
  const canRenew = viewer.permissions.includes('franchise.renewal.manage');
  const canExit = viewer.permissions.includes('franchise.exit.approve');
  const canOffboard = viewer.permissions.includes('core.tenant.offboard');
  const canReview = viewer.permissions.includes('core.offboarding.review');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const run: RunFn = async (work, message) => {
    setBusy(true); setError('');
    try { await work(); await client.invalidateQueries({ queryKey: ['hq'] }); setDone(message); }
    catch (e) { setError(e instanceof ApiError ? e.message : 'We could not save this. Try again.'); }
    finally { setBusy(false); }
  };

  return (
    <>
      <PageHead title="Renewals and exit" meta="Agreement renewals, student transfers and closing checklists." />
      <Banner tone="info" title="Students stay protected.">
        Suspending a franchise stops new recruitment only. Current students keep full access to classes, grades and records.
      </Banner>
      {!tenantIdProp ? (
        <div className="row"><TextField label="Franchise tenant ID" value={selectedTenant} onChange={(e) => setSelectedTenant(e.target.value)} /></div>
      ) : null}
      {done ? <div role="status"><Banner tone="success" title={done}>Saved to the franchise record.</Banner></div> : null}
      {error ? <div role="alert"><Banner tone="danger" title="This was not saved.">{error}</Banner></div> : null}
      {!tenantId ? (
        <Banner tone="info" title="Choose a franchise">Open this page from a franchise contract or enter its tenant ID above.</Banner>
      ) : (
        <>
          {canRenew ? <RenewalSection tenantId={tenantId} busy={busy} run={run} keyFor={keyFor} /> : null}
          {canExit ? <ExitSection tenantId={tenantId} busy={busy} run={run} keyFor={keyFor} /> : null}
          {canOffboard || canReview ? <OffboardingSection tenantId={tenantId} canOffboard={canOffboard} canReview={canReview} busy={busy} run={run} keyFor={keyFor} /> : null}
        </>
      )}
    </>
  );
}

function RemediationItemRow({ it, tenantId, busy, run, keyFor }: { it: import('@ivu/contracts').RemediationItem; tenantId: string; busy: boolean; run: RunFn; keyFor: ReturnType<typeof useIdempotencyKey> }) {
  const viewer = useViewer();
  const [fileId, setFileId] = useState('');
  const lastSubmitter = it.evidence[0]?.submittedBy;
  return (
    <li className="app-group">
      <CheckRow state={it.status === 'closed' ? 'done' : 'todo'} title={it.description} sub={`${it.category.replaceAll('_', ' ')} · due ${formatCalendarDay(it.dueOn)}`} status={it.status === 'closed' ? 'Closed' : it.overdue ? 'Overdue' : it.status === 'evidence_submitted' ? 'Evidence submitted' : 'Open'} />
      {it.status === 'open' ? (
        <div className="row">
          <TextField label="Evidence file ID" value={fileId} onChange={(e) => setFileId(e.target.value)} />
          <Button disabled={busy || !fileId.trim()} onClick={() => void run(async () => { await api.submitRemediationEvidence(viewer, tenantId, it.id, { fileId: fileId.trim(), rowVersion: it.rowVersion }, keyFor(['rem-ev', it.id, fileId])); setFileId(''); }, 'Evidence submitted.')}>Submit evidence</Button>
        </div>
      ) : null}
      {it.status === 'evidence_submitted' && lastSubmitter !== viewer.personId ? (
        <div className="row">
          <Button disabled={busy} onClick={() => void run(() => api.decideRemediationItem(viewer, tenantId, it.id, { outcome: 'accepted', rowVersion: it.rowVersion }, keyFor(['rem-acc', it.id])), 'Remediation item closed.')}>Accept evidence</Button>
          <Button disabled={busy} onClick={() => void run(() => api.decideRemediationItem(viewer, tenantId, it.id, { outcome: 'reopened', rowVersion: it.rowVersion }, keyFor(['rem-reo', it.id])), 'Remediation item reopened.')}>Reopen</Button>
        </div>
      ) : null}
    </li>
  );
}

function RenewalSection({ tenantId, busy, run, keyFor }: { tenantId: string; busy: boolean; run: RunFn; keyFor: ReturnType<typeof useIdempotencyKey> }) {
  const viewer = useViewer();
  const q = useHqQuery(`franchise-renewal-${tenantId}`, (v) => api.franchiseRenewal(v, tenantId));
  const [cat, setCat] = useState<RemediationCategory>('compliance');
  const [desc, setDesc] = useState('');
  const [dueOn, setDueOn] = useState('2027-03-31');
  return (
    <section className="app-group" aria-label="Renewals">
      <h2>Renewal</h2>
      <HqQueryState q={q}>
        {(r) => (
          <>
            <p className="muted">Current agreement ends {r.currentVersion ? formatCalendarDay(r.currentVersion.expiresOn) : 'not set'} · {r.case ? RENEWAL_WORD[r.case.status] ?? r.case.status : 'No open case'}</p>
            {!r.case ? <Button disabled={busy} onClick={() => void run(() => api.openRenewalCase(viewer, tenantId, keyFor(['ren-open', tenantId])), 'Renewal case opened.')}>Open renewal case</Button> : null}
            {r.case && r.case.items.length > 0 ? (
              <ul className="screen-checks">{r.case.items.map((it) => <RemediationItemRow key={it.id} it={it} tenantId={tenantId} busy={busy} run={run} keyFor={keyFor} />)}</ul>
            ) : null}
            {r.case?.status === 'open' ? (
              <>
                <div className="row">
                  <Select label="Category" value={cat} onChange={(v) => setCat(v as RemediationCategory)} options={REMEDIATION_CATS} />
                  <TextField label="Remediation item" value={desc} onChange={(e) => setDesc(e.target.value)} />
                  <TextField label="Due date" type="date" value={dueOn} onChange={(e) => setDueOn(e.target.value)} />
                  <Button disabled={busy || !desc.trim()} onClick={() => void run(async () => { await api.createRemediationItem(viewer, tenantId, { category: cat, description: desc.trim(), ownerPersonId: viewer.personId, dueOn }, keyFor(['rem-add', r.case!.id, desc])); setDesc(''); }, 'Remediation item added.')}>Add remediation</Button>
                </div>
                <div className="row">
                  <Button disabled={busy} onClick={() => void run(() => api.decideFranchiseRenewal(viewer, tenantId, { decision: 'renew', rowVersion: r.case!.rowVersion }, keyFor(['ren-y', r.case!.id])), 'Agreement renewed.')}>Approve renewal</Button>
                  <Button variant="danger" disabled={busy} onClick={() => void run(() => api.decideFranchiseRenewal(viewer, tenantId, { decision: 'not_renew', reasonCode: 'hq_decision', rowVersion: r.case!.rowVersion }, keyFor(['ren-n', r.case!.id])), 'Marked non-renewed.')}>Do not renew</Button>
                </div>
              </>
            ) : null}
          </>
        )}
      </HqQueryState>
    </section>
  );
}

function ExitSection({ tenantId, busy, run, keyFor }: { tenantId: string; busy: boolean; run: RunFn; keyFor: ReturnType<typeof useIdempotencyKey> }) {
  const viewer = useViewer();
  const q = useHqQuery(`franchise-exit-${tenantId}`, (v) => api.franchiseExitCase(v, tenantId));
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
            <div className="row">
              {!ex.studentsMovedAt ? <Button disabled={busy} onClick={() => void run(() => api.runExitStep(viewer, tenantId, 'move-students', keyFor(['ex-m', ex.id])), 'Students moved.')}>Move students</Button> : null}
              {!ex.accessRemovedAt ? <Button variant="danger" disabled={busy} onClick={() => void run(() => api.runExitStep(viewer, tenantId, 'remove-access', keyFor(['ex-a', ex.id])), 'Local access removed.')}>Remove local access</Button> : null}
            </div>
          </>
        )}
      </HqQueryState>
    </section>
  );
}

function OffboardingSection({ tenantId, canOffboard, canReview, busy, run, keyFor }: { tenantId: string; canOffboard: boolean; canReview: boolean; busy: boolean; run: RunFn; keyFor: ReturnType<typeof useIdempotencyKey> }) {
  const viewer = useViewer();
  const q = useHqQuery(`tenant-offboarding-${tenantId}`, (v) => (canOffboard ? api.tenantOffboarding(v, tenantId) : api.tenantOffboardingForReview(v, tenantId)));
  const [recipientId, setRecipientId] = useState('');
  return (
    <section className="app-group" aria-label="Offboarding">
      <h2>Offboarding checklist</h2>
      <HqQueryState q={q}>
        {(ob) => {
          const steps = [
            { key: 'identities', route: 'identities', done: Boolean(ob.identitiesCheckedAt) },
            { key: 'domains', route: 'domains', done: Boolean(ob.domainsRevokedAt) },
            { key: 'integrations', route: 'integrations', done: Boolean(ob.integrationsDisabledAt) },
            { key: 'local_copies', route: 'local-copies', done: Boolean(ob.localCopiesDeletedAt) },
            { key: 'export', route: 'export', done: Boolean(ob.exportId) },
          ];
          const allDone = steps.every((s) => s.done);
          return (
            <>
              <div className="row"><StatusChip tone={ob.status === 'closed' ? 'success' : 'warning'}>{ob.status === 'closed' ? 'Closed' : ob.status === 'submitted' ? 'Waiting for review' : 'Open'}</StatusChip></div>
              <ul className="screen-checks">{steps.map((s) => <CheckRow key={s.key} state={s.done ? 'done' : 'todo'} title={STEP_WORD[s.key] ?? s.key} sub={s.done ? 'Done' : 'Waiting'} status={null} />)}</ul>
              {canOffboard && ob.status === 'open' ? (
                <div className="row">
                  {OFFBOARDING_STEPS.map((st, idx) => !steps[idx]?.done ? <Button key={st} disabled={busy} onClick={() => void run(() => api.runOffboardingStep(viewer, tenantId, st, keyFor(['ob', st, tenantId])), `Recorded ${st.replaceAll('-', ' ')}.`)}>Complete {st.replaceAll('-', ' ')}</Button> : null)}
                  {!ob.exportId ? <><TextField label="Export recipient ID" value={recipientId} onChange={(e) => setRecipientId(e.target.value)} /><Button disabled={busy || !recipientId.trim()} onClick={() => void run(() => api.requestOffboardingExport(viewer, tenantId, { purposeCode: 'franchise_exit', recipientPersonId: recipientId.trim(), includePersonalData: false }, keyFor(['ob-exp', tenantId, recipientId])), 'Archive export requested.')}>Request export</Button></> : null}
                </div>
              ) : null}
              <div className="row">
                {canOffboard && ob.status === 'open' && allDone ? <Button disabled={busy} onClick={() => void run(() => api.runOffboardingStep(viewer, tenantId, 'submit', keyFor(['ob-s', tenantId])), 'Submitted for independent review.')}>Submit for review</Button> : null}
                {canReview && ob.status === 'submitted' && ob.submittedBy !== viewer.personId ? <Button variant="primary" disabled={busy} onClick={() => void run(() => api.runOffboardingStep(viewer, tenantId, 'review', keyFor(['ob-r', tenantId])), 'Independent review complete.')}>Complete independent review</Button> : null}
              </div>
            </>
          );
        }}
      </HqQueryState>
    </section>
  );
}
