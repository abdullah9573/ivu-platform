'use client';

import type { AgreementVersion, TerritoryRight } from '@ivu/contracts';
import { useState } from 'react';
import { Banner, Button, DataTable, EmptyState, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';
import { formatCalendarDay } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { GrantRightDialog, VersionApprovalSection } from './AgreementApprovalControls';
import { HqQueryState, useHqQuery } from './shared';

/** Badge tone per agreement version status. */
export const VERSION_TONE = { draft: 'warning', signed: 'success', withdrawn: 'neutral' } as const;
const STATUS_WORD = { draft: 'Draft', signed: 'Signed', withdrawn: 'Withdrawn' } as const;
type RunVersion = (work: () => Promise<AgreementVersion>, message: string) => Promise<void>;

/** Detail panel for one agreement version (task 20). */
export function AgreementVersionDetail({
  tenantId,
  versionId,
  onChanged,
}: {
  tenantId: string;
  versionId: string;
  onChanged: () => Promise<void>;
}) {
  const viewer = useViewer();
  const q = useHqQuery(`agreement-version-${tenantId}-${versionId}`, (v) =>
    api.agreementVersion(v, tenantId, versionId),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [addingRight, setAddingRight] = useState(false);
  const canEdit = viewer.permissions.includes('franchise.agreement.approve');
  const run: RunVersion = async (work, message) => {
    setBusy(true);
    setError('');
    try {
      await work();
      await onChanged();
      setDone(message);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not save this. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <HqQueryState q={q}>
      {(v) => (
        <VersionBody
          v={v}
          tenantId={tenantId}
          canEdit={canEdit}
          busy={busy}
          done={done}
          error={error}
          addingRight={addingRight}
          setAddingRight={setAddingRight}
          run={run}
        />
      )}
    </HqQueryState>
  );
}

interface BodyProps {
  v: AgreementVersion;
  tenantId: string;
  canEdit: boolean;
  busy: boolean;
  done: string;
  error: string;
  addingRight: boolean;
  setAddingRight: (b: boolean) => void;
  run: RunVersion;
}

function VersionBody(p: BodyProps) {
  return (
    <section className="app-group" aria-label={`Agreement version ${p.v.versionNo}`}>
      <div className="row">
        <h2>Version {p.v.versionNo}</h2>
        <StatusChip tone={VERSION_TONE[p.v.status]}>{STATUS_WORD[p.v.status]}</StatusChip>
      </div>
      <VersionFacts v={p.v} />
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
      <TerritoryRightsSection
        v={p.v}
        tenantId={p.tenantId}
        canEdit={p.canEdit}
        busy={p.busy}
        run={p.run}
        onAdd={() => p.setAddingRight(true)}
      />
      {p.v.status === 'draft' && p.canEdit ? (
        <VersionApprovalSection v={p.v} tenantId={p.tenantId} busy={p.busy} run={p.run} />
      ) : null}
      <GrantRightDialog
        open={p.addingRight}
        v={p.v}
        tenantId={p.tenantId}
        busy={p.busy}
        onClose={() => p.setAddingRight(false)}
        run={p.run}
      />
    </section>
  );
}

function VersionFacts({ v }: { v: AgreementVersion }) {
  return (
    <dl className="facts">
      <div>
        <dt>Franchise model</dt>
        <dd>{v.franchiseType.replaceAll('_', ' ')}</dd>
      </div>
      <div>
        <dt>Term</dt>
        <dd>
          {formatCalendarDay(v.effectiveFrom)} to {formatCalendarDay(v.expiresOn)}
        </dd>
      </div>
      <div>
        <dt>Renewal notice</dt>
        <dd>
          {formatCalendarDay(v.renewalNoticeOn)} ({v.renewalNoticeDays} days)
        </dd>
      </div>
      <div>
        <dt>Sub-franchising</dt>
        <dd>{v.subFranchisingAllowed ? 'Allowed' : 'Off'}</dd>
      </div>
      <div>
        <dt>Permitted services</dt>
        <dd>{v.services.map((s) => s.replaceAll('_', ' ')).join(', ') || 'None'}</dd>
      </div>
      <div>
        <dt>Approvals</dt>
        <dd>{v.approvals.length} of 2 HQ approvers</dd>
      </div>
    </dl>
  );
}

function RightsTable({
  v,
  tenantId,
  isDraft,
  busy,
  run,
}: {
  v: AgreementVersion;
  tenantId: string;
  isDraft: boolean;
  busy: boolean;
  run: RunVersion;
}) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const remove = (r: TerritoryRight) =>
    void run(
      () => api.revokeTerritoryRight(viewer, tenantId, v.id, r.id, keyFor(['rr', v.id, r.id])),
      'Territory right removed.',
    );
  const extra = isDraft
    ? [
        {
          key: 'id',
          label: 'Action',
          render: (r: TerritoryRight) => (
            <Button disabled={busy} onClick={() => remove(r)}>
              Remove
            </Button>
          ),
        },
      ]
    : [];
  return (
    <DataTable
      caption="Territory rights"
      rows={v.territoryRights.map((r) => ({ ...r }))}
      columns={[
        { key: 'areaCode', label: 'Area' },
        { key: 'countryCode', label: 'Country' },
        {
          key: 'exclusivity',
          label: 'Exclusivity',
          render: (r) => (r.exclusivity === 'exclusive' ? 'Exclusive' : 'Non-exclusive'),
        },
        {
          key: 'onlineRecruitmentRule',
          label: 'Online recruitment',
          render: (r) => (r.onlineRecruitmentRule === 'allowed' ? 'Allowed' : 'Not allowed'),
        },
        ...extra,
      ]}
    />
  );
}

function TerritoryRightsSection({
  v,
  tenantId,
  canEdit,
  busy,
  run,
  onAdd,
}: {
  v: AgreementVersion;
  tenantId: string;
  canEdit: boolean;
  busy: boolean;
  run: RunVersion;
  onAdd: () => void;
}) {
  const isDraft = v.status === 'draft' && canEdit;
  return (
    <>
      <div className="row">
        <h3>Territory rights</h3>
        {isDraft ? (
          <Button onClick={onAdd} disabled={busy}>
            Grant territory right
          </Button>
        ) : null}
      </div>
      {v.territoryRights.length === 0 ? (
        <EmptyState title="No territory rights" text="Grant a territory right to this draft." />
      ) : (
        <RightsTable v={v} tenantId={tenantId} isDraft={isDraft} busy={busy} run={run} />
      )}
    </>
  );
}
