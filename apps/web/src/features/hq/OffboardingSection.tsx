'use client';

import type { Offboarding } from '@ivu/contracts';
import { useState } from 'react';
import { Button, StatusChip, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { CheckRow } from '@/layouts/Screen';
import { api } from '@/lib/api';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState, useHqQuery } from './shared';

type RunFn = (w: () => Promise<unknown>, m: string) => Promise<void>;
type KeyFor = ReturnType<typeof useIdempotencyKey>;

const STEP_WORD: Record<string, string> = {
  identities: 'Staff sign-in access removed',
  domains: 'Domains released',
  integrations: 'External integrations disconnected',
  local_copies: 'Local copies destroyed',
  export: 'Final archive exported',
};
const OFFBOARDING_STEPS = ['identities', 'domains', 'integrations', 'local-copies'] as const;

interface ActionProps {
  ob: Offboarding;
  stepsDone: boolean[];
  tenantId: string;
  canOffboard: boolean;
  canReview: boolean;
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}

function OffboardingStepButtons(p: ActionProps) {
  const viewer = useViewer();
  const [recipientId, setRecipientId] = useState('');
  if (!p.canOffboard || p.ob.status !== 'open') return null;
  const step = (st: (typeof OFFBOARDING_STEPS)[number]) => {
    const work = () =>
      api.runOffboardingStep(viewer, p.tenantId, st, p.keyFor(['ob', st, p.tenantId]));
    void p.run(work, `Recorded ${st.replaceAll('-', ' ')}.`);
  };
  const reqExport = () => {
    const body = {
      purposeCode: 'franchise_exit',
      recipientPersonId: recipientId.trim(),
      includePersonalData: false,
    };
    const work = () =>
      api.requestOffboardingExport(
        viewer,
        p.tenantId,
        body,
        p.keyFor(['ob-exp', p.tenantId, recipientId]),
      );
    void p.run(work, 'Archive export requested.');
  };
  return (
    <div className="row">
      {OFFBOARDING_STEPS.map((st, idx) =>
        p.stepsDone[idx] ? null : (
          <Button key={st} disabled={p.busy} onClick={() => step(st)}>
            Complete {st.replaceAll('-', ' ')}
          </Button>
        ),
      )}
      {p.ob.exportId ? null : (
        <>
          <TextField
            label="Export recipient ID"
            value={recipientId}
            onChange={(e) => setRecipientId(e.target.value)}
          />
          <Button disabled={p.busy || !recipientId.trim()} onClick={reqExport}>
            Request export
          </Button>
        </>
      )}
    </div>
  );
}

function OffboardingSubmitRow(p: ActionProps) {
  const viewer = useViewer();
  const allDone = p.stepsDone.every(Boolean);
  const submit = () =>
    void p.run(
      () => api.runOffboardingStep(viewer, p.tenantId, 'submit', p.keyFor(['ob-s', p.tenantId])),
      'Submitted for independent review.',
    );
  const review = () =>
    void p.run(
      () => api.runOffboardingStep(viewer, p.tenantId, 'review', p.keyFor(['ob-r', p.tenantId])),
      'Independent review complete.',
    );
  return (
    <div className="row">
      {p.canOffboard && p.ob.status === 'open' && allDone ? (
        <Button disabled={p.busy} onClick={submit}>
          Submit for review
        </Button>
      ) : null}
      {p.canReview && p.ob.status === 'submitted' && p.ob.submittedBy !== viewer.personId ? (
        <Button variant="primary" disabled={p.busy} onClick={review}>
          Complete independent review
        </Button>
      ) : null}
    </div>
  );
}

function OffboardingBody(props: Omit<ActionProps, 'stepsDone'>) {
  const { ob } = props;
  const steps = [
    { key: 'identities', done: Boolean(ob.identitiesCheckedAt) },
    { key: 'domains', done: Boolean(ob.domainsRevokedAt) },
    { key: 'integrations', done: Boolean(ob.integrationsDisabledAt) },
    { key: 'local_copies', done: Boolean(ob.localCopiesDeletedAt) },
    { key: 'export', done: Boolean(ob.exportId) },
  ];
  const label =
    ob.status === 'closed' ? 'Closed' : ob.status === 'submitted' ? 'Waiting for review' : 'Open';
  const done = steps.map((s) => s.done);
  return (
    <>
      <div className="row">
        <StatusChip tone={ob.status === 'closed' ? 'success' : 'warning'}>{label}</StatusChip>
      </div>
      <ul className="screen-checks">
        {steps.map((s) => (
          <CheckRow
            key={s.key}
            state={s.done ? 'done' : 'todo'}
            title={STEP_WORD[s.key] ?? s.key}
            sub={s.done ? 'Done' : 'Waiting'}
            status={null}
          />
        ))}
      </ul>
      <OffboardingStepButtons {...props} stepsDone={done} />
      <OffboardingSubmitRow {...props} stepsDone={done} />
    </>
  );
}

/** Tenant offboarding checklist and independent review (task 52). */
export function OffboardingSection(props: Omit<ActionProps, 'ob' | 'stepsDone'>) {
  const q = useHqQuery(`tenant-offboarding-${props.tenantId}`, (v) =>
    props.canOffboard
      ? api.tenantOffboarding(v, props.tenantId)
      : api.tenantOffboardingForReview(v, props.tenantId),
  );
  return (
    <section className="app-group" aria-label="Offboarding">
      <h2>Offboarding checklist</h2>
      <HqQueryState q={q}>{(ob) => <OffboardingBody {...props} ob={ob} />}</HqQueryState>
    </section>
  );
}
