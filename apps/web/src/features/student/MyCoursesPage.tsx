'use client';

import type { CourseEnrollment } from '@ivu/contracts';
import { useState } from 'react';
import { Banner, Button, DataTable, Dialog, Select, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';
import { QueryState } from '@/lib/QueryState';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { useMyRegistration, useRefresh } from './help/queries';

type Row = CourseEnrollment & Record<string, unknown>;

const STATUS: Record<CourseEnrollment['status'], [string, 'success' | 'neutral' | 'info']> = {
  enrolled: ['Enrolled', 'success'],
  dropped: ['Dropped', 'neutral'],
  withdrawn: ['Withdrawn', 'neutral'],
  deferred: ['Deferred', 'info'],
  completed: ['Completed', 'success'],
};

/**
 * Enrolment (screen plan STU-05; CMS-SIS-03; owner decision 2026-12-24, task 29b): the student's
 * own courses from `GET /v1/students/me/registration`, with drop and withdraw for a student who
 * holds `sis.enrolment.change_own`. The server decides which the date allows and refuses the
 * other. Adding a course needs the list of offerings open to the student, which no route serves
 * yet, so the page says so.
 */
export function MyCoursesPage() {
  const q = useMyRegistration();
  const viewer = useViewer();
  const mayChange = viewer.permissions.includes('sis.enrolment.change_own');
  const [chosen, setChosen] = useState<CourseEnrollment | null>(null);
  return (
    <>
      <h1>Enrolment</h1>
      <Banner tone="info" title="Adding a course is coming.">
        Your programme team adds your courses for now. You can drop or withdraw from a course here.
      </Banner>
      <QueryState q={q}>
        {(r) =>
          r.courseEnrollments.length === 0 ? (
            <p className="muted">You have no courses yet.</p>
          ) : (
            <DataTable<Row>
              caption="Your courses"
              rows={r.courseEnrollments as Row[]}
              columns={[
                {
                  key: 'courseTitle',
                  label: 'Course',
                  render: (c) => <strong>{c.courseTitle}</strong>,
                },
                { key: 'courseCode', label: 'Code' },
                { key: 'sessionName', label: 'Session' },
                {
                  key: 'status',
                  label: 'Status',
                  render: (c) => {
                    const [label, tone] = STATUS[c.status];
                    return <StatusChip tone={tone}>{label}</StatusChip>;
                  },
                },
                {
                  key: 'id',
                  label: 'Change',
                  render: (c) =>
                    mayChange && c.status === 'enrolled' ? (
                      <Button onClick={() => setChosen(c)} aria-label={`Leave ${c.courseTitle}`}>
                        Leave
                      </Button>
                    ) : null,
                },
              ]}
            />
          )
        }
      </QueryState>
      {chosen ? <LeaveDialog course={chosen} close={() => setChosen(null)} /> : null}
    </>
  );
}

/** Drop or withdraw one course; the server answers which one the date allows. */
function LeaveDialog({ course, close }: { course: CourseEnrollment; close: () => void }) {
  const viewer = useViewer();
  const refresh = useRefresh();
  const keyFor = useIdempotencyKey();
  const [step, setStep] = useState<'drop' | 'withdrawal'>('drop');
  const [error, setError] = useState('');
  const send = async () => {
    setError('');
    try {
      await api.changeMyCourse(viewer, course.id, step, keyFor([course.id, step]));
      await refresh('registration-courses');
      close();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not change this course. Try again.');
    }
  };
  return (
    <Dialog open title={`Leave ${course.courseTitle}`} onClose={close}>
      <Select
        label="How do you leave it?"
        options={[
          {
            value: 'drop',
            label: 'Drop it (before the drop deadline; it never counts as an attempt)',
          },
          { value: 'withdrawal', label: 'Withdraw (after the drop deadline; your record shows W)' },
        ]}
        value={step}
        onChange={(v) => setStep(v as 'drop' | 'withdrawal')}
      />
      {error ? (
        <Banner tone="danger" title="The course did not change.">
          {error}
        </Banner>
      ) : null}
      <div className="row">
        <Button onClick={close}>Keep the course</Button>
        <Button variant="primary" onClick={() => void send()}>
          {step === 'drop' ? 'Drop the course' : 'Withdraw from the course'}
        </Button>
      </div>
    </Dialog>
  );
}
