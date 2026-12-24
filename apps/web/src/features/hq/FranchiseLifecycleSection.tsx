'use client';

import type { Onboarding } from '@ivu/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, Select, StatusChip, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { CheckRow } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState, useHqQuery } from './shared';

type LifecycleAction = 'activate' | 'suspend' | 'reinstate' | 'terminate';
interface PendingChange { action: LifecycleAction; changeId: string; requestedBy: string }
type RunFn = (w: () => Promise<unknown>, m: string) => Promise<void>;

const STATUS_WORD: Record<string, string> = {
  approved: 'Approved', onboarding: 'Onboarding', active: 'Active',
  suspended: 'Suspended', exiting: 'Closing', terminated: 'Terminated',
};
const TASK_WORD: Record<string, string> = {
  authorized_domains: 'Authorised domains verified', staff_identities: 'Staff accounts ready',
  staff_training: 'Staff training complete', payment_configuration: 'Payment setup done',
  compliance_checklist: 'Compliance checklist complete', refund_rules: 'Refund rules set',
};
const LIFECYCLE_REASONS = [
  { value: 'onboarding_complete', label: 'Onboarding complete' },
  { value: 'compliance_hold', label: 'Compliance hold' },
  { value: 'remediation_verified', label: 'Remediation verified' },
  { value: 'contract_ended', label: 'Contract ended' },
];

function allowedLifecycle(status: string, perms: string[]) {
  const list: { action: LifecycleAction; label: string; perm: string }[] = [];
  if (status === 'onboarding' || status === 'approved') list.push({ action: 'activate', label: 'Request activation', perm: 'franchise.lifecycle.activate' });
  if (status === 'active') list.push({ action: 'suspend', label: 'Request suspension', perm: 'franchise.lifecycle.suspend' });
  if (status === 'suspended') list.push({ action: 'reinstate', label: 'Request reinstatement', perm: 'franchise.lifecycle.reinstate' });
  if (status !== 'terminated') list.push({ action: 'terminate', label: 'Request termination', perm: 'franchise.lifecycle.terminate' });
  return list.filter((a) => perms.includes(a.perm));
}

/** Onboarding, teach-out plan and two-person lifecycle changes (task 21). */
export function FranchiseLifecycleSection({ tenantId }: { tenantId: string }) {
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const q = useHqQuery(`onboarding-${tenantId}`, (v) => api.franchiseOnboarding(v, tenantId));
  const [pending, setPending] = useState<PendingChange | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const run: RunFn = async (work, message) => {
    setBusy(true);
    setError('');
    try { await work(); await client.invalidateQueries({ queryKey: ['hq', `onboarding-${tenantId}`] }); setDone(message); }
    catch (e) { setError(e instanceof ApiError ? e.message : 'We could not save this. Try again.'); }
    finally { setBusy(false); }
  };
  return (
    <HqQueryState q={q}>
      {(ob) => (
        <section className="app-group" aria-label="Onboarding, teach-out and lifecycle">
          <div className="row"><h2>Onboarding and lifecycle</h2><StatusChip tone={ob.tenantStatus === 'active' ? 'success' : ob.tenantStatus === 'suspended' ? 'danger' : 'warning'}>{STATUS_WORD[ob.tenantStatus] ?? ob.tenantStatus}</StatusChip></div>
          {done ? <div role="status"><Banner tone="success" title={done}>Saved.</Banner></div> : null}
          {error ? <div role="alert"><Banner tone="danger" title="This was not saved.">{error}</Banner></div> : null}
          <ul className="screen-checks">{ob.tasks.map((t) => <CheckRow key={t.code} state={t.status === 'done' ? 'done' : 'todo'} title={TASK_WORD[t.code] ?? t.code.replaceAll('_', ' ')} sub={t.status === 'done' ? 'Done' : 'Waiting'} status={null} />)}</ul>
          <TeachOutBlock ob={ob} tenantId={tenantId} busy={busy} run={run} keyFor={keyFor} />
          <LifecycleActionsBlock ob={ob} tenantId={tenantId} pending={pending} setPending={setPending} busy={busy} run={run} keyFor={keyFor} personId={viewer.personId} />
        </section>
      )}
    </HqQueryState>
  );
}

function TeachOutBlock({ ob, tenantId, busy, run, keyFor }: { ob: Onboarding; tenantId: string; busy: boolean; run: RunFn; keyFor: ReturnType<typeof useIdempotencyKey> }) {
  const viewer = useViewer();
  const [fileId, setFileId] = useState('');
  const canEdit = viewer.permissions.includes('franchise.agreement.approve');
  const canApprove = viewer.permissions.includes('franchise.lifecycle.activate');
  const plan = ob.teachOutPlans[0] ?? null;
  return (
    <div className="app-group">
      <h3>Teach-out plan</h3>
      <p className="muted">{plan ? `Version ${plan.versionNo} · ${plan.status === 'approved' ? `Approved ${formatDateTime(plan.approvedAt ?? '')}` : 'Waiting for approval'}` : 'No teach-out plan on file yet.'}</p>
      {canEdit ? <div className="row"><TextField label="Uploaded plan file ID" value={fileId} onChange={(e) => setFileId(e.target.value)} /><Button disabled={busy || !fileId.trim()} onClick={() => void run(() => api.createTeachOutPlan(viewer, tenantId, { fileId }, keyFor(['to', tenantId, fileId])), 'Teach-out plan submitted.')}>Submit plan</Button></div> : null}
      {plan && plan.status !== 'approved' && canApprove && plan.preparedBy !== viewer.personId ? <div><Button disabled={busy} onClick={() => void run(() => api.approveTeachOutPlan(viewer, tenantId, plan.id, { rowVersion: plan.rowVersion }, keyFor(['to-app', plan.id])), 'Teach-out plan approved.')}>Approve teach-out plan</Button></div> : null}
    </div>
  );
}

function LifecycleActionsBlock({ ob, tenantId, pending, setPending, busy, run, keyFor, personId }: { ob: Onboarding; tenantId: string; pending: PendingChange | null; setPending: (p: PendingChange | null) => void; busy: boolean; run: RunFn; keyFor: ReturnType<typeof useIdempotencyKey>; personId: string }) {
  const viewer = useViewer();
  const [reasonCode, setReasonCode] = useState('onboarding_complete');
  const actions = allowedLifecycle(ob.tenantStatus, viewer.permissions);
  if (actions.length === 0 && !pending) return null;
  const decide = (d: 'approve' | 'reject') =>
    pending && void run(async () => { await api.decideLifecycleChange(viewer, tenantId, pending.action, pending.changeId, d, keyFor(['lc', d, pending.changeId])); setPending(null); }, `Franchise ${pending.action} ${d === 'approve' ? 'approved' : 'rejected'}.`);
  return (
    <div className="app-group">
      <h3>Lifecycle changes (two-person approval)</h3>
      {pending ? <Banner tone="info" title={`Pending ${pending.action} request`}>{pending.requestedBy === personId ? 'Waiting for a second HQ approver.' : 'Review and decide this request.'}</Banner> : null}
      {pending && pending.requestedBy !== personId ? <div className="row"><Button variant="primary" disabled={busy} onClick={() => decide('approve')}>Approve</Button><Button disabled={busy} onClick={() => decide('reject')}>Reject</Button></div> : null}
      {!pending && actions.length > 0 ? (
        <>
          <Select label="Reason" value={reasonCode} onChange={setReasonCode} options={LIFECYCLE_REASONS} />
          <div className="row">{actions.map((a) => <Button key={a.action} disabled={busy} onClick={() => void run(async () => { const res = await api.requestLifecycleChange(viewer, tenantId, a.action, reasonCode, keyFor(['lc-req', tenantId, a.action, reasonCode])); setPending({ action: a.action, changeId: res.changeId, requestedBy: res.requestedBy }); }, `${a.label} sent for second-person approval.`)}>{a.label}</Button>)}</div>
        </>
      ) : null}
    </div>
  );
}
