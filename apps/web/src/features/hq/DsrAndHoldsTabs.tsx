'use client';

import type { LegalHold, LegalHoldPage, PrivacyRequest, PrivacyRequestPage } from '@ivu/contracts';
import type { UseQueryResult } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Select,
  StatusChip,
  TextField,
} from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState } from './shared';

const KIND_WORD = { access: 'Copy of data', rectify: 'Correction', erase: 'Erasure' } as const;
const STATUS_WORD: Record<string, string> = {
  received: 'Received',
  in_progress: 'In progress',
  awaiting_approval: 'Waiting for approval',
  approved: 'Approved',
  completed: 'Done',
  rejected: 'Rejected',
};
const STATUS_TONE: Record<string, 'warning' | 'info' | 'success' | 'neutral'> = {
  received: 'warning',
  in_progress: 'info',
  awaiting_approval: 'warning',
  approved: 'info',
  completed: 'success',
  rejected: 'neutral',
};
const HOLD_WORD = {
  active: 'Active',
  release_requested: 'Release requested',
  released: 'Released',
} as const;
const HOLD_TONE = { active: 'warning', release_requested: 'info', released: 'neutral' } as const;

type RunAction = (work: () => Promise<unknown>, message: string) => Promise<void>;

/** Privacy requests queue (task 46): step-by-step workflow matching `allowedActions`. */
export function DsrTab({
  q,
  busy,
  run,
}: {
  q: UseQueryResult<PrivacyRequestPage>;
  busy: boolean;
  run: RunAction;
}) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const canApproveExport = viewer.permissions.includes('core.data_export.approve');

  return (
    <HqQueryState q={q}>
      {(page) =>
        page.items.length === 0 ? (
          <EmptyState title="No data requests" text="Open requests appear here." />
        ) : (
          <DataTable
            caption="Privacy requests"
            rows={page.items.map((r) => ({ ...r }))}
            columns={[
              { key: 'kind', label: 'Request', render: (r) => KIND_WORD[r.kind] },
              { key: 'receivedAt', label: 'Received', render: (r) => formatDateTime(r.receivedAt) },
              {
                key: 'status',
                label: 'Status',
                render: (r) => (
                  <StatusChip tone={STATUS_TONE[r.status] ?? 'neutral'}>
                    {STATUS_WORD[r.status] ?? r.status}
                  </StatusChip>
                ),
              },
              {
                key: 'id',
                label: 'Next step',
                render: (r) => (
                  <DsrRowActions
                    r={r}
                    busy={busy}
                    canApproveExport={canApproveExport}
                    viewer={viewer}
                    keyFor={keyFor}
                    run={run}
                  />
                ),
              },
            ]}
          />
        )
      }
    </HqQueryState>
  );
}

function DsrRowActions({
  r,
  busy,
  canApproveExport,
  viewer,
  keyFor,
  run,
}: {
  r: PrivacyRequest;
  busy: boolean;
  canApproveExport: boolean;
  viewer: ReturnType<typeof useViewer>;
  keyFor: ReturnType<typeof useIdempotencyKey>;
  run: RunAction;
}) {
  const step = (
    s: Parameters<typeof api.privacyRequestStep>[2],
    label: string,
    body: Record<string, unknown> = {},
  ) => (
    <Button
      key={s}
      disabled={busy}
      onClick={() =>
        void run(
          () => api.privacyRequestStep(viewer, r.id, s, body, keyFor([r.id, s])),
          `${label} saved.`,
        )
      }
    >
      {label}
    </Button>
  );
  const actions = [
    r.allowedActions.includes('accept_intake') ? step('intake-approval', 'Accept intake') : null,
    r.allowedActions.includes('verify_identity')
      ? step('verify-identity', 'Verify identity', { method: 'document_check' })
      : null,
    r.allowedActions.includes('prepare_export') ? step('export', 'Prepare export') : null,
    r.allowedActions.includes('approve_export') && canApproveExport
      ? step('approve-export', 'Approve export')
      : null,
    r.allowedActions.includes('plan_erasure') ? step('erasure-plan', 'Plan erasure') : null,
    r.allowedActions.includes('approve_erasure')
      ? step('approve-erasure', 'Approve erasure')
      : null,
    r.allowedActions.includes('reject')
      ? step('reject', 'Reject', { refusalBasis: 'exempt' })
      : null,
  ].filter(Boolean);
  return actions.length > 0 ? (
    <span className="row">{actions}</span>
  ) : (
    <span>{STATUS_WORD[r.status] ?? r.status}</span>
  );
}

/** Legal holds tab (task 46): two-officer release (`release-request` then `release`). */
export function LegalHoldsTab({
  q,
  busy,
  run,
}: {
  q: UseQueryResult<LegalHoldPage>;
  busy: boolean;
  run: RunAction;
}) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [open, setOpen] = useState(false);

  return (
    <>
      <div>
        <Button variant="primary" onClick={() => setOpen(true)}>
          Place legal hold
        </Button>
      </div>
      <HqQueryState q={q}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState title="No legal holds" text="Active legal holds appear here." />
          ) : (
            <DataTable
              caption="Legal holds"
              rows={page.items.map((r) => ({ ...r }))}
              columns={[
                { key: 'caseReference', label: 'Case reference' },
                {
                  key: 'scopeType',
                  label: 'Scope',
                  render: (r) => (r.scopeType === 'person' ? 'Person' : 'Tenant'),
                },
                { key: 'placedAt', label: 'Placed', render: (r) => formatDateTime(r.placedAt) },
                {
                  key: 'status',
                  label: 'Status',
                  render: (r) => (
                    <StatusChip tone={HOLD_TONE[r.status]}>{HOLD_WORD[r.status]}</StatusChip>
                  ),
                },
                {
                  key: 'id',
                  label: 'Action',
                  render: (r) => (
                    <HoldActions hold={r} busy={busy} viewer={viewer} keyFor={keyFor} run={run} />
                  ),
                },
              ]}
            />
          )
        }
      </HqQueryState>
      <PlaceHoldDialog open={open} busy={busy} onClose={() => setOpen(false)} run={run} />
    </>
  );
}

function HoldActions({
  hold,
  busy,
  viewer,
  keyFor,
  run,
}: {
  hold: LegalHold;
  busy: boolean;
  viewer: ReturnType<typeof useViewer>;
  keyFor: ReturnType<typeof useIdempotencyKey>;
  run: RunAction;
}) {
  if (hold.status === 'active') {
    return (
      <Button
        disabled={busy}
        onClick={() =>
          void run(
            () =>
              api.requestLegalHoldRelease(
                viewer,
                hold.id,
                { reasonCode: 'matter_closed' },
                keyFor(['lh-req', hold.id]),
              ),
            'Release requested. A second officer must confirm.',
          )
        }
      >
        Request release
      </Button>
    );
  }
  if (hold.status === 'release_requested' && hold.releaseRequestedBy !== viewer.personId) {
    return (
      <Button
        disabled={busy}
        onClick={() =>
          void run(
            () => api.releaseLegalHold(viewer, hold.id, keyFor(['lh-rel', hold.id])),
            'Legal hold released.',
          )
        }
      >
        Confirm release
      </Button>
    );
  }
  return (
    <span>{hold.status === 'release_requested' ? 'Waiting for second officer' : 'Released'}</span>
  );
}

const SCOPE_OPTIONS = [
  { value: 'person', label: 'Person' },
  { value: 'tenant', label: 'Tenant' },
];

function PlaceHoldDialog({
  open,
  busy,
  onClose,
  run,
}: {
  open: boolean;
  busy: boolean;
  onClose: () => void;
  run: RunAction;
}) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  const [scopeId, setScopeId] = useState('');
  const [caseReference, setCaseReference] = useState('');
  const [scopeType, setScopeType] = useState<'person' | 'tenant'>('person');
  const submit = () =>
    void run(async () => {
      const body = {
        scopeType,
        scopeId: scopeId.trim(),
        reasonCode: 'legal_matter',
        caseReference: caseReference.trim(),
      };
      await api.placeLegalHold(viewer, body, keyFor(['lh-new', scopeId, caseReference]));
      onClose();
      setScopeId('');
      setCaseReference('');
    }, 'Legal hold placed.');
  return (
    <Dialog open={open} title="Place legal hold" onClose={onClose}>
      <Select
        label="Scope"
        value={scopeType}
        onChange={(v) => setScopeType(v as 'person' | 'tenant')}
        options={SCOPE_OPTIONS}
      />
      <TextField
        label="Subject or tenant ID"
        value={scopeId}
        onChange={(e) => setScopeId(e.target.value)}
      />
      <TextField
        label="Case reference"
        value={caseReference}
        onChange={(e) => setCaseReference(e.target.value)}
      />
      <div className="row">
        <Button
          variant="primary"
          disabled={busy || !scopeId.trim() || !caseReference.trim()}
          onClick={submit}
        >
          Place hold
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Dialog>
  );
}
