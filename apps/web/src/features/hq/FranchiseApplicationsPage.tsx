'use client';

import type {
  DueDiligenceCheck,
  DueDiligenceCheckType,
  FranchiseApplicationReview,
  FranchiseApplicationStatus,
  FranchiseApplicationSummary,
  FranchiseModel,
} from '@ivu/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Banner,
  Button,
  DataTable,
  EmptyState,
  Select,
  StatusChip,
  TextArea,
  TextField,
} from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { After, CheckRow, Columns, PageHead, Panel, type CheckState } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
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

const CHECK_LABEL: Record<DueDiligenceCheckType, string> = {
  risk: 'Risk and background',
  finance: 'Financial standing',
  legal: 'Legal entity and registration',
  academic: 'Academic readiness',
};

const CHECK_REASONS = [
  { value: 'verified', label: 'Verified against submitted evidence' },
  { value: 'incomplete', label: 'Evidence is incomplete' },
  { value: 'policy', label: 'Does not meet policy requirements' },
  { value: 'other', label: 'Other reason' },
];

const REJECT_REASONS = [
  { value: 'incomplete', label: 'Application or evidence incomplete' },
  { value: 'policy', label: 'Does not meet franchise policy' },
  { value: 'risk_flag', label: 'Due-diligence check failed' },
  { value: 'other', label: 'Other reason' },
];

const stateOf = (status: DueDiligenceCheck['status']): CheckState =>
  status === 'passed' ? 'done' : status === 'failed' ? 'todo' : 'review';

/** The chosen application: its four due-diligence checks and the decision (FMS-02, FMS-05). */
function ApplicationPanel({ row }: { row: FranchiseApplicationSummary }) {
  const viewer = useViewer();
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const q = useHqQuery(`franchise-application-${row.id}`, (v) =>
    api.hqFranchiseApplication(v, row.id),
  );
  const [timezone, setTimezone] = useState('Asia/Dubai');
  const [declining, setDeclining] = useState(false);
  const [rejectReason, setRejectReason] = useState('incomplete');
  const [askingInfo, setAskingInfo] = useState(false);
  const [infoNote, setInfoNote] = useState('');
  const [activeCheck, setActiveCheck] = useState<{
    checkType: DueDiligenceCheckType;
    outcome: 'passed' | 'failed';
  } | null>(null);
  const [checkReason, setCheckReason] = useState('verified');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [busy, setBusy] = useState(false);

  const canDecide = viewer.permissions.includes('franchise.application.decide');

  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['hq', 'franchise-applications'] }),
      client.invalidateQueries({ queryKey: ['hq', `franchise-application-${row.id}`] }),
    ]);
  };

  const runAction = async (work: () => Promise<FranchiseApplicationReview>, message: string) => {
    setBusy(true);
    setError('');
    try {
      await work();
      await refresh();
      setDone(message);
      setDeclining(false);
      setActiveCheck(null);
    } catch (e) {
      setError(
        e instanceof ApiError ? e.message : 'We could not save this. Try again in a moment.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <HqQueryState q={q}>
      {(d) => {
        const allPassed = d.checks.length === 4 && d.checks.every((c) => c.status === 'passed');
        const mayOffer = canDecide && d.status === 'due_diligence' && allPassed;
        const mayReject = canDecide && (d.status === 'submitted' || d.status === 'due_diligence');

        return (
          <Panel
            eyebrow={[
              d.registrationNumber ?? d.id.slice(0, 8),
              d.submittedAt ? `applied ${formatDate(d.submittedAt)}` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
            title={d.legalEntityName}
            subtitle={`${MODEL_LABEL[d.franchiseModel]} · ${d.city ? `${d.city}, ` : ''}${d.countryCode}`}
            label="Chosen application"
          >
            {d.owners.length > 0 ? (
              <p className="muted">
                Beneficial owners: {d.owners.map((o) => o.fullName).join(', ')}
              </p>
            ) : null}

            {d.documents.length > 0 ? (
              <p className="muted">
                Documents attached:{' '}
                {d.documents.map((doc) => `${doc.kind} (${doc.fileId.slice(0, 8)})`).join(', ')}
              </p>
            ) : null}

            {d.status === 'submitted' ? (
              <div>
                <Button
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      () =>
                        api.startFranchiseDueDiligence(viewer, d.id, keyFor(['start-dd', d.id])),
                      'Due-diligence checks opened.',
                    )
                  }
                >
                  Start due diligence
                </Button>
              </div>
            ) : null}

            {d.checks.length > 0 ? (
              <>
                <ul className="screen-checks">
                  {d.checks.map((c) => (
                    <CheckRow
                      key={c.id}
                      state={stateOf(c.status)}
                      title={CHECK_LABEL[c.checkType]}
                      sub={
                        c.status === 'pending'
                          ? 'Pending review'
                          : `${c.status === 'passed' ? 'Passed' : 'Failed'} (${c.outcomeReasonCode ?? 'recorded'})`
                      }
                      status={null}
                    />
                  ))}
                </ul>
                {d.status === 'due_diligence' && d.checks.some((c) => c.status === 'pending') ? (
                  <div className="app-group" aria-label="Record pending checks">
                    {d.checks
                      .filter((c) => c.status === 'pending')
                      .map((c) => (
                        <div key={c.id} className="row">
                          <span>{CHECK_LABEL[c.checkType]}:</span>
                          <Button
                            disabled={busy}
                            onClick={() => {
                              setCheckReason('verified');
                              setActiveCheck({ checkType: c.checkType, outcome: 'passed' });
                            }}
                          >
                            Pass {c.checkType}
                          </Button>
                          <Button
                            disabled={busy}
                            onClick={() => {
                              setCheckReason('incomplete');
                              setActiveCheck({ checkType: c.checkType, outcome: 'failed' });
                            }}
                          >
                            Fail {c.checkType}
                          </Button>
                        </div>
                      ))}
                  </div>
                ) : null}
              </>
            ) : null}

            {activeCheck ? (
              <div className="app-group">
                <Select
                  label={`Reason for marking ${CHECK_LABEL[activeCheck.checkType]} as ${activeCheck.outcome}`}
                  value={checkReason}
                  onChange={setCheckReason}
                  options={CHECK_REASONS}
                />
                <div className="row">
                  <Button
                    variant="primary"
                    disabled={busy}
                    onClick={() =>
                      void runAction(
                        () =>
                          api.recordFranchiseCheck(
                            viewer,
                            d.id,
                            activeCheck.checkType,
                            { outcome: activeCheck.outcome, reasonCode: checkReason },
                            keyFor([
                              'check',
                              d.id,
                              activeCheck.checkType,
                              activeCheck.outcome,
                              checkReason,
                            ]),
                          ),
                        `${CHECK_LABEL[activeCheck.checkType]} recorded as ${activeCheck.outcome}.`,
                      )
                    }
                  >
                    Save check
                  </Button>
                  <Button onClick={() => setActiveCheck(null)}>Cancel</Button>
                </div>
              </div>
            ) : null}

            {done ? (
              <div role="status">
                <Banner tone="success" title={done}>
                  The decision is saved and recorded with your name.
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

            {declining ? (
              <Select
                label="Reason for declining"
                value={rejectReason}
                onChange={setRejectReason}
                options={REJECT_REASONS}
              />
            ) : null}

            {mayOffer ? (
              <>
                <TextField
                  label="Franchise time zone"
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                />
                <Banner tone="info" title="You will confirm it is you.">
                  Offering a contract needs a fresh sign-in with your second step. If yours is not
                  fresh, we take you to sign in again; then offer it once more.
                </Banner>
              </>
            ) : null}

            {d.status === 'approved' && d.createdTenantId ? (
              <div>
                <Button variant="primary" href={`/hq/contracts/${d.createdTenantId}`}>
                  Manage agreement
                </Button>
              </div>
            ) : (
              <Button
                variant="primary"
                disabled={!mayOffer || busy || declining}
                onClick={() =>
                  void runAction(
                    () =>
                      api.approveFranchiseApplication(
                        viewer,
                        d.id,
                        { reasonCode: 'approved', timezone: timezone.trim() || 'UTC' },
                        keyFor(['approve', d.id, timezone]),
                      ),
                    'Contract offered.',
                  )
                }
              >
                Offer a contract (after all 4 checks)
              </Button>
            )}

            {askingInfo ? (
              <div className="app-group">
                <TextArea
                  label="Question for the applicant"
                  value={infoNote}
                  onChange={setInfoNote}
                />
                <div className="row">
                  <Button
                    variant="primary"
                    disabled={busy}
                    onClick={() =>
                      void runAction(
                        async () => {
                          const res = await api.requestFranchiseInfo(
                            viewer,
                            d.id,
                            infoNote,
                            keyFor(['info', d.id, infoNote]),
                          );
                          setAskingInfo(false);
                          setInfoNote('');
                          return res;
                        },
                        'Information request sent.',
                      )
                    }
                  >
                    Send request
                  </Button>
                  <Button onClick={() => setAskingInfo(false)}>Cancel</Button>
                </div>
              </div>
            ) : null}

            <div className="screen-actions">
              <Button
                disabled={busy || (d.status !== 'submitted' && d.status !== 'due_diligence')}
                onClick={() => {
                  setDeclining(false);
                  setAskingInfo(true);
                }}
              >
                Ask for information
              </Button>
              {mayReject ? (
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() =>
                    declining
                      ? void runAction(
                          () =>
                            api.rejectFranchiseApplication(
                              viewer,
                              d.id,
                              { reasonCode: rejectReason },
                              keyFor(['reject', d.id, rejectReason]),
                            ),
                          'Application declined.',
                        )
                      : setDeclining(true)
                  }
                >
                  Decline
                </Button>
              ) : null}
            </div>
            <After>
              A contract is offered only after every check passes, by an HQ decider who did not open
              or record the checks; two HQ approvers sign the agreement.
            </After>
          </Panel>
        );
      }}
    </HqQueryState>
  );
}

/**
 * Franchise applications (task 19), laid out as 07-franchise-and-hq page 07: the applicants,
 * their due-diligence checks and the decision. The server enforces separation of duties.
 */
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
              side={chosen ? <ApplicationPanel key={chosen.id} row={chosen} /> : null}
            />
          );
        }}
      </HqQueryState>
    </>
  );
}
