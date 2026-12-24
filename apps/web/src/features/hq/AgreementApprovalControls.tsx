'use client';

import type { AgreementVersion, GrantTerritoryRightRequest, TerritoryRight } from '@ivu/contracts';
import { useState } from 'react';
import { Banner, Button, Dialog, Select, TextField } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';

const EXCLUSIVITY_OPTS = [
  { value: 'exclusive', label: 'Exclusive' },
  { value: 'non_exclusive', label: 'Non-exclusive' },
];
const ONLINE_OPTS = [
  { value: 'allowed', label: 'Allowed' },
  { value: 'not_allowed', label: 'Not allowed' },
];
type RunVersion = (work: () => Promise<AgreementVersion>, message: string) => Promise<void>;

function SignedFileInput({
  v,
  tenantId,
  busy,
  run,
}: {
  v: AgreementVersion;
  tenantId: string;
  busy: boolean;
  run: RunVersion;
}) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [signedFileId, setSignedFileId] = useState('');
  const record = () =>
    void run(
      () =>
        api.recordAgreementSignedEvidence(
          viewer,
          tenantId,
          v.id,
          { fileId: signedFileId.trim() },
          keyFor(['ev', v.id, signedFileId]),
        ),
      'Signed file recorded.',
    );
  if (v.signedEvidence) {
    return (
      <p className="muted">
        Signed file recorded at {formatDateTime(v.signedEvidence.recordedAt)}.
      </p>
    );
  }
  return (
    <div className="row">
      <TextField
        label="Uploaded signed PDF file ID"
        value={signedFileId}
        onChange={(e) => setSignedFileId(e.target.value)}
      />
      <Button disabled={busy || !signedFileId.trim()} onClick={record}>
        Record signed file
      </Button>
    </div>
  );
}

function useApprovalActions(v: AgreementVersion, tenantId: string, run: RunVersion) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const approvedByMe = v.approvals.some((a) => a.approverPersonId === viewer.personId);
  const approve = () =>
    void run(
      () =>
        api.approveAgreementVersion(
          viewer,
          tenantId,
          v.id,
          {
            rowVersion: v.rowVersion,
            signedFileId: v.signedEvidence!.fileId,
            reasonCode: 'approved',
          },
          keyFor(['ap', v.id, v.rowVersion]),
        ),
      'Agreement approval recorded.',
    );
  const withdraw = () =>
    void run(
      () =>
        api.withdrawAgreementVersion(
          viewer,
          tenantId,
          v.id,
          { reasonCode: 'withdrawn' },
          keyFor(['wd', v.id]),
        ),
      'Draft withdrawn.',
    );
  return { approvedByMe, approve, withdraw };
}

/** Signed PDF upload evidence and two-person approval controls (task 20). */
export function VersionApprovalSection({
  v,
  tenantId,
  busy,
  run,
}: {
  v: AgreementVersion;
  tenantId: string;
  busy: boolean;
  run: RunVersion;
}) {
  const { approvedByMe, approve, withdraw } = useApprovalActions(v, tenantId, run);
  return (
    <div className="app-group">
      <h3>Signed agreement evidence and approval</h3>
      <SignedFileInput v={v} tenantId={tenantId} busy={busy} run={run} />
      <Banner tone="info" title="Two-person approval">
        Two different HQ approvers must approve with a fresh sign-in before this version becomes
        signed.
      </Banner>
      <div className="row">
        <Button
          variant="primary"
          disabled={busy || !v.signedEvidence || approvedByMe}
          onClick={approve}
        >
          {approvedByMe ? 'You already approved' : 'Approve agreement version'}
        </Button>
        <Button variant="danger" disabled={busy} onClick={withdraw}>
          Withdraw draft
        </Button>
      </div>
    </div>
  );
}

function GrantRightFields({
  territoryId,
  setTerritoryId,
  exclusivity,
  setExclusivity,
  onlineRule,
  setOnlineRule,
}: {
  territoryId: string;
  setTerritoryId: (v: string) => void;
  exclusivity: TerritoryRight['exclusivity'];
  setExclusivity: (v: TerritoryRight['exclusivity']) => void;
  onlineRule: NonNullable<GrantTerritoryRightRequest['onlineRecruitmentRule']>;
  setOnlineRule: (v: NonNullable<GrantTerritoryRightRequest['onlineRecruitmentRule']>) => void;
}) {
  return (
    <>
      <TextField
        label="Territory ID"
        value={territoryId}
        onChange={(e) => setTerritoryId(e.target.value)}
      />
      <Select
        label="Exclusivity"
        value={exclusivity}
        onChange={(val) => setExclusivity(val as TerritoryRight['exclusivity'])}
        options={EXCLUSIVITY_OPTS}
      />
      <Select
        label="Online recruitment"
        value={onlineRule}
        onChange={(val) =>
          setOnlineRule(val as NonNullable<GrantTerritoryRightRequest['onlineRecruitmentRule']>)
        }
        options={ONLINE_OPTS}
      />
    </>
  );
}

/** Dialog to grant a territory right to a draft agreement version (task 20). */
export function GrantRightDialog({
  open,
  v,
  tenantId,
  busy,
  onClose,
  run,
}: {
  open: boolean;
  v: AgreementVersion;
  tenantId: string;
  busy: boolean;
  onClose: () => void;
  run: RunVersion;
}) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [territoryId, setTerritoryId] = useState('');
  const [exclusivity, setExclusivity] = useState<TerritoryRight['exclusivity']>('exclusive');
  const [onlineRule, setOnlineRule] =
    useState<NonNullable<GrantTerritoryRightRequest['onlineRecruitmentRule']>>('allowed');
  const submit = () =>
    void run(async () => {
      const body = {
        territoryId: territoryId.trim(),
        exclusivity,
        onlineRecruitmentRule: onlineRule,
      };
      const res = await api.grantTerritoryRight(
        viewer,
        tenantId,
        v.id,
        body,
        keyFor(['gr', v.id, territoryId, exclusivity, onlineRule]),
      );
      onClose();
      setTerritoryId('');
      return res;
    }, 'Territory right granted.');
  return (
    <Dialog open={open} title="Grant territory right" onClose={onClose}>
      <GrantRightFields
        territoryId={territoryId}
        setTerritoryId={setTerritoryId}
        exclusivity={exclusivity}
        setExclusivity={setExclusivity}
        onlineRule={onlineRule}
        setOnlineRule={setOnlineRule}
      />
      <div className="row">
        <Button variant="primary" disabled={busy || !territoryId.trim()} onClick={submit}>
          Grant right
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}
