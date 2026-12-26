'use client';

import { useQuery } from '@tanstack/react-query';
import { Button, DataTable, EmptyState, StatTile, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { LOCKED_NOTE } from '@/features/later-phase/LaterPhaseMode';
import { NotFoundPage } from '@/features/not-found/NotFoundPage';
import { After, Columns, Note, PageHead, SectionHead, StatRow } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useParams } from '@/lib/router';
import { recordViewOf, type RecordCourseRow, type StaffRecordView } from './record-view';

/** The code that reads accommodations; without it the section is left out, never guessed. */
const ACCOMMODATIONS = 'sis.accommodation.read';

/** The common tasks of the design; each comes with a later task, so each is locked here. */
const TASKS = [
  // TODO(M1-58): enrolment letters (task 58).
  'Create an enrolment letter',
  'Issue an official transcript',
  'Record leave or deferral',
  // TODO(M1-30): moving a student to another centre is the transfer of task 30.
  'Move to another centre',
];

/** Loads the three real reads in parallel; accommodations only with their own code. */
function useStaffRecord(id: string) {
  const viewer = useViewer();
  const mayReadAccommodations = viewer.permissions.includes(ACCOMMODATIONS);
  return useQuery({
    queryKey: ['student-record', id, viewer.tenantId, mayReadAccommodations],
    queryFn: async () => {
      // A failed accommodation read (its key store may be down) never hides the history.
      const [history, registration, accommodations] = await Promise.all([
        api.studentHistory(viewer, id),
        api.studentRegistration(viewer, id),
        mayReadAccommodations
          ? api.studentAccommodations(viewer, id).then(
              (a) => a.accommodations,
              () => 'unavailable' as const,
            )
          : Promise.resolve(null),
      ]);
      return recordViewOf(history, registration, accommodations);
    },
    enabled: Boolean(id),
    retry: false,
    // Each read is audited and decrypts special-category data (D15): one visit is one read.
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
}

/**
 * A student's record, laid out as 06-staff-portal page 04 (CMS-SIS-01, NFR-06), from the real
 * academic history, registration and accommodation reads (task 67). The record
 * belongs to HQ; a 404 (also the answer outside the caller's scope) shows "not found". The API
 * gives no name here, so the student number heads the page. Accommodations show with their
 * instructions, which the registrar may read (owner decision 2026-12-21); the API audits each
 * read (D15). They never carry a reason or diagnosis. No grades, GPA or standing (Phase 3).
 */
export function StudentRecordPage() {
  const { id = '' } = useParams();
  const q = useStaffRecord(id);
  // A malformed ID (refused before any call, 400) reads like any record outside the scope.
  if (q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 400))
    return <NotFoundPage />;
  return (
    <QueryState q={q}>
      {(r) => (
        <>
          <PageHead
            title={`Student ${r.studentNumber}`}
            meta={
              r.program
                ? [
                    r.program.name,
                    `${r.program.code} v${r.program.version}`,
                    r.program.cohort,
                  ].join(' · ')
                : 'No programme yet'
            }
            aside={
              r.program ? (
                <StatusChip tone={r.program.status === 'Active' ? 'success' : 'neutral'}>
                  {r.program.status}
                </StatusChip>
              ) : null
            }
          />
          <StatRow label="Record figures">
            <StatTile label="Courses enrolled now" value={String(r.enrolledNow)} />
            <StatTile label="Course attempts" value={String(r.courses.length)} />
            <StatTile label="External credits" value={String(r.externalCredits)} />
            <StatTile label="Open holds" value={String(r.openHolds.length)} />
          </StatRow>
          <Columns main={<CoursesSection rows={r.courses} />} side={<SidePanel r={r} />} />
        </>
      )}
    </QueryState>
  );
}

/** Every course attempt, newest first. */
function CoursesSection({ rows }: { rows: RecordCourseRow[] }) {
  return (
    <section className="app-group" aria-label="Course attempts">
      <SectionHead title="Course attempts" />
      {rows.length === 0 ? (
        <EmptyState title="No courses yet" text="Course enrolments appear here." />
      ) : (
        <DataTable<RecordCourseRow & Record<string, unknown>>
          caption="Course attempts"
          rows={rows as (RecordCourseRow & Record<string, unknown>)[]}
          columns={[
            { key: 'title', label: 'Course', render: (c) => <strong>{c.title}</strong> },
            { key: 'code', label: 'Code' },
            { key: 'session', label: 'Session' },
            { key: 'attempt', label: 'Attempt' },
            { key: 'status', label: 'Status' },
          ]}
        />
      )}
      <Note>Your view of this record is logged.</Note>
    </section>
  );
}

/** Open holds, accommodations in force (labels only) and the locked common tasks. */
function SidePanel({ r }: { r: StaffRecordView }) {
  return (
    <>
      <section className="app-group" aria-label="Open holds">
        <SectionHead title="Open holds" />
        {r.openHolds.length === 0 ? (
          <p className="muted">No open holds.</p>
        ) : (
          <ul className="screen-attention">
            {r.openHolds.map((h) => (
              <li key={h.id}>
                <strong>{h.label}</strong>
                <span className="muted">
                  Since {formatDate(h.placedAt)}
                  {h.withholds ? ' · withholds the official transcript or award' : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {r.accommodations === 'unavailable' ? (
        <section className="app-group" aria-label="Exam adjustments">
          <SectionHead title="Exam adjustments" />
          <p className="muted">The adjustments could not be read. Try again later.</p>
        </section>
      ) : r.accommodations ? (
        <section className="app-group" aria-label="Exam adjustments">
          <SectionHead title="Exam adjustments" />
          {r.accommodations.length === 0 ? (
            <p className="muted">None in force.</p>
          ) : (
            <ul className="screen-attention">
              {r.accommodations.map((a) => (
                <li key={a.id}>
                  <strong>{a.label}</strong>
                  {a.extraTimeBp ? (
                    <span className="muted">Extra time {a.extraTimeBp / 100}%</span>
                  ) : null}
                  {a.details ? <span>{a.details}</span> : null}
                  {a.detailsErased ? (
                    <span className="muted">The instructions were erased.</span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          <Note>
            Instructions only; a reason or diagnosis is never recorded here. Your view is logged.
          </Note>
        </section>
      ) : null}
      <section className="app-group" aria-label="Common tasks">
        <SectionHead title="Common tasks" />
        {TASKS.map((t) => (
          <Button key={t} disabled>
            {t}
          </Button>
        ))}
        <After>
          Transcripts and centre moves need a second approval before they are final. {LOCKED_NOTE}
        </After>
      </section>
    </>
  );
}
