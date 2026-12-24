'use client';

import type {
  FranchiseApplicationStatus,
  FranchiseApplicationSummary,
  FranchiseModel,
} from '@ivu/contracts';
import { useState } from 'react';
import { DataTable, EmptyState, StatusChip } from '@/design-system';
import { Columns, PageHead } from '@/layouts/Screen';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { FranchiseApplicationPanel } from './FranchiseApplicationPanel';
import { HqQueryState, useHqQuery } from './shared';

const STATUS_LABEL: Record<FranchiseApplicationStatus, string> = {
  draft: 'Draft',
  submitted: 'Submitted',
  due_diligence: 'Checks in progress',
  approved: 'Approved',
  rejected: 'Declined',
  withdrawn: 'Withdrawn',
};
const STATUS_TONE: Record<
  FranchiseApplicationStatus,
  'warning' | 'neutral' | 'success' | 'danger'
> = {
  draft: 'neutral',
  submitted: 'warning',
  due_diligence: 'warning',
  approved: 'success',
  rejected: 'danger',
  withdrawn: 'neutral',
};
const MODEL_LABEL: Record<FranchiseModel, string> = {
  online: 'Online',
  support_centre: 'Support centre',
  hybrid: 'Hybrid',
  master: 'Master partner',
};

/** Franchise applications (task 19; design 07-07). Uses the 4 task-19 due-diligence checks. */
export function FranchiseApplicationsPage() {
  const q = useHqQuery('franchise-applications', (v) => api.hqFranchiseApplications(v));
  const [chosenId, setChosenId] = useState<string | null>(null);
  return (
    <>
      <PageHead
        title="Franchise applications"
        meta="Every applicant goes through the same 4 due-diligence checks before a contract can be offered."
      />
      <HqQueryState q={q}>
        {(page) => {
          const rows = page.items;
          const chosen = rows.find((r) => r.id === chosenId) ?? rows[0];
          return rows.length === 0 ? (
            <EmptyState title="No applications" text="New applications appear here." />
          ) : (
            <Columns
              main={
                <DataTable<FranchiseApplicationSummary & Record<string, unknown>>
                  caption="Franchise applications"
                  rows={rows as (FranchiseApplicationSummary & Record<string, unknown>)[]}
                  columns={[
                    {
                      key: 'legalEntityName',
                      label: 'Applicant',
                      render: (r) => (
                        <>
                          <button
                            type="button"
                            className="ivu-text-btn"
                            aria-pressed={chosen?.id === r.id}
                            onClick={() => setChosenId(r.id)}
                          >
                            <strong>{r.legalEntityName}</strong>
                          </button>
                          <br />
                          <span className="muted">{r.countryCode}</span>
                        </>
                      ),
                    },
                    {
                      key: 'franchiseModel',
                      label: 'Type',
                      render: (r) => MODEL_LABEL[r.franchiseModel],
                    },
                    {
                      key: 'submittedAt',
                      label: 'Submitted',
                      render: (r) => (r.submittedAt ? formatDate(r.submittedAt) : 'Draft'),
                    },
                    {
                      key: 'status',
                      label: 'Status',
                      render: (r) => (
                        <StatusChip tone={STATUS_TONE[r.status]}>
                          {STATUS_LABEL[r.status]}
                        </StatusChip>
                      ),
                    },
                  ]}
                />
              }
              side={chosen ? <FranchiseApplicationPanel key={chosen.id} row={chosen} /> : null}
            />
          );
        }}
      </HqQueryState>
    </>
  );
}
