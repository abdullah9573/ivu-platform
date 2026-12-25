'use client';

import type { Onboarding, TenantStatusChange } from '@ivu/contracts';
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

interface StoredChange {
  action: LifecycleAction;
  id: string;
  requestedBy: string;
  state: TenantStatusChange['state'];
  reviewState: TenantStatusChange['reviewState'];
}
type RunFn = (w: () => Promise<unknown>, m: string) => Promise<void>;
type KeyFor = ReturnType<typeof useIdempotencyKey>;

const STATUS_WORD: Record<string, string> = {
  approved: 'Approved',
  onboarding: 'Onboarding',
  active: 'Active',
  suspended: 'Suspended',
  exiting: 'Closing',
  terminated: 'Terminated',
};
const TASK_WORD: Record<string, string> = {
  authorized_domains: 'Authorised domains verified',
  staff_identities: 'Staff accounts ready',
  staff_training: 'Staff training complete',
  payment_configuration: 'Payment setup done',
  compliance_checklist: 'Compliance checklist complete',
  refund_rules: 'Refund rules set',
};
const LIFECYCLE_REASONS = [
  { value: 'onboarding_complete', label: 'Onboarding complete' },
  { value: 'compliance_hold', label: 'Compliance hold' },
  { value: 'remediation_verified', label: 'Remediation verified' },
  { value: 'contract_ended', label: 'Contract ended' },
];
const storageKey = (tenantId: string) => `ivu.pendingLifecycle.${tenantId}`;
const readStored = (t: string): StoredChange | null => {
  try {
    const r = typeof window === 'undefined' ? null : window.sessionStorage.getItem(storageKey(t));
    return r ? (JSON.parse(r) as StoredChange) : null;
  } catch {
    return null;
  }
};
const saveStored = (t: string, c: StoredChange | null) => {
  if (typeof window === 'undefined') return;
  if (c) window.sessionStorage.setItem(storageKey(t), JSON.stringify(c));
  else window.sessionStorage.removeItem(storageKey(t));
};
const toStored = (action: LifecycleAction, c: TenantStatusChange): StoredChange => ({
  action,
  id: c.id,
  requestedBy: c.requestedBy,
  state: c.state,
  reviewState: c.reviewState,
});

function allowedLifecycle(status: string, perms: string[]) {
  const list: { action: LifecycleAction; label: string; perm: string }[] = [];
  if (status === 'onboarding' || status === 'approved')
    list.push({
      action: 'activate',
      label: 'Request activation',
      perm: 'franchise.lifecycle.activate',
    });
  if (status === 'active')
    list.push({
      action: 'suspend',
      label: 'Suspend franchise',
      perm: 'franchise.lifecycle.suspend',
    });
  if (status === 'suspended')
    list.push({
      action: 'reinstate',
      label: 'Request reinstatement',
      perm: 'franchise.lifecycle.reinstate',
    });
  if (status !== 'terminated')
    list.push({
      action: 'terminate',
      label: 'Request termination',
      perm: 'franchise.lifecycle.terminate',
    });
  return list.filter((a) => perms.includes(a.perm));
}

function usePendingChange(tenantId: string) {
  const viewer = useViewer();
  const [pending, setPending] = useState<StoredChange | null>(() => readStored(tenantId));
  useEffect(() => {
    const saved = readStored(tenantId);
    if (!saved || saved.action !== 'activate') return;
    void api
      .readLifecycleChange(viewer, tenantId, saved.id)
      .then((fresh) => {
        if (fresh.state === 'pending') setPending(toStored('activate', fresh));
        else {
          saveStored(tenantId, null);
          setPending(null);
        }
      })
      .catch(() => undefined);
  }, [tenantId, viewer]);
  const update = (next: StoredChange | null) => {
    saveStored(tenantId, next);
    setPending(next);
  };
  return [pending, update] as const;
}

/** Onboarding, teach-out plan and two-person lifecycle changes (task 21). */
export function FranchiseLifecycleSection({ tenantId }: { tenantId: string }) {
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const q = useHqQuery(`onboarding-${tenantId}`, (v) => api.franchiseOnboarding(v, tenantId));
  const [pending, updatePending] = usePendingChange(tenantId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const run: RunFn = async (work, message) => {
    setBusy(true);
    setError('');
    try {
      await work();
      await client.invalidateQueries({ queryKey: ['hq', `onboarding-${tenantId}`] });
      setDone(message);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not save this. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <HqQueryState q={q}>
      {(ob) => (
        <LifecycleBody
          ob={ob}
          tenantId={tenantId}
          pending={pending}
          setPending={updatePending}
          busy={busy}
          done={done}
          error={error}
          run={run}
          keyFor={keyFor}
        />
      )}
    </HqQueryState>
  );
}

interface BodyProps {
  ob: Onboarding;
  tenantId: string;
  pending: StoredChange | null;
  setPending: (p: StoredChange | null) => void;
  busy: boolean;
  done: string;
  error: string;
  run: RunFn;
  keyFor: KeyFor;
}

function LifecycleBody(p: BodyProps) {
  const tone =
    p.ob.tenantStatus === 'active'
      ? 'success'
      : p.ob.tenantStatus === 'suspended'
        ? 'danger'
        : 'warning';
  return (
    <section className="app-group" aria-label="Onboarding, teach-out and lifecycle">
      <div className="row">
        <h2>Onboarding and lifecycle</h2>
        <StatusChip tone={tone}>{STATUS_WORD[p.ob.tenantStatus] ?? p.ob.tenantStatus}</StatusChip>
      </div>
      {p.done ? (
        <div role="status">
          <Banner tone="success" title={p.done}>
            Saved.
          </Banner>
        </div>
      ) : null}
      {p.error ? (
        <div role="alert">
          <Banner tone="danger" title="This was not saved.">
            {p.error}
          </Banner>
        </div>
      ) : null}
      <ul className="screen-checks">
        {p.ob.tasks.map((t) => (
          <CheckRow
            key={t.code}
            state={t.status === 'done' ? 'done' : 'todo'}
            title={TASK_WORD[t.code] ?? t.code.replaceAll('_', ' ')}
            sub={t.status === 'done' ? 'Done' : 'Waiting'}
            status={null}
          />
        ))}
      </ul>
      <TeachOutBlock ob={p.ob} tenantId={p.tenantId} busy={p.busy} run={p.run} keyFor={p.keyFor} />
      <LifecycleActionsBlock
        ob={p.ob}
        tenantId={p.tenantId}
        pending={p.pending}
        setPending={p.setPending}
        busy={p.busy}
        run={p.run}
        keyFor={p.keyFor}
      />
    </section>
  );
}

function useTeachOutActions(ob: Onboarding, tenantId: string, run: RunFn, keyFor: KeyFor) {
  const viewer = useViewer();
  const [planFileId, setPlanFileId] = useState('');
  const canActivate = viewer.permissions.includes('franchise.lifecycle.activate');
  const plan = ob.teachOutPlans[0] ?? null;
  const submit = () =>
    void run(
      () =>
        api.createTeachOutPlan(
          viewer,
          tenantId,
          { planFileId: planFileId.trim() },
          keyFor(['to', tenantId, planFileId]),
        ),
      'Teach-out plan submitted.',
    );
  const approve = () =>
    plan &&
    void run(
      () =>
        api.approveTeachOutPlan(
          viewer,
          tenantId,
          plan.id,
          { rowVersion: plan.rowVersion },
          keyFor(['to-app', plan.id]),
        ),
      'Teach-out plan approved.',
    );
  const summary = plan
    ? `Version ${plan.versionNo} · ${plan.status === 'approved' ? `Approved ${formatDateTime(plan.approvedAt ?? '')}` : 'Waiting for approval'}`
    : 'No teach-out plan on file yet.';
  const canApprove = Boolean(
    plan && plan.status !== 'approved' && canActivate && plan.preparedBy !== viewer.personId,
  );
  return { planFileId, setPlanFileId, canActivate, canApprove, submit, approve, summary };
}

function TeachOutBlock(p: {
  ob: Onboarding;
  tenantId: string;
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}) {
  const t = useTeachOutActions(p.ob, p.tenantId, p.run, p.keyFor);
  return (
    <div className="app-group">
      <h3>Teach-out plan</h3>
      <p className="muted">{t.summary}</p>
      {t.canActivate ? (
        <div className="row">
          <TextField
            label="Uploaded plan file ID"
            value={t.planFileId}
            onChange={(e) => t.setPlanFileId(e.target.value)}
          />
          <Button disabled={p.busy || !t.planFileId.trim()} onClick={t.submit}>
            Submit plan
          </Button>
        </div>
      ) : null}
      {t.canApprove ? (
        <div>
          <Button disabled={p.busy} onClick={t.approve}>
            Approve teach-out plan
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function PendingLifecycleBanner({ pending }: { pending: StoredChange }) {
  const isRev = pending.action === 'suspend' && pending.reviewState === 'pending';
  return (
    <Banner tone="info" title={isRev ? 'Suspension recorded' : `Pending ${pending.action} request`}>
      {isRev
        ? 'A second HQ person reviews this suspension.'
        : 'A second HQ person approves this change.'}
    </Banner>
  );
}

function LifecycleActionsBlock(p: {
  ob: Onboarding;
  tenantId: string;
  pending: StoredChange | null;
  setPending: (c: StoredChange | null) => void;
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}) {
  const viewer = useViewer();
  const [reasonCode, setReasonCode] = useState('onboarding_complete');
  const actions = allowedLifecycle(p.ob.tenantStatus, viewer.permissions);
  if (actions.length === 0 && !p.pending) return null;
  const send = (a: { action: LifecycleAction; label: string }) =>
    void p.run(
      async () => {
        const res = await api.requestLifecycleChange(
          viewer,
          p.tenantId,
          a.action,
          reasonCode,
          p.keyFor(['lc-req', p.tenantId, a.action, reasonCode]),
        );
        p.setPending(
          res.state === 'pending' || res.reviewState === 'pending' ? toStored(a.action, res) : null,
        );
      },
      a.action === 'suspend'
        ? 'Franchise suspended and sent for second review.'
        : `${a.label} sent for second-person approval.`,
    );
  return (
    <div className="app-group">
      <h3>Lifecycle changes (two-person approval)</h3>
      {p.pending ? <PendingLifecycleBanner pending={p.pending} /> : null}
      {!p.pending && actions.length > 0 ? (
        <>
          <Select
            label="Reason"
            value={reasonCode}
            onChange={setReasonCode}
            options={LIFECYCLE_REASONS}
          />
          <div className="row">
            {actions.map((a) => (
              <Button key={a.action} disabled={p.busy} onClick={() => send(a)}>
                {a.label}
              </Button>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}
