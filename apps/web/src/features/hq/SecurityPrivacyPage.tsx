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

/**
 * Privacy, safeguarding and security access review (Milestone 1 tasks 47 and 57 / 63).
 * Never shows sample data; every tab is gated by the caller's permission codes.
 */
export function SecurityPrivacyPage() {
  const viewer = useViewer();
  const client = useQueryClient();

  const canDsr = viewer.permissions.includes('privacy.dsr.manage');
  const canHold = viewer.permissions.includes('privacy.legal_hold.manage');
  const canReview =
    viewer.permissions.includes('core.access_review.read') ||
    viewer.permissions.includes('audit.event.read');
  const canSafeguarding =
    viewer.permissions.includes('safeguarding.case.handle') ||
    viewer.permissions.includes('safeguarding.case.assign');

  const tabs = [
    ...(canDsr ? [{ id: 'dsr', label: 'Data requests' }] : []),
    ...(canHold ? [{ id: 'holds', label: 'Legal holds' }] : []),
    ...(canReview ? [{ id: 'access', label: 'Access reviews' }] : []),
    ...(canSafeguarding ? [{ id: 'safeguarding', label: 'Safeguarding' }] : []),
  ];

  const [tab, setTab] = useState(tabs[0]?.id ?? '');
  const activeTab = tabs.some((t) => t.id === tab) ? tab : (tabs[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const dsrQ = useHqQuery('dsr-queue', (v) => api.dsrQueue(v), canDsr);
  const holdsQ = useHqQuery('legal-holds', (v) => api.legalHolds(v), canHold);
  const accessQ = useHqQuery('access-reviews', (v) => api.accessReviews(v), canReview);
  const sgQ = useHqQuery('safeguarding-queue', (v) => api.safeguardingQueue(v), canSafeguarding);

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
        title="Security, privacy and safeguarding"
        meta="Data subject requests, legal holds, break-glass access reviews and safeguarding cases."
      />
      <StatRow>
        <StatTile
          label="Open data requests"
          value={String((dsrQ.data ?? []).filter((d) => d.status === 'open').length)}
          note="Privacy queue"
        />
        <StatTile
          label="Active legal holds"
          value={String((holdsQ.data ?? []).filter((h) => h.status === 'active').length)}
          note="Blocks erasure"
        />
        <StatTile
          label="Access reviews pending"
          value={String((accessQ.data ?? []).filter((a) => a.status === 'pending').length)}
          note="Two-person check"
        />
        <StatTile
          label="Safeguarding open"
          value={String((sgQ.data ?? []).filter((s) => s.status !== 'resolved').length)}
          note="Designated officer"
        />
      </StatRow>
      {tabs.length > 0 ? (
        <Tabs
          label="Security and privacy queues"
          tabs={tabs}
          current={activeTab}
          onChange={setTab}
        />
      ) : (
        <EmptyState title="No queues open" text="Your permissions do not open these queues." />
      )}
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

      {activeTab === 'dsr' && canDsr ? <DsrTab q={dsrQ} busy={busy} run={run} /> : null}
      {activeTab === 'holds' && canHold ? <LegalHoldsTab q={holdsQ} busy={busy} run={run} /> : null}
      {activeTab === 'access' && canReview ? (
        <AccessReviewsTab q={accessQ} busy={busy} run={run} />
      ) : null}
      {activeTab === 'safeguarding' && canSafeguarding ? (
        <SafeguardingTab q={sgQ} busy={busy} run={run} />
      ) : null}
    </>
  );
}
