'use client';

import type {
  BreakGlassReviewPage,
  LegalHoldPage,
  PrivacyRequestPage,
  SafeguardingAssignmentPage,
  SafeguardingCasePage,
} from '@ivu/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, EmptyState, StatTile, Tabs } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { PageHead, StatRow } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { AccessReviewsTab, SafeguardingTab } from './AccessAndSafeguardingTabs';
import { DsrTab, LegalHoldsTab } from './DsrAndHoldsTabs';
import { useHqQuery } from './shared';

type SgPage = SafeguardingCasePage | SafeguardingAssignmentPage;
type Caps = ReturnType<typeof getCaps>;

function getCaps(perms: string[]) {
  const canDsr = perms.includes('privacy.dsr.manage');
  const canHold = perms.includes('privacy.legal_hold.manage');
  const canBg = perms.includes('core.break_glass.review');
  const canEx = perms.includes('core.data_export.approve');
  const canHandle = perms.includes('safeguarding.case.handle');
  const canAssign = perms.includes('safeguarding.case.assign');
  const tabs = [
    ...(canDsr ? [{ id: 'dsr', label: 'Data requests' }] : []),
    ...(canHold ? [{ id: 'holds', label: 'Legal holds' }] : []),
    ...(canBg || canEx ? [{ id: 'access', label: 'Access reviews' }] : []),
    ...(canHandle || canAssign ? [{ id: 'safeguarding', label: 'Safeguarding' }] : []),
  ];
  return { canDsr, canHold, canBg, canEx, canHandle, canAssign, tabs };
}

function SecurityStats({
  caps,
  dsr,
  holds,
  bg,
  sg,
}: {
  caps: Caps;
  dsr?: PrivacyRequestPage;
  holds?: LegalHoldPage;
  bg?: BreakGlassReviewPage;
  sg?: SgPage;
}) {
  const openDsr = (dsr?.items ?? []).filter(
    (d) => d.status !== 'completed' && d.status !== 'rejected',
  ).length;
  const openHolds = (holds?.items ?? []).filter((h) => h.status !== 'released').length;
  const openBg = (bg?.items ?? []).filter((a) => a.status === 'pending').length;
  const openSg = (sg?.items ?? []).filter((s) => s.status === 'open').length;
  return (
    <StatRow>
      {caps.canDsr ? (
        <StatTile label="Open data requests" value={String(openDsr)} note="Privacy queue" />
      ) : null}
      {caps.canHold ? (
        <StatTile label="Active legal holds" value={String(openHolds)} note="Blocks erasure" />
      ) : null}
      {caps.canBg ? (
        <StatTile label="Access reviews waiting" value={String(openBg)} note="Security auditor" />
      ) : null}
      {caps.canHandle || caps.canAssign ? (
        <StatTile label="Safeguarding open" value={String(openSg)} note="Designated officer" />
      ) : null}
    </StatRow>
  );
}

function useSecurityQueues(caps: Caps) {
  const dsrQ = useHqQuery('privacy-requests', (v) => api.privacyRequests(v), caps.canDsr);
  const holdsQ = useHqQuery('legal-holds', (v) => api.legalHolds(v), caps.canHold);
  const bgQ = useHqQuery('break-glass-reviews', (v) => api.breakGlassReviews(v), caps.canBg);
  const exQ = useHqQuery('data-exports', (v) => api.dataExports(v), caps.canEx);
  const sgQ = useHqQuery(
    'safeguarding-cases',
    (v) =>
      (caps.canHandle
        ? api.safeguardingCases(v)
        : api.safeguardingAssignments(v)) as Promise<SgPage>,
    caps.canHandle || caps.canAssign,
  );
  return { dsrQ, holdsQ, bgQ, exQ, sgQ };
}

function SecurityNotices({ done, error }: { done: string; error: string }) {
  return (
    <>
      {done ? (
        <div role="status">
          <Banner tone="success" title={done}>
            Recorded in the audit log.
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

/** Security, privacy and safeguarding queues (tasks 45, 46 and 57). Never shows sample data. */
export function SecurityPrivacyPage() {
  const viewer = useViewer();
  const client = useQueryClient();
  const caps = getCaps(viewer.permissions);
  const q = useSecurityQueues(caps);
  const [tab, setTab] = useState(caps.tabs[0]?.id ?? '');
  const active = caps.tabs.some((t) => t.id === tab) ? tab : (caps.tabs[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const run = async (work: () => Promise<unknown>, message: string) => {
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
        title="Security and privacy"
        meta="Data requests, legal holds, access checks and safeguarding cases."
      />
      <SecurityStats
        caps={caps}
        dsr={q.dsrQ.data}
        holds={q.holdsQ.data}
        bg={q.bgQ.data}
        sg={q.sgQ.data}
      />
      {caps.tabs.length > 0 ? (
        <Tabs
          label="Security and privacy queues"
          tabs={caps.tabs}
          current={active}
          onChange={setTab}
        />
      ) : (
        <EmptyState title="No queues open" text="Your permissions do not open these queues." />
      )}
      <SecurityNotices done={done} error={error} />
      {active === 'dsr' && caps.canDsr ? <DsrTab q={q.dsrQ} busy={busy} run={run} /> : null}
      {active === 'holds' && caps.canHold ? (
        <LegalHoldsTab q={q.holdsQ} busy={busy} run={run} />
      ) : null}
      {active === 'access' && (caps.canBg || caps.canEx) ? (
        <AccessReviewsTab bgQ={q.bgQ} exQ={q.exQ} busy={busy} run={run} />
      ) : null}
      {active === 'safeguarding' && (caps.canHandle || caps.canAssign) ? (
        <SafeguardingTab q={q.sgQ} busy={busy} run={run} />
      ) : null}
    </>
  );
}
