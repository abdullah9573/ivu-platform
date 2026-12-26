import type { AcademicHistory, StudentRegistration } from '@ivu/contracts';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FindStudentPage } from './FindStudentPage';
import { recordViewOf } from './record-view';

const push = vi.fn();
vi.mock('next/navigation', async (orig) => ({
  ...(await orig<typeof import('next/navigation')>()),
  useRouter: () => ({ push }),
}));

const history = {
  studentId: '00000000-0000-4000-8000-000000000501',
  studentNumber: 'S000000501',
  programs: [],
  courses: [],
  externalCredits: [],
} satisfies AcademicHistory;

const hold = (id: string, releasedAt: string | null) => ({
  id,
  holdType: 'manual' as never,
  label: `Example hold ${id}`,
  withholdsOfficialTranscript: true,
  withholdsAward: false,
  reasonCode: 'other' as never,
  placedAt: '2026-10-01T09:00:00.000Z',
  releasedAt,
  releaseReasonCode: null,
});

describe('student records (CMS-SIS-01)', () => {
  it('opens a record only for a well-formed student ID', async () => {
    render(<FindStudentPage />);
    await userEvent.type(screen.getByLabelText('Student ID'), 'not-an-id');
    await userEvent.click(screen.getByRole('button', { name: 'Open the record' }));
    expect(screen.getByText(/Enter a student ID/)).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
    await userEvent.clear(screen.getByLabelText('Student ID'));
    await userEvent.type(screen.getByLabelText('Student ID'), history.studentId.toUpperCase());
    await userEvent.click(screen.getByRole('button', { name: 'Open the record' }));
    expect(push).toHaveBeenCalledWith(`/staff/records/${history.studentId}`);
  });

  it('keeps open holds only and accommodations in force, with their instructions', () => {
    const registration = {
      studentId: history.studentId,
      studentNumber: history.studentNumber,
      courseEnrollments: [],
      waitlistEntries: [],
      overrides: [],
      externalCredits: [],
      holds: [hold('h1', null), hold('h2', '2026-11-01T09:00:00.000Z')],
    } as StudentRegistration;
    const base = {
      accommodationType: 'extra_time',
      label: 'Extra time',
      extraTimeBp: 2500,
      details: 'Example instruction',
      validFrom: '2026-09-01T09:00:00.000Z',
      replacesId: null,
      endReason: null,
      detailsErased: false,
    };
    const view = recordViewOf(
      history,
      registration,
      [
        { ...base, id: 'a1', validTo: null, endedAt: null },
        { ...base, id: 'a2', validTo: '2026-10-01T00:00:00.000Z', endedAt: null },
        { ...base, id: 'a3', validTo: null, endedAt: '2026-10-02T00:00:00.000Z' },
        { ...base, id: 'a4', validTo: null, endedAt: null, validFrom: '2027-01-10T00:00:00.000Z' },
      ],
      Date.parse('2026-12-01T00:00:00.000Z'),
    );
    expect(view.openHolds.map((h) => h.id)).toEqual(['h1']);
    expect(view.accommodations).toEqual([
      {
        id: 'a1',
        label: 'Extra time',
        extraTimeBp: 2500,
        details: 'Example instruction',
        detailsErased: false,
      },
    ]);
    expect(view.program).toBeNull();
  });

  it('keeps the erased flag so the page can say the instructions were erased', () => {
    const registration = { holds: [] } as unknown as StudentRegistration;
    const view = recordViewOf(
      history,
      registration,
      [
        {
          id: 'a1',
          accommodationType: 'extra_time',
          label: 'Extra time',
          extraTimeBp: null,
          details: null,
          validFrom: '2026-09-01T09:00:00.000Z',
          validTo: null,
          replacesId: null,
          endedAt: null,
          endReason: null,
          detailsErased: true,
        },
      ],
      Date.parse('2026-12-01T00:00:00.000Z'),
    );
    expect(view.accommodations).toEqual([
      { id: 'a1', label: 'Extra time', extraTimeBp: null, details: null, detailsErased: true },
    ]);
  });

  it('leaves accommodations unknown (null) when not read, and says when the read failed', () => {
    const registration = { holds: [] } as unknown as StudentRegistration;
    expect(recordViewOf(history, registration, null).accommodations).toBeNull();
    expect(recordViewOf(history, registration, 'unavailable').accommodations).toBe('unavailable');
  });

  it('shows the newest programme and the newest course attempt first', () => {
    const program = (id: string, name: string) => ({
      programEnrollmentId: id,
      status: 'active' as const,
      startedOn: '2026-09-01',
      completedOn: null,
      program: { programVersionId: id, code: 'EX', name, versionNo: 1 },
      cohort: { intakeId: id, sessionName: 'Example Autumn' },
      admission: null,
    });
    const course = (id: string, title: string) => ({
      courseEnrollmentId: id,
      programEnrollmentId: 'p2',
      courseCode: id,
      courseTitle: title,
      sessionName: 'Example Autumn',
      attemptNo: 1,
      repeatCode: 'first' as const,
      status: 'enrolled' as const,
      enrolledAt: '2026-09-01T09:00:00.000Z',
      endedAt: null,
    });
    const view = recordViewOf(
      {
        ...history,
        programs: [program('p1', 'Example Old'), program('p2', 'Example New')],
        courses: [course('c1', 'Example First'), course('c2', 'Example Second')],
      },
      { holds: [] } as unknown as StudentRegistration,
      null,
    );
    expect(view.program?.name).toBe('Example New');
    expect(view.courses.map((c) => c.title)).toEqual(['Example Second', 'Example First']);
    expect(view.enrolledNow).toBe(2);
  });
});
