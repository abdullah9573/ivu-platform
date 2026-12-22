import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { TestRouter } from '@/test-utils/test-router';
import { screenPrimaryButtons } from '@/test-utils/designRules';
import { AuthProvider } from '@/features/auth/AuthContext';
import type { PortalId } from '@/features/auth/permissions';
import { resetMockStore } from '@/mocks/server';
import { signInAs } from '@/test-utils/session';
import { PublicLayout } from '@/layouts/PublicLayout';
import { PublicHelpPage } from '@/features/public/PublicPages';
import { HomePage } from '@/features/public/HomePage';
import { StudentHome, TutorPage } from '@/features/student/StudentPages';
import { CourseDetailPage } from '@/features/student/CourseDetailPage';
import { LessonPage } from '@/features/student/LessonPage';
import { TimetablePage } from '@/features/student/TimetablePage';
import { ExamPage } from '@/features/classroom/ExamPage';
import { ReleasePage } from '@/features/staff/ReleasePage';
import { ModerationQueuePage } from '@/features/staff/ModerationQueuePage';
import { FranchiseDashboardPage } from '@/features/franchise/DashboardPage';
import { HqHome, StaffHome } from '@/features/portals/PortalPages';

function show(
  portal: PortalId,
  path: string,
  pattern: string,
  element: ReactNode,
  personId = 'p-test',
) {
  signInAs(portal, { personId });
  return render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter initial={path} routes={[{ pattern, element }]} />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

/** The Up next block comes before every other group of the screen (Design principle 1). */
async function expectUpNextFirst() {
  const next = await screen.findByRole('region', { name: 'Up next' });
  const groups = [...document.querySelectorAll('section, aside')];
  expect(groups[0]).toBe(next);
}

describe('screenPrimaryButtons', () => {
  it('counts primary buttons on the screen and leaves out those inside a dialog', () => {
    render(
      <>
        <button type="button" className="ivu-btn ivu-btn-primary">
          Send decision
        </button>
        <dialog>
          <button type="button" className="ivu-btn ivu-btn-primary">
            Confirm in the dialog
          </button>
        </dialog>
        <button type="button" className="ivu-btn">
          Cancel
        </button>
      </>,
    );
    expect(screenPrimaryButtons().map((b) => b.textContent)).toEqual(['Send decision']);
  });
});

describe('one primary button per screen (Design principle 1)', () => {
  beforeEach(() => {
    resetMockStore();
    localStorage.clear();
  });

  it('results release: rows have secondary buttons, one primary releases the chosen set', async () => {
    show('staff', '/staff/release', '/staff/release', <ReleasePage />, 'p-staff');
    const row = await screen.findByRole('button', { name: 'Release results' });
    expect(row).not.toHaveClass('ivu-btn-primary');
    expect(screenPrimaryButtons().map((b) => b.textContent)).toEqual(['Release to 214 students']);
  });

  it('course page: lesson and assignment rows have no primary button', async () => {
    show('student', '/app/courses/cs201', '/app/courses/:id', <CourseDetailPage />);
    for (const link of await screen.findAllByRole('link', { name: 'Resume lesson' }))
      expect(link).not.toHaveClass('ivu-btn-primary');
    expect(screenPrimaryButtons().length).toBeLessThanOrEqual(1);
    await userEvent.click(screen.getByRole('tab', { name: 'Assignments' }));
    await screen.findAllByRole('button', { name: 'Submit my work' });
    expect(screenPrimaryButtons().length).toBeLessThanOrEqual(1);
  });

  it('lesson page: one primary button', async () => {
    show(
      'student',
      '/app/courses/cs201/lessons/l3',
      '/app/courses/:id/lessons/:lessonId',
      <LessonPage />,
    );
    await screen.findByRole('button', { name: 'Mark as done' });
    expect(screenPrimaryButtons()).toHaveLength(1);
  });

  it('exam: one primary button at a time', async () => {
    show('student', '/exam/cs210-quiz4', '/exam/:id', <ExamPage />);
    await screen.findByRole('button', { name: 'Next question' });
    expect(screenPrimaryButtons()).toHaveLength(1);
  });

  it('public home when signed in: the header button is secondary', async () => {
    show(
      'student',
      '/',
      '/',
      <PublicLayout>
        <HomePage />
      </PublicLayout>,
    );
    const portal = await screen.findByRole('link', { name: 'Go to my portal' });
    expect(portal).not.toHaveClass('ivu-btn-primary');
    expect(screenPrimaryButtons().map((b) => b.textContent)).toEqual(['Explore programmes']);
  });

  it('public header: a Help link that opens the public help page', async () => {
    show(
      'student',
      '/help',
      '/help',
      <PublicLayout>
        <PublicHelpPage />
      </PublicLayout>,
    );
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav).getByRole('link', { name: 'Help' })).toHaveAttribute('href', '/help');
    expect(await screen.findByRole('heading', { level: 1, name: 'Help' })).toBeInTheDocument();
  });
});

describe('Up next comes first on home screens (Design principle 1)', () => {
  beforeEach(() => resetMockStore());

  it('student home in the pilot: the next fee is the one job', async () => {
    // The invoices belong to the preview student; anyone else gets 404 (CMS-SIS-01).
    show('student', '/app', '/app', <StudentHome laterPhase={false} />, 'p-student');
    await expectUpNextFirst();
    expect(screen.getByRole('region', { name: 'Up next' })).toHaveTextContent(/^Up nextPay PKR /);
    expect(screenPrimaryButtons().length).toBeLessThanOrEqual(1);
  });

  it('student home with sample data: the Today list of the design is the up-next block', async () => {
    show('student', '/app', '/app', <StudentHome laterPhase />);
    // 03-student-portal page 01 names the first block "Today" (on a phone, "Up next").
    const today = await screen.findByRole('region', { name: /^Today/ });
    expect([...document.querySelectorAll('section, aside')][0]).toBe(today);
    expect(screenPrimaryButtons().length).toBeLessThanOrEqual(1);
  });

  it('staff, franchise and headquarters homes', async () => {
    // Each home on its own path: the franchise dashboard reads the tenant of the portal it is in.
    for (const [portal, path, ui] of [
      ['staff', '/staff', <StaffHome key="s" laterPhase />],
      ['franchise', '/franchise', <FranchiseDashboardPage key="f" laterPhase={false} />],
    ] as const) {
      const { unmount } = show(portal, path, path, ui);
      await expectUpNextFirst();
      expect(screenPrimaryButtons().length).toBeLessThanOrEqual(1);
      unmount();
    }
  });
});

describe('headquarters network overview (07-franchise-and-hq page 02)', () => {
  beforeEach(() => resetMockStore());

  // The owner's screen design of this page opens with the title and its figures, not an Up next
  // block, and the screen designs are the source of truth for layout (decision log 2026-12-21).
  it('has no primary button and shows the network figures first', async () => {
    show('hq', '/hq', '/hq', <HqHome laterPhase={false} />);
    expect(await screen.findByRole('heading', { name: 'Network overview' })).toBeInTheDocument();
    expect(await screen.findByRole('group', { name: 'Network figures' })).toBeInTheDocument();
    expect(screenPrimaryButtons()).toHaveLength(0);
  });
});

describe('AI is always labelled (Design principle 7)', () => {
  beforeEach(() => resetMockStore());

  it('moderation queue: every AI mark carries the AI badge', async () => {
    show('staff', '/staff/moderation', '/staff/moderation', <ModerationQueuePage />, 'p-staff');
    const table = await screen.findByRole('table', { name: 'Moderation queue' });
    const col = within(table)
      .getAllByRole('columnheader')
      .findIndex((h) => h.textContent === 'AI mark');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const cell = row.children[col] as HTMLElement;
      expect(cell.querySelector('.ivu-chip-ai')).not.toBeNull();
    }
  });

  it('AI tutor: the answer is on ai-soft with the AI badge', async () => {
    show('student', '/app/tutor', '/app/tutor', <TutorPage />);
    await userEvent.click(screen.getByRole('button', { name: 'Ask the tutor' }));
    const answer = screen.getByRole('group', { name: 'Answer from the AI tutor' });
    expect(answer).toHaveClass('ai-answer');
    expect(answer.querySelector('.ivu-chip-ai')).not.toBeNull();
  });

  it('student home: the AI professor of each course carries the AI badge', async () => {
    show('student', '/app', '/app', <StudentHome laterPhase />);
    const courses = (await screen.findByRole('heading', { name: 'My courses' })).closest(
      'section',
    ) as HTMLElement;
    const rows = await within(courses).findAllByRole('listitem');
    const badges = courses.querySelectorAll('li .ivu-chip-ai');
    expect(badges.length).toBe(rows.length);
  });
});

describe('status colours only for status', () => {
  it('timetable: event kinds are neutral words, never red for an exam', async () => {
    show('student', '/app/timetable', '/app/timetable', <TimetablePage />);
    const exam = await screen.findAllByText('Exam');
    expect(exam.length).toBeGreaterThan(0);
    expect(document.querySelector('.ivu-chip-danger')).toBeNull();
    // Days are short, as the Design's date rule: "Thu 18 Dec".
    for (const h of screen.getAllByRole('heading', { level: 2 }))
      expect(h.textContent).toMatch(/^[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}$/);
  });
});
