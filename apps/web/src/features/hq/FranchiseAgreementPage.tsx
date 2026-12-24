'use client';

import type { AgreementService, FranchiseAgreement, FranchiseType } from '@ivu/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Banner,
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Select,
  StatusChip,
  TextField,
} from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { PageHead } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { formatCalendarDay, formatDateTime } from '@/lib/format';
import { useParams } from '@/lib/router';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { AgreementVersionDetail, VERSION_TONE } from './AgreementVersionDetail';
import { FranchiseLifecycleSection } from './FranchiseLifecycleSection';
import { HqQueryState, useHqQuery } from './shared';

const FRANCHISE_TYPES: { value: FranchiseType; label: string }[] = [
  { value: 'online', label: 'Online' },
  { value: 'support_centre', label: 'Support centre' },
  { value: 'hybrid', label: 'Hybrid' },
];
const SERVICES: AgreementService[] = [
  'recruitment',
  'admissions_support',
  'learner_support',
  'centre_operations',
  'exam_invigilation',
];
const STATUS_WORD = { draft: 'Draft', signed: 'Signed', withdrawn: 'Withdrawn' } as const;

/** Franchise agreement and territory rights management (Milestone 1 tasks 20 and 21). */
export function FranchiseAgreementPage() {
  const { id = '' } = useParams();
  const viewer = useViewer();
  const client = useQueryClient();
  const canEdit = viewer.permissions.includes('franchise.agreement.approve');
  const q = useHqQuery(`franchise-agreement-${id}`, (v) => api.franchiseAgreement(v, id));
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const refresh = () => client.invalidateQueries({ queryKey: ['hq'] });
  const actions = (
    <div className="row">
      {canEdit ? <Button onClick={() => setCreating(true)}>New draft version</Button> : null}
      <Button href={`/hq/contracts/renewals?tenantId=${encodeURIComponent(id)}`}>
        Renewals and exits
      </Button>
      <Button href="/hq/contracts">All contracts</Button>
    </div>
  );
  return (
    <>
      <PageHead title="Franchise agreement" meta={`Tenant ${id}`} actions={actions} />
      <HqQueryState q={q}>
        {(ag) => (
          <AgreementBody ag={ag} selected={selected} onSelect={setSelected} onChanged={refresh} />
        )}
      </HqQueryState>
      <NewVersionDialog
        open={creating}
        tenantId={id}
        onClose={() => setCreating(false)}
        onCreated={(v) => {
          setSelected(v);
          setCreating(false);
          void refresh();
        }}
      />
    </>
  );
}

function VersionsTable({
  ag,
  currentId,
  onSelect,
}: {
  ag: FranchiseAgreement;
  currentId: string | null;
  onSelect: (id: string) => void;
}) {
  if (ag.versions.length === 0)
    return (
      <EmptyState
        title="No agreement versions yet"
        text="Create the first draft version to set the term and territory rights."
      />
    );
  return (
    <DataTable
      caption="Agreement versions"
      rows={ag.versions.map((v) => ({ ...v }))}
      columns={[
        {
          key: 'versionNo',
          label: 'Version',
          render: (v) => (
            <button
              type="button"
              className="ivu-text-btn"
              aria-pressed={currentId === v.id}
              onClick={() => onSelect(v.id)}
            >
              Version {v.versionNo}
            </button>
          ),
        },
        {
          key: 'franchiseType',
          label: 'Model',
          render: (v) => v.franchiseType.replaceAll('_', ' '),
        },
        {
          key: 'effectiveFrom',
          label: 'Term',
          render: (v) =>
            `${formatCalendarDay(v.effectiveFrom)} to ${formatCalendarDay(v.expiresOn)}`,
        },
        {
          key: 'status',
          label: 'Status',
          render: (v) => (
            <StatusChip tone={VERSION_TONE[v.status]}>{STATUS_WORD[v.status]}</StatusChip>
          ),
        },
      ]}
    />
  );
}

function AgreementBody({
  ag,
  selected,
  onSelect,
  onChanged,
}: {
  ag: FranchiseAgreement;
  selected: string | null;
  onSelect: (id: string) => void;
  onChanged: () => Promise<void>;
}) {
  const currentId = selected ?? ag.versions[0]?.id ?? null;
  return (
    <div className="app-group">
      <p className="muted">
        Agreement status: <StatusChip tone="info">{ag.status}</StatusChip> · Created{' '}
        {formatDateTime(ag.createdAt)}
      </p>
      <VersionsTable ag={ag} currentId={currentId} onSelect={onSelect} />
      {currentId ? (
        <AgreementVersionDetail
          tenantId={ag.tenantId}
          versionId={currentId}
          onChanged={onChanged}
        />
      ) : null}
      <FranchiseLifecycleSection tenantId={ag.tenantId} />
    </div>
  );
}

function useCreateVersion(tenantId: string, onCreated: (versionId: string) => void) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const create = async (franchiseType: FranchiseType, effectiveFrom: string, expiresOn: string) => {
    setBusy(true);
    setError('');
    try {
      const services: AgreementService[] =
        franchiseType === 'online'
          ? ['recruitment', 'admissions_support', 'learner_support']
          : SERVICES;
      const body = {
        franchiseType,
        effectiveFrom,
        expiresOn,
        renewalNoticeDays: 180,
        programs: [],
        services,
      };
      const created = await api.createAgreementVersion(
        viewer,
        tenantId,
        body,
        keyFor(['av', tenantId, franchiseType, effectiveFrom, expiresOn]),
      );
      onCreated(created.id);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Try again.');
    } finally {
      setBusy(false);
    }
  };
  return { error, busy, create };
}

function NewVersionDialog({
  open,
  tenantId,
  onClose,
  onCreated,
}: {
  open: boolean;
  tenantId: string;
  onClose: () => void;
  onCreated: (versionId: string) => void;
}) {
  const [franchiseType, setFranchiseType] = useState<FranchiseType>('support_centre');
  const [effectiveFrom, setEffectiveFrom] = useState('2027-01-01');
  const [expiresOn, setExpiresOn] = useState('2030-01-01');
  const { error, busy, create } = useCreateVersion(tenantId, onCreated);
  const onSubmit = () => void create(franchiseType, effectiveFrom, expiresOn);
  return (
    <Dialog open={open} title="New draft agreement version" onClose={onClose}>
      <Select
        label="Franchise model"
        value={franchiseType}
        onChange={(v) => setFranchiseType(v as FranchiseType)}
        options={FRANCHISE_TYPES}
      />
      <TextField
        label="Effective from"
        type="date"
        value={effectiveFrom}
        onChange={(e) => setEffectiveFrom(e.target.value)}
      />
      <TextField
        label="Expires on"
        type="date"
        value={expiresOn}
        onChange={(e) => setExpiresOn(e.target.value)}
      />
      {error ? (
        <Banner tone="danger" title="Could not create version">
          {error}
        </Banner>
      ) : null}
      <div className="row">
        <Button variant="primary" disabled={busy} onClick={onSubmit}>
          Create draft
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}
