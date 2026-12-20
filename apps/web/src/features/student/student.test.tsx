import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TestRouter } from '@/test-utils/test-router';
import { AuthProvider } from '@/features/auth/AuthContext';
import { signInAs } from '@/test-utils/session';
import { CourseDetailPage } from './CourseDetailPage';
import { TimetablePage } from './TimetablePage';

function wrap(ui: React.ReactNode, path: string, route: string) {
  signInAs('student', { personId: 'p-student' });
  render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter initial={path} routes={[{ pattern: route, element: ui }]} />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

describe('student pages', () => {
  it('hands in work: asks for a file, then confirms with a receipt', async () => {
    wrap(<CourseDetailPage />, '/app/courses/cs201', '/app/courses/:id');
    await userEvent.click(await screen.findByRole('tab', { name: 'Assignments' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Submit my work' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Submit my work' }));
    expect(
      await within(dialog).findByText('Add the file you want to hand in.'),
    ).toBeInTheDocument();
    await userEvent.upload(
      within(dialog).getByLabelText('Your file'),
      new File(['x'], 'report.pdf'),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Submit my work' }));
    expect(await within(dialog).findByText('We have your work.')).toBeInTheDocument();
  });

  it('shows the timetable grouped by day with the time zone stated', async () => {
    wrap(<TimetablePage />, '/app/timetable', '/app/timetable');
    expect(await screen.findByText(/All times are in your time zone/)).toBeInTheDocument();
    expect(await screen.findByText('Databases quiz 4 (45 minutes)')).toBeInTheDocument();
  });
});
