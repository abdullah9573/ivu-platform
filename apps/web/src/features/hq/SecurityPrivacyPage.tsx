'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, EmptyState, StatTile, Tabs } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { PageHead, StatRow } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { AccessReviewsTab, SafeguardingTab } from './AccessAndSafeguardingTabs';
import { DsrTab, LegalHoldsTab } from './DsrAndHoldsTabs';
import { useHqQuery } from './shared';

/** Security, privacy and safeguarding queues (tasks 45, 46 and 57). Never shows sample data. */
export function SecurityPrivacyPage() {
  const viewer = useViewer();
  const client = useQueryClient();
  const perms = viewer.permissions;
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
  const [tab, setTab] = useState(tabs[0]?.id ?? '');
  const active = tabs.some((t) => t.id === tab) ? tab : (tabs[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const dsrQ = useHqQuery('privacy-requests', (v) => api.privacyRequests(v), canDsr);
  const holdsQ = useHqQuery('legal-holds', (v) => api.legalHolds(v), canHold);
  const bgQ = useHqQuery('break-glass-reviews', (v) => api.breakGlassReviews(v), canBg);
  const exQ = useHqQuery('data-exports', (v) => api.dataExports(v), canEx);
  const sgQ = useHqQuery(
    'safeguarding-cases',
    (v) => (canHandle ? api.safeguardingCases(v) : api.safeguardingAssignments(v)) as Promise<import('@ivu/contracts').SafeguardingCasePage | import('@ivu/contracts').SafeguardingAssignmentPage>,
    canHandle || canAssign,
  );
  const run = async (work: () => Promise<unknown>, message: string) => {
    setBusy(true); setError('');
    try { await work(); await client.invalidateQueries({ queryKey: ['hq'] }); setDone(message); }
    catch (e) { setError(e instanceof ApiError ? e.message : 'We could not save this. Try again.'); }
    finally { setBusy(false); }
  };
  return (
    <>
      <PageHead title="Security and privacy" meta="Data requests, legal holds, access checks and safeguarding cases." />
      <StatRow>
        {canDsr ? <StatTile label="Open data requests" value={String((dsrQ.data?.items ?? []).filter((d) => d.status !== 'completed' && d.status !== 'rejected').length)} note="Privacy queue" /> : null}
        {canHold ? <StatTile label="Active legal holds" value={String((holdsQ.data?.items ?? []).filter((h) => h.status !== 'released').length)} note="Blocks erasure" /> : null}
        {canBg ? <StatTile label="Access reviews waiting" value={String((bgQ.data?.items ?? []).filter((a) => a.status === 'pending').length)} note="Security auditor" /> : null}
        {canHandle || canAssign ? <StatTile label="Safeguarding open" value={String((sgQ.data?.items ?? []).filter((s) => s.status === 'open').length)} note="Designated officer" /> : null}
      </StatRow>
      {tabs.length > 0 ? <Tabs label="Security and privacy queues" tabs={tabs} current={active} onChange={setTab} /> : <EmptyState title="No queues open" text="Your permissions do not open these queues." />}
      {done ? <div role="status"><Banner tone="success" title={done}>Recorded in the audit log.</Banner></div> : null}
      {error ? <div role="alert"><Banner tone="danger" title="This was not saved.">{error}</Banner></div> : null}
      {active === 'dsr' && canDsr ? <DsrTab q={dsrQ} busy={busy} run={run} /> : null}
      {active === 'holds' && canHold ? <LegalHoldsTab q={holdsQ} busy={busy} run={run} /> : null}
      {active === 'access' && (canBg || canEx) ? <AccessReviewsTab bgQ={bgQ} exQ={exQ} busy={busy} run={run} /> : null}
      {active === 'safeguarding' && (canHandle || canAssign) ? <SafeguardingTab q={sgQ} busy={busy} run={run} /> : null}
    </>
  );
}
