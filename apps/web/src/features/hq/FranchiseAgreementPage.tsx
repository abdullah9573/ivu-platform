'use client';

import type { AgreementService, FranchiseType } from '@ivu/contracts';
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

/** Franchise agreement and territory rights management (Milestone 1 tasks 20 and 42). */
export function FranchiseAgreementPage() {
  const { id = '' } = useParams();
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const q = useHqQuery(`franchise-agreement-${id}`, (v) => api.franchiseAgreement(v, id));
  const [selectedVersion, setSelectedVersion] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [franchiseType, setFranchiseType] = useState<FranchiseType>('support_centre');
  const [effectiveFrom, setEffectiveFrom] = useState('2027-01-01');
  const [expiresOn, setExpiresOn] = useState('2030-01-01');
  const [renewalNoticeDays, setRenewalNoticeDays] = useState('180');
  const [createError, setCreateError] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['hq', `franchise-agreement-${id}`] }),
      client.invalidateQueries({ queryKey: ['hq'] }),
    ]);
  };

  return (
    <>
      <PageHead
        title="Franchise agreement"
        meta={`Tenant ${id}`}
        actions={
          <div className="row">
            <Button onClick={() => setCreating(true)}>New draft version</Button>
            <Button href="/hq/contracts/renewals">Renewals and exits</Button>
            <Button href="/hq/contracts">All contracts</Button>
          </div>
        }
      />
      <HqQueryState q={q}>
        {(ag) => {
          const currentVersionId = selectedVersion ?? ag.versions[0]?.id ?? null;
          return (
            <div className="app-group">
              <p className="muted">
                Agreement status: <StatusChip tone="info">{ag.status}</StatusChip> · Created{' '}
                {formatDateTime(ag.createdAt)}
              </p>
              {ag.versions.length === 0 ? (
                <EmptyState
                  title="No agreement versions yet"
                  text="Create the first draft version to set the term, services and territory rights."
                />
              ) : (
                <>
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
                            aria-pressed={currentVersionId === v.id}
                            onClick={() => setSelectedVersion(v.id)}
                          >
                            Version {v.versionNo}
                          </button>
                        ),
                      },
                      { key: 'franchiseType', label: 'Model' },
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
                          <StatusChip tone={VERSION_TONE[v.status]}>{v.status}</StatusChip>
                        ),
                      },
                    ]}
                  />
                  {currentVersionId ? (
                    <AgreementVersionDetail
                      tenantId={ag.tenantId}
                      versionId={currentVersionId}
                      onChanged={refresh}
                    />
                  ) : null}
                  <FranchiseLifecycleSection tenantId={ag.tenantId} />
                </>
              )}
            </div>
          );
        }}
      </HqQueryState>

      <Dialog
        open={creating}
        title="New draft agreement version"
        onClose={() => setCreating(false)}
      >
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
        <TextField
          label="Renewal notice days"
          inputMode="numeric"
          value={renewalNoticeDays}
          onChange={(e) => setRenewalNoticeDays(e.target.value)}
        />
        {createError ? (
          <Banner tone="danger" title="Could not create version">
            {createError}
          </Banner>
        ) : null}
        <div className="row">
          <Button
            variant="primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setCreateError('');
              try {
                const services: AgreementService[] =
                  franchiseType === 'online'
                    ? ['recruitment', 'admissions_support', 'learner_support']
                    : SERVICES;
                const created = await api.createAgreementVersion(
                  viewer,
                  id,
                  {
                    franchiseType,
                    effectiveFrom,
                    expiresOn,
                    renewalNoticeDays: Number(renewalNoticeDays) || 180,
                    programs: [],
                    services,
                  },
                  keyFor(['create-av', id, franchiseType, effectiveFrom, expiresOn]),
                );
                setSelectedVersion(created.id);
                setCreating(false);
                await refresh();
              } catch (e) {
                setCreateError(e instanceof ApiError ? e.message : 'Try again.');
              } finally {
                setBusy(false);
              }
            }}
          >
            Create draft
          </Button>
          <Button onClick={() => setCreating(false)}>Cancel</Button>
        </div>
      </Dialog>
    </>
  );
}
