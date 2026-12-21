'use client';

import { Tabs } from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { canOpen } from '@/features/auth/portals';
import { useNavigate } from '@/lib/router';
import { ComingLater } from './ui';

/** The tabs of the Leads and students screen. */
export type CentreTab = 'leads' | 'applications' | 'students';

const HREF: Record<CentreTab, string> = {
  leads: '/franchise/leads',
  applications: '/franchise/applications',
  students: '/franchise/leads?tab=students',
};

/**
 * The tabs of screen design 07 page 04, "Leads" and "Students", with "Applications" between them:
 * no design page covers application review, so it sits in the closest screen. A tab shows only
 * when its page opens for the person's codes.
 */
export function CentreTabs({
  current,
  leads,
  applications,
}: {
  current: CentreTab;
  leads?: number;
  applications?: number;
}) {
  const navigate = useNavigate();
  const granted = useAuth().tenantFor('franchise')?.permissions ?? [];
  const count = (n?: number) => (n === undefined ? '' : ` (${n})`);
  const tabs = [
    { id: 'leads', label: `Leads${count(leads)}` },
    { id: 'applications', label: `Applications${count(applications)}` },
    { id: 'students', label: 'Students' },
  ].filter((t) => canOpen(HREF[t.id as CentreTab].split('?')[0] ?? '', 'franchise', granted));
  return (
    <Tabs
      label="Leads and students"
      tabs={tabs}
      current={current}
      onChange={(id) => navigate(HREF[id as CentreTab])}
    />
  );
}

/**
 * The Students tab. A centre's student list comes with the student-tenant links (later), so it
 * says so; transfers open from here for the people who may accept them.
 */
export function StudentsTab() {
  const granted = useAuth().tenantFor('franchise')?.permissions ?? [];
  return (
    <section className="app-group">
      <ComingLater what="Your centre's student list and records" />
      {canOpen('/franchise/transfers', 'franchise', granted) ? (
        <a href="/franchise/transfers">Student transfers</a>
      ) : null}
    </section>
  );
}
