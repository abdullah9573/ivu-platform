'use client';

import type { Onboarding, ReviewSuspensionRequest, TenantStatusChange } from '@ivu/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Banner, Button, Select, StatusChip, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { CheckRow } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import type { LifecycleAction } from '@/lib/api-pilot';
import { formatDateTime } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState, useHqQuery } from './shared';

interface StoredChange { action: LifecycleAction; id: string; requestedBy: string; state: TenantStatusChange['state']; reviewState: TenantStatusChange['reviewState'] }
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
const storageKey = (tenantId: string) => `ivu.pendingLifecycle.${tenantId}`;

function readStored(tenantId: string): StoredChange | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(storageKey(tenantId));
    return raw ? (JSON.parse(raw) as StoredChange) : null;
  } catch { return null; }
}
function saveStored(tenantId: string, change: StoredChange | null) {
  if (typeof window === 'undefined') return;
  if (change) window.sessionStorage.setItem(storageKey(tenantId), JSON.stringify(change));
  else window.sessionStorage.removeItem(storageKey(tenantId));
}
function toStored(action: LifecycleAction, c: TenantStatusChange): StoredChange {
  return { action, id: c.id, requestedBy: c.requestedBy, state: c.state, reviewState: c.reviewState };
}

function allowedLifecycle(status: string, perms: string[]) {
  const list: { action: LifecycleAction; label: string; perm: string }[] = [];
  if (status === 'onboarding' || status === 'approved') list.push({ action: 'activate', label: 'Request activation', perm: 'franchise.lifecycle.activate' });
  if (status === 'active') list.push({ action: 'suspend', label: 'Suspend franchise', perm: 'franchise.lifecycle.suspend' });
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
  const [pending, setPending] = useState<StoredChange | null>(() => readStored(tenantId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  useEffect(() => {
    const saved = readStored(tenantId);
    if (!saved || saved.action !== 'activate') return;
    void api.readLifecycleChange(viewer, tenantId, saved.id).then((fresh) => {
      if (fresh.state === 'pending') setPending(toStored('activate', fresh));
      else { saveStored(tenantId, null); setPending(null); }
    }).catch(() => undefined);
  }, [tenantId, viewer]);

  const updatePending = (next: StoredChange | null) => { saveStored(tenantId, next); setPending(next); };
  const run: RunFn = async (work, message) => {
    setBusy(true); setError('');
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
          <LifecycleActionsBlock ob={ob} tenantId={tenantId} pending={pending} setPending={updatePending} busy={busy} run={run} keyFor={keyFor} personId={viewer.personId} />
        </section>
      )}
    </HqQueryState>
  );
}

function TeachOutBlock({ ob, tenantId, busy, run, keyFor }: { ob: Onboarding; tenantId: string; busy: boolean; run: RunFn; keyFor: ReturnType<typeof useIdempotencyKey> }) {
  const viewer = useViewer();
  const [planFileId, setPlanFileId] = useState('');
  const canActivate = viewer.permissions.includes('franchise.lifecycle.activate');
  const plan = ob.teachOutPlans[0] ?? null;
  return (
    <div className="app-group">
      <h3>Teach-out plan</h3>
      <p className="muted">{plan ? `Version ${plan.versionNo} · ${plan.status === 'approved' ? `Approved ${formatDateTime(plan.approvedAt ?? '')}` : 'Waiting for approval'}` : 'No teach-out plan on file yet.'}</p>
      {canActivate ? <div className="row"><TextField label="Uploaded plan file ID" value={planFileId} onChange={(e) => setPlanFileId(e.target.value)} /><Button disabled={busy || !planFileId.trim()} onClick={() => void run(() => api.createTeachOutPlan(viewer, tenantId, { planFileId: planFileId.trim() }, keyFor(['to', tenantId, planFileId])), 'Teach-out plan submitted.')}>Submit plan</Button></div> : null}
      {plan && plan.status !== 'approved' && canActivate && plan.preparedBy !== viewer.personId ? <div><Button disabled={busy} onClick={() => void run(() => api.approveTeachOutPlan(viewer, tenantId, plan.id, { rowVersion: plan.rowVersion }, keyFor(['to-app', plan.id])), 'Teach-out plan approved.')}>Approve teach-out plan</Button></div> : null}
    </div>
  );
}

function LifecycleActionsBlock({ ob, tenantId, pending, setPending, busy, run, keyFor, personId }: { ob: Onboarding; tenantId: string; pending: StoredChange | null; setPending: (p: StoredChange | null) => void; busy: boolean; run: RunFn; keyFor: ReturnType<typeof useIdempotencyKey>; personId: string }) {
  const viewer = useViewer();
  const [reasonCode, setReasonCode] = useState('onboarding_complete');
  const actions = allowedLifecycle(ob.tenantStatus, viewer.permissions);
  if (actions.length === 0 && !pending) return null;
  const isSuspensionReview = pending?.action === 'suspend' && pending.reviewState === 'pending';
  const decideTwoPerson = (d: 'approve' | 'reject') => {
    if (!pending || pending.action === 'suspend') return;
    const action = pending.action;
    void run(async () => { await api.decideLifecycleChange(viewer, tenantId, action, pending.id, d, d === 'reject' ? 'hq_rejected' : reasonCode, keyFor(['lc', d, pending.id])); setPending(null); }, `Franchise ${action} ${d === 'approve' ? 'approved' : 'rejected'}.`);
  };
  const reviewSuspend = (outcome: ReviewSuspensionRequest['outcome']) =>
    pending && void run(async () => { await api.reviewSuspension(viewer, tenantId, pending.id, { outcome, reasonCode: outcome === 'upheld' ? 'compliance_hold' : 'remediation_verified' }, keyFor(['lc-rev', pending.id, outcome])); setPending(null); }, `Suspension ${outcome}.`);
  return (
    <div className="app-group">
      <h3>Lifecycle changes (two-person approval)</h3>
      {pending ? <Banner tone="info" title={isSuspensionReview ? 'Suspension waiting for second review' : `Pending ${pending.action} request`}>{pending.requestedBy === personId ? 'Waiting for a second HQ approver.' : isSuspensionReview ? 'Confirm whether the suspension is upheld or overturned.' : 'Review and decide this request.'}</Banner> : null}
      {pending && pending.requestedBy !== personId ? (
        isSuspensionReview
          ? <div className="row"><Button variant="primary" disabled={busy} onClick={() => reviewSuspend('upheld')}>Uphold suspension</Button><Button disabled={busy} onClick={() => reviewSuspend('overturned')}>Overturn suspension</Button></div>
          : <div className="row"><Button variant="primary" disabled={busy} onClick={() => decideTwoPerson('approve')}>Approve</Button><Button disabled={busy} onClick={() => decideTwoPerson('reject')}>Reject</Button></div>
      ) : null}
      {!pending && actions.length > 0 ? (
        <>
          <Select label="Reason" value={reasonCode} onChange={setReasonCode} options={LIFECYCLE_REASONS} />
          <div className="row">{actions.map((a) => <Button key={a.action} disabled={busy} onClick={() => void run(async () => { const res = await api.requestLifecycleChange(viewer, tenantId, a.action, reasonCode, keyFor(['lc-req', tenantId, a.action, reasonCode])); setPending(res.state === 'pending' || res.reviewState === 'pending' ? toStored(a.action, res) : null); }, a.action === 'suspend' ? 'Franchise suspended and sent for second review.' : `${a.label} sent for second-person approval.`)}>{a.label}</Button>)}</div>
        </>
      ) : null}
    </div>
  );
}
