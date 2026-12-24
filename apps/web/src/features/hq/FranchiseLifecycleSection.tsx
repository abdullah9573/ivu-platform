'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, Checkbox, Select, StatusChip, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { CheckRow } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState, useHqQuery } from './shared';

/** Onboarding checklist, teach-out plan (go-live gate (a)) and lifecycle actions (task 21 / 42). */
export function FranchiseLifecycleSection({ tenantId }: { tenantId: string }) {
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const q = useHqQuery(`franchise-lifecycle-${tenantId}`, (v) =>
    api.franchiseLifecycle(v, tenantId),
  );
  const [fileId, setFileId] = useState('');
  const [funded, setFunded] = useState(true);
  const [reasonCode, setReasonCode] = useState('onboarding_complete');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const refresh = () =>
    client.invalidateQueries({ queryKey: ['hq', `franchise-lifecycle-${tenantId}`] });

  const run = async (work: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setError('');
    try {
      await work();
      await refresh();
      setDone(message);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not save this. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <HqQueryState q={q}>
      {(lc) => (
        <section className="app-group" aria-label="Onboarding, teach-out and lifecycle">
          <div className="row">
            <h2>Onboarding and lifecycle</h2>
            <StatusChip
              tone={
                lc.status === 'active'
                  ? 'success'
                  : lc.status === 'suspended'
                    ? 'danger'
                    : 'warning'
              }
            >
              {lc.status}
            </StatusChip>
          </div>
          {done ? (
            <div role="status">
              <Banner tone="success" title={done}>
                Saved to the franchise lifecycle record.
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
          <ul className="screen-checks">
            {lc.onboardingChecks.map((c) => (
              <CheckRow
                key={c.id}
                state={c.done ? 'done' : 'todo'}
                title={c.title}
                sub={c.done ? 'Complete' : 'Waiting'}
                status={null}
              />
            ))}
          </ul>

          <div className="app-group">
            <h3>Teach-out plan (go-live gate)</h3>
            {lc.teachOutPlan ? (
              <p className="muted">
                File {lc.teachOutPlan.fileId} · {lc.teachOutPlan.funded ? 'Funded' : 'Not funded'} ·{' '}
                {lc.teachOutPlan.approvedBy
                  ? `Approved (${formatDateTime(lc.teachOutPlan.approvedAt ?? '')})`
                  : 'Waiting for second-person approval'}
              </p>
            ) : (
              <p className="muted">No teach-out plan recorded yet.</p>
            )}
            <div className="row">
              <TextField
                label="Teach-out plan file ID"
                value={fileId}
                onChange={(e) => setFileId(e.target.value)}
              />
              <Checkbox
                label="Deposit or bank guarantee funded"
                checked={funded}
                onChange={setFunded}
              />
            </div>
            <div className="row">
              <Button
                disabled={busy || !fileId.trim()}
                onClick={() =>
                  void run(
                    () =>
                      api.updateTeachOutPlan(
                        viewer,
                        tenantId,
                        { fileId, funded },
                        keyFor(['teach-out', tenantId, fileId, funded]),
                      ),
                    'Teach-out plan updated.',
                  )
                }
              >
                Save teach-out plan
              </Button>
              {lc.teachOutPlan && !lc.teachOutPlan.approvedBy ? (
                <Button
                  disabled={busy || lc.teachOutPlan.submittedBy === viewer.personId}
                  onClick={() =>
                    void run(
                      () =>
                        api.approveTeachOutPlan(viewer, tenantId, keyFor(['approve-to', tenantId])),
                      'Teach-out plan approved.',
                    )
                  }
                >
                  Approve teach-out plan
                </Button>
              ) : null}
            </div>
          </div>

          {lc.allowedActions.length > 0 ? (
            <div className="app-group">
              <h3>Lifecycle actions</h3>
              <Select
                label="Reason code"
                value={reasonCode}
                onChange={setReasonCode}
                options={[
                  { value: 'onboarding_complete', label: 'Onboarding and teach-out complete' },
                  { value: 'compliance_hold', label: 'Compliance or quality hold' },
                  { value: 'remediation_verified', label: 'Remediation verified' },
                  { value: 'contract_ended', label: 'Contract ended or terminated' },
                ]}
              />
              <div className="row">
                {lc.allowedActions.map((act) => (
                  <Button
                    key={act}
                    variant={act === 'terminate' || act === 'suspend' ? 'danger' : 'primary'}
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () =>
                          api.franchiseLifecycleAction(
                            viewer,
                            tenantId,
                            act,
                            reasonCode,
                            keyFor(['lc', tenantId, act, reasonCode]),
                          ),
                        `Franchise ${act} completed.`,
                      )
                    }
                  >
                    {act[0]?.toUpperCase() + act.slice(1)} franchise
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
        </section>
      )}
    </HqQueryState>
  );
}
