'use client';

import type {
  BreakGlassReview,
  BreakGlassReviewPage,
  DataExport,
  DataExportPage,
} from '@ivu/contracts';
import type { UseQueryResult } from '@tanstack/react-query';
import { Button, DataTable, EmptyState, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api } from '@/lib/api';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { HqQueryState } from './shared';

export { SafeguardingTab } from './SafeguardingTab';

const BG_WORD = { pending: 'Waiting for review', reviewed: 'Reviewed' } as const;
const EXPORT_WORD: Record<string, string> = {
  requested: 'Waiting for approval',
  approved: 'Approved',
  rejected: 'Rejected',
  expired: 'Expired',
  ready: 'Ready',
};

type RunAction = (work: () => Promise<unknown>, message: string) => Promise<void>;

/** Break-glass reviews (`core.break_glass.review`) and bulk exports (`core.data_export.approve`). */
export function AccessReviewsTab({
  bgQ,
  exQ,
  busy,
  run,
}: {
  bgQ: UseQueryResult<BreakGlassReviewPage>;
  exQ: UseQueryResult<DataExportPage>;
  busy: boolean;
  run: RunAction;
}) {
  const viewer = useViewer();
  const canBg = viewer.permissions.includes('core.break_glass.review');
  const canEx = viewer.permissions.includes('core.data_export.approve');

  return (
    <div className="app-group">
      {canBg ? <BreakGlassTable q={bgQ} busy={busy} run={run} /> : null}
      {canEx ? <DataExportsTable q={exQ} busy={busy} run={run} /> : null}
      {!canBg && !canEx ? (
        <EmptyState
          title="No review actions available"
          text="Your permissions allow read-only access only."
        />
      ) : null}
    </div>
  );
}

function BreakGlassAction({
  r,
  busy,
  run,
}: {
  r: BreakGlassReview;
  busy: boolean;
  run: RunAction;
}) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  if (r.status !== 'pending' || r.granteePersonId === viewer.personId) {
    const text =
      r.outcome === 'justified'
        ? 'Justified'
        : r.outcome === 'not_justified'
          ? 'Not justified'
          : BG_WORD[r.status];
    return <span>{text}</span>;
  }
  const mark = (outcome: 'justified' | 'not_justified', msg: string) =>
    void run(
      () =>
        api.recordBreakGlassReview(
          viewer,
          r.id,
          outcome === 'justified' ? { outcome } : { outcome, findingCode: 'purpose_exceeded' },
          keyFor([`bg-${outcome}`, r.id]),
        ),
      msg,
    );
  return (
    <span className="row">
      <Button disabled={busy} onClick={() => mark('justified', 'Marked justified.')}>
        Justified
      </Button>
      <Button disabled={busy} onClick={() => mark('not_justified', 'Marked not justified.')}>
        Not justified
      </Button>
    </span>
  );
}

function BreakGlassTable({
  q,
  busy,
  run,
}: {
  q: UseQueryResult<BreakGlassReviewPage>;
  busy: boolean;
  run: RunAction;
}) {
  return (
    <HqQueryState q={q}>
      {(page) => <BreakGlassRows items={page.items} busy={busy} run={run} />}
    </HqQueryState>
  );
}

function BreakGlassRows({
  items,
  busy,
  run,
}: {
  items: BreakGlassReview[];
  busy: boolean;
  run: RunAction;
}) {
  if (items.length === 0) {
    return (
      <EmptyState
        title="No emergency access reviews"
        text="Ended break-glass grants appear here."
      />
    );
  }
  return (
    <DataTable
      caption="Emergency access reviews"
      rows={items.map((r) => ({ ...r }))}
      columns={[
        { key: 'roleCode', label: 'Role' },
        { key: 'purpose', label: 'Stated purpose', render: (r) => r.purpose ?? 'Not stated' },
        {
          key: 'status',
          label: 'Status',
          render: (r) => (
            <StatusChip tone={r.status === 'pending' ? 'warning' : 'success'}>
              {BG_WORD[r.status]}
            </StatusChip>
          ),
        },
        {
          key: 'id',
          label: 'Verdict',
          render: (r) => <BreakGlassAction r={r} busy={busy} run={run} />,
        },
      ]}
    />
  );
}

function ExportAction({ r, busy, run }: { r: DataExport; busy: boolean; run: RunAction }) {
  const viewer = useViewer();
  const keyFor = useIdempotencyKey();
  if (r.status !== 'requested' || r.requestedBy === viewer.personId) {
    return <span>{EXPORT_WORD[r.status] ?? r.status}</span>;
  }
  const decide = (d: 'approve' | 'reject', msg: string) =>
    void run(() => api.decideDataExport(viewer, r.id, d, keyFor([`ex-${d}`, r.id])), msg);
  return (
    <span className="row">
      <Button disabled={busy} onClick={() => decide('approve', 'Export approved.')}>
        Approve
      </Button>
      <Button disabled={busy} onClick={() => decide('reject', 'Export rejected.')}>
        Reject
      </Button>
    </span>
  );
}

function DataExportsTable({
  q,
  busy,
  run,
}: {
  q: UseQueryResult<DataExportPage>;
  busy: boolean;
  run: RunAction;
}) {
  return (
    <HqQueryState q={q}>
      {(page) => <DataExportRows items={page.items} busy={busy} run={run} />}
    </HqQueryState>
  );
}

function DataExportRows({
  items,
  busy,
  run,
}: {
  items: DataExport[];
  busy: boolean;
  run: RunAction;
}) {
  if (items.length === 0) {
    return (
      <EmptyState title="No bulk exports waiting" text="Restricted data exports appear here." />
    );
  }
  return (
    <DataTable
      caption="Restricted data exports"
      rows={items.map((r) => ({ ...r }))}
      columns={[
        {
          key: 'kind',
          label: 'Kind',
          render: (r) => (r.kind === 'finance_report' ? 'Finance report' : 'Tenant offboarding'),
        },
        { key: 'subjectCount', label: 'People', align: 'right' },
        {
          key: 'status',
          label: 'Status',
          render: (r) => (
            <StatusChip
              tone={
                r.status === 'requested'
                  ? 'warning'
                  : r.status === 'approved'
                    ? 'success'
                    : 'neutral'
              }
            >
              {EXPORT_WORD[r.status] ?? r.status}
            </StatusChip>
          ),
        },
        { key: 'id', label: 'Action', render: (r) => <ExportAction r={r} busy={busy} run={run} /> },
      ]}
    />
  );
}
