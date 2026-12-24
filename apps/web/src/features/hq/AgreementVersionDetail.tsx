'use client';

import type { AgreementVersion, GrantTerritoryRightRequest, TerritoryRight } from '@ivu/contracts';
import { useState } from 'react';
import { Banner, Button, DataTable, Dialog, EmptyState, Select, StatusChip, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';
import { formatCalendarDay, formatDateTime } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState, useHqQuery } from './shared';

/** Badge tone per agreement version status. */
export const VERSION_TONE = { draft: 'warning', signed: 'success', withdrawn: 'neutral' } as const;
const STATUS_WORD = { draft: 'Draft', signed: 'Signed', withdrawn: 'Withdrawn' } as const;

type RunVersion = (work: () => Promise<AgreementVersion>, message: string) => Promise<void>;

/** Detail panel for one agreement version (task 20). */
export function AgreementVersionDetail({ tenantId, versionId, onChanged }: { tenantId: string; versionId: string; onChanged: () => Promise<void> }) {
  const viewer = useViewer();
  const q = useHqQuery(`agreement-version-${tenantId}-${versionId}`, (v) => api.agreementVersion(v, tenantId, versionId));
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
        <section className="app-group" aria-label={`Agreement version ${v.versionNo}`}>
          <div className="row">
            <h2>Version {v.versionNo}</h2>
            <StatusChip tone={VERSION_TONE[v.status]}>{STATUS_WORD[v.status]}</StatusChip>
          </div>
          <VersionFacts v={v} />
          {done ? <div role="status"><Banner tone="success" title={done}>Saved.</Banner></div> : null}
          {error ? <div role="alert"><Banner tone="danger" title="This was not saved.">{error}</Banner></div> : null}
          <TerritoryRightsSection v={v} tenantId={tenantId} canEdit={canEdit} busy={busy} run={run} onAdd={() => setAddingRight(true)} />
          {v.status === 'draft' && canEdit ? <VersionApprovalSection v={v} tenantId={tenantId} busy={busy} run={run} /> : null}
          <GrantRightDialog open={addingRight} v={v} tenantId={tenantId} busy={busy} onClose={() => setAddingRight(false)} run={run} />
        </section>
      )}
    </HqQueryState>
  );
}

function VersionFacts({ v }: { v: AgreementVersion }) {
  return (
    <dl className="facts">
      <div><dt>Franchise model</dt><dd>{v.franchiseType.replaceAll('_', ' ')}</dd></div>
      <div><dt>Term</dt><dd>{formatCalendarDay(v.effectiveFrom)} to {formatCalendarDay(v.expiresOn)}</dd></div>
      <div><dt>Renewal notice</dt><dd>{formatCalendarDay(v.renewalNoticeOn)} ({v.renewalNoticeDays} days)</dd></div>
      <div><dt>Sub-franchising</dt><dd>{v.subFranchisingAllowed ? 'Allowed' : 'Off'}</dd></div>
      <div><dt>Permitted services</dt><dd>{v.services.map((s) => s.replaceAll('_', ' ')).join(', ') || 'None'}</dd></div>
      <div><dt>Approvals</dt><dd>{v.approvals.length} of 2 HQ approvers</dd></div>
    </dl>
  );
}

function TerritoryRightsSection({ v, tenantId, canEdit, busy, run, onAdd }: { v: AgreementVersion; tenantId: string; canEdit: boolean; busy: boolean; run: RunVersion; onAdd: () => void }) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const isDraft = v.status === 'draft' && canEdit;
  return (
    <>
      <div className="row">
        <h3>Territory rights</h3>
        {isDraft ? <Button onClick={onAdd} disabled={busy}>Grant territory right</Button> : null}
      </div>
      {v.territoryRights.length === 0 ? (
        <EmptyState title="No territory rights" text="Grant a territory right to this draft." />
      ) : (
        <DataTable
          caption="Territory rights"
          rows={v.territoryRights.map((r) => ({ ...r }))}
          columns={[
            { key: 'areaCode', label: 'Area' },
            { key: 'countryCode', label: 'Country' },
            { key: 'exclusivity', label: 'Exclusivity', render: (r) => (r.exclusivity === 'exclusive' ? 'Exclusive' : 'Non-exclusive') },
            { key: 'onlineRecruitmentRule', label: 'Online recruitment', render: (r) => (r.onlineRecruitmentRule === 'allowed' ? 'Allowed' : 'Not allowed') },
            ...(isDraft ? [{ key: 'id', label: 'Action', render: (r: TerritoryRight) => <Button disabled={busy} onClick={() => void run(() => api.revokeTerritoryRight(viewer, tenantId, v.id, r.id, keyFor(['rr', v.id, r.id])), 'Territory right removed.')}>Remove</Button> }] : []),
          ]}
        />
      )}
    </>
  );
}

function VersionApprovalSection({ v, tenantId, busy, run }: { v: AgreementVersion; tenantId: string; busy: boolean; run: RunVersion }) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [signedFileId, setSignedFileId] = useState('');
  const approvedByMe = v.approvals.some((a) => a.approverPersonId === viewer.personId);
  return (
    <div className="app-group">
      <h3>Signed agreement evidence and approval</h3>
      {v.signedEvidence ? (
        <p className="muted">Signed file recorded at {formatDateTime(v.signedEvidence.recordedAt)}.</p>
      ) : (
        <div className="row">
          <TextField label="Uploaded signed PDF file ID" value={signedFileId} onChange={(e) => setSignedFileId(e.target.value)} />
          <Button disabled={busy || !signedFileId.trim()} onClick={() => void run(() => api.recordAgreementSignedEvidence(viewer, tenantId, v.id, { fileId: signedFileId.trim() }, keyFor(['ev', v.id, signedFileId])), 'Signed file recorded.')}>Record signed file</Button>
        </div>
      )}
      <Banner tone="info" title="Two-person approval">Two different HQ approvers must approve with a fresh sign-in before this version becomes signed.</Banner>
      <div className="row">
        <Button variant="primary" disabled={busy || !v.signedEvidence || approvedByMe} onClick={() => void run(() => api.approveAgreementVersion(viewer, tenantId, v.id, { rowVersion: v.rowVersion, signedFileId: v.signedEvidence!.fileId, reasonCode: 'approved' }, keyFor(['ap', v.id, v.rowVersion])), 'Agreement approval recorded.')}>
          {approvedByMe ? 'You already approved' : 'Approve agreement version'}
        </Button>
        <Button variant="danger" disabled={busy} onClick={() => void run(() => api.withdrawAgreementVersion(viewer, tenantId, v.id, { reasonCode: 'withdrawn' }, keyFor(['wd', v.id])), 'Draft withdrawn.')}>Withdraw draft</Button>
      </div>
    </div>
  );
}

function GrantRightDialog({ open, v, tenantId, busy, onClose, run }: { open: boolean; v: AgreementVersion; tenantId: string; busy: boolean; onClose: () => void; run: RunVersion }) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [territoryId, setTerritoryId] = useState('');
  const [exclusivity, setExclusivity] = useState<TerritoryRight['exclusivity']>('exclusive');
  const [onlineRule, setOnlineRule] = useState<NonNullable<GrantTerritoryRightRequest['onlineRecruitmentRule']>>('allowed');
  const submit = () =>
    void run(async () => {
      const res = await api.grantTerritoryRight(viewer, tenantId, v.id, { territoryId: territoryId.trim(), exclusivity, onlineRecruitmentRule: onlineRule }, keyFor(['gr', v.id, territoryId, exclusivity, onlineRule]));
      onClose();
      setTerritoryId('');
      return res;
    }, 'Territory right granted.');
  return (
    <Dialog open={open} title="Grant territory right" onClose={onClose}>
      <TextField label="Territory ID" value={territoryId} onChange={(e) => setTerritoryId(e.target.value)} />
      <Select label="Exclusivity" value={exclusivity} onChange={(val) => setExclusivity(val as TerritoryRight['exclusivity'])} options={[{ value: 'exclusive', label: 'Exclusive' }, { value: 'non_exclusive', label: 'Non-exclusive' }]} />
      <Select label="Online recruitment" value={onlineRule} onChange={(val) => setOnlineRule(val as NonNullable<GrantTerritoryRightRequest['onlineRecruitmentRule']>)} options={[{ value: 'allowed', label: 'Allowed' }, { value: 'not_allowed', label: 'Not allowed' }]} />
      <div className="row">
        <Button variant="primary" disabled={busy || !territoryId.trim()} onClick={submit}>Grant right</Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}
