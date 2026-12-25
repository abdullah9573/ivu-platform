'use client';

import type { ExitCase } from '@ivu/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Banner, Button, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { CheckRow, PageHead } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { OffboardingSection } from './OffboardingSection';
import { RenewalSection } from './RenewalSection';
import { HqQueryState, useHqQuery } from './shared';

type RunFn = (w: () => Promise<unknown>, m: string) => Promise<void>;
type KeyFor = ReturnType<typeof useIdempotencyKey>;

function useTenantParam(prop?: string) {
  const [val, setVal] = useState(prop ?? '');
  useEffect(() => {
    if (prop) return;
    const fromQuery = new URLSearchParams(window.location.search).get('tenantId');
    if (fromQuery) setVal(fromQuery);
  }, [prop]);
  return [val, setVal] as const;
}

function StatusBanners({ done, error }: { done: string; error: string }) {
  return (
    <>
      {done ? (
        <div role="status">
          <Banner tone="success" title={done}>
            Saved to the franchise record.
          </Banner>
        </div>
      ) : null}
      {error ? (
        <div role="alert">
          <Banner tone="danger" title="This was not saved.">
            {error}
          </Banner>
        </div>
      ) : null}
    </>
  );
}

/** Franchise renewals, exit closing panel and offboarding (tasks 50–52; design 07-15). */
export function RenewalExitPage({ tenantId: tenantIdProp }: { tenantId?: string }) {
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const [selectedTenant, setSelectedTenant] = useTenantParam(tenantIdProp);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const run: RunFn = async (work, message) => {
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
      <PageHead
        title="Renewals and exit"
        meta="Agreement renewals, student transfers and closing checklists."
      />
      <Banner tone="info" title="Students stay protected.">
        Suspending a franchise stops new recruitment only. Current students keep full access to
        classes, grades and records.
      </Banner>
      {tenantIdProp ? null : (
        <div className="row">
          <TextField
            label="Franchise tenant ID"
            value={selectedTenant}
            onChange={(e) => setSelectedTenant(e.target.value)}
          />
        </div>
      )}
      <StatusBanners done={done} error={error} />
      <RenewalExitSections
        tenantId={selectedTenant.trim()}
        perms={viewer.permissions}
        busy={busy}
        run={run}
        keyFor={keyFor}
      />
    </>
  );
}

function RenewalExitSections({
  tenantId,
  perms,
  busy,
  run,
  keyFor,
}: {
  tenantId: string;
  perms: string[];
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}) {
  if (!tenantId) {
    return (
      <Banner tone="info" title="Choose a franchise">
        Open this page from a franchise contract or enter its tenant ID above.
      </Banner>
    );
  }
  const canRenew = perms.includes('franchise.renewal.manage');
  const canExit = perms.includes('franchise.exit.approve');
  const canOffboard = perms.includes('core.tenant.offboard');
  const canReview = perms.includes('core.offboarding.review');
  return (
    <>
      {canRenew ? (
        <RenewalSection tenantId={tenantId} busy={busy} run={run} keyFor={keyFor} />
      ) : null}
      {canExit ? <ExitSection tenantId={tenantId} busy={busy} run={run} keyFor={keyFor} /> : null}
      {canOffboard || canReview ? (
        <OffboardingSection
          tenantId={tenantId}
          canOffboard={canOffboard}
          canReview={canReview}
          busy={busy}
          run={run}
          keyFor={keyFor}
        />
      ) : null}
    </>
  );
}

function ExitSection({
  tenantId,
  busy,
  run,
  keyFor,
}: {
  tenantId: string;
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}) {
  const q = useHqQuery(`franchise-exit-${tenantId}`, (v) => api.franchiseExitCase(v, tenantId));
  return (
    <section className="app-group" aria-label="Closing">
      <h2>Closing</h2>
      <HqQueryState q={q}>
        {(ex) => <ExitBody ex={ex} tenantId={tenantId} busy={busy} run={run} keyFor={keyFor} />}
      </HqQueryState>
    </section>
  );
}

function ExitChecks({ ex }: { ex: ExitCase }) {
  const refundsDone = ex.refunds.refundsInFlight === 0 && ex.refunds.payments.length === 0;
  return (
    <ul className="screen-checks">
      <CheckRow
        state={ex.studentsMovedAt ? 'done' : 'todo'}
        title="Students moved to a continuing centre"
        sub={ex.studentsMovedAt ? 'Moved' : 'Waiting'}
        status={null}
      />
      <CheckRow
        state={refundsDone ? 'done' : 'todo'}
        title="Refunds owed"
        sub={`${ex.refunds.payments.length} payments remaining`}
        status={null}
      />
      <CheckRow
        state={ex.accessRemovedAt ? 'done' : 'todo'}
        title="Local access removed"
        sub={ex.accessRemovedAt ? 'Removed' : 'Waiting'}
        status={null}
      />
    </ul>
  );
}

function ExitBody(p: {
  ex: ExitCase;
  tenantId: string;
  busy: boolean;
  run: RunFn;
  keyFor: KeyFor;
}) {
  const viewer = useViewer();
  const move = () =>
    void p.run(
      () => api.runExitStep(viewer, p.tenantId, 'move-students', p.keyFor(['ex-m', p.ex.id])),
      'Students moved.',
    );
  const remove = () =>
    void p.run(
      () => api.runExitStep(viewer, p.tenantId, 'remove-access', p.keyFor(['ex-a', p.ex.id])),
      'Local access removed.',
    );
  return (
    <>
      <ExitChecks ex={p.ex} />
      <div className="row">
        {p.ex.studentsMovedAt ? null : (
          <Button disabled={p.busy} onClick={move}>
            Move students
          </Button>
        )}
        {p.ex.accessRemovedAt ? null : (
          <Button variant="danger" disabled={p.busy} onClick={remove}>
            Remove local access
          </Button>
        )}
      </div>
    </>
  );
}
