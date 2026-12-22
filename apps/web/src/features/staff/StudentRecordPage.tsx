'use client';

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button, DataTable, EmptyState, StatTile, StatusChip, Tabs } from '@/design-system';
import { initialsOf } from '@/features/auth/identity';
import { useViewer } from '@/features/auth/useViewer';
import { showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { LOCKED_NOTE } from '@/features/later-phase/LaterPhaseMode';
import { NotFoundPage } from '@/features/not-found/NotFoundPage';
import { After, Columns, Note, PageHead, SectionHead, StatRow } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { QueryState } from '@/lib/QueryState';
import { useParams } from '@/lib/router';
import type { RecordCourse } from './model';

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'history', label: 'Academic history' },
  { id: 'documents', label: 'Documents' },
  { id: 'changes', label: 'Change history' },
];

/** The common tasks of the design; each comes with a later task, so each is locked here. */
const TASKS = [
  // TODO(M1-58): enrolment letters (task 58).
  'Create an enrolment letter',
  'Issue an official transcript',
  'Record leave or deferral',
  // TODO(M1-30): moving a student to another centre is the transfer of task 30.
  'Move to another centre',
];

// TODO(M1-67): switch to the contract when task 67 lands (the student record and accommodations).
/**
 * A student's record, laid out as 06-staff-portal page 04 (CMS-SIS-01, CMS-SIS-05, CMS-SIS-06):
 * who the student is, four figures, this semester's enrolment and the common tasks. The record
 * belongs to HQ; a 404 (also the answer outside the caller's scope) shows "not found". Exam
 * adjustments show only that they exist, never the medical reasons.
 */
export function StudentRecordPage({ laterPhase = showLaterPhaseData() }: { laterPhase?: boolean }) {
  const { id = '' } = useParams();
  const viewer = useViewer();
  const [tab, setTab] = useState('overview');
  const q = useQuery({
    queryKey: ['student-record', id, viewer.tenantId],
    queryFn: () => api.studentRecord(viewer, id),
    enabled: Boolean(id),
    retry: false,
  });
  // A malformed ID (refused before any call, 400) reads like any record outside the scope.
  if (q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 400))
    return <NotFoundPage />;
  return (
    <QueryState q={q}>
      {(r) => (
        <>
          <PageHead
            lead={<span className="screen-avatar">{initialsOf(r.name)}</span>}
            title={r.name}
            meta={[r.number, r.programme, r.cohort, r.curriculum, `${r.centre}`].join(' · ')}
            aside={
              <span className="row" style={{ gap: 'var(--space-3)' }}>
                {/* Standing and the GPA need grades, which come after the pilot: mock mode only. */}
                {laterPhase ? (
                  <StatusChip tone={r.standing === 'Good standing' ? 'success' : 'warning'}>
                    {r.standing}
                  </StatusChip>
                ) : null}
                {r.adjustments ? (
                  <StatusChip tone="neutral">Exam adjustments on file</StatusChip>
                ) : null}
              </span>
            }
          />
          <Tabs label="Record sections" tabs={TABS} current={tab} onChange={setTab} />
          {tab !== 'overview' ? (
            <EmptyState title="This section is coming" text="Use the overview for now." />
          ) : (
            <>
              <StatRow label="Record figures">
                {laterPhase ? (
                  <StatTile label="Cumulative GPA" value={(r.gpaX100 / 100).toFixed(2)} />
                ) : null}
                <StatTile
                  label="Credits earned"
                  value={`${r.creditsEarned} of ${r.creditsTotal}`}
                />
                <StatTile label="Fees" value={r.fees} />
                <StatTile label="Expected graduation" value={r.expectedGraduation} />
              </StatRow>
              <Columns
                main={
                  <section className="app-group" aria-label={`${r.semester} enrolment`}>
                    <SectionHead title={`${r.semester} enrolment`} />
                    <DataTable<RecordCourse & Record<string, unknown>>
                      caption={`${r.semester} enrolment`}
                      rows={r.courses as (RecordCourse & Record<string, unknown>)[]}
                      columns={[
                        {
                          key: 'title',
                          label: 'Course',
                          render: (c) => <strong>{c.title}</strong>,
                        },
                        { key: 'code', label: 'Code' },
                        { key: 'credits', label: 'Credits', align: 'right' },
                        { key: 'status', label: 'Status' },
                      ]}
                    />
                    <Note>
                      You can see that adjustments exist, but not the medical reasons. Only student
                      support can see those. Your view of this record is logged.
                    </Note>
                  </section>
                }
                side={
                  <section className="app-group" aria-label="Common tasks">
                    <SectionHead title="Common tasks" />
                    {TASKS.map((t) => (
                      <Button key={t} disabled>
                        {t}
                      </Button>
                    ))}
                    <After>
                      Transcripts and centre moves need a second approval before they are final.{' '}
                      {LOCKED_NOTE}
                    </After>
                  </section>
                }
              />
            </>
          )}
        </>
      )}
    </QueryState>
  );
}
