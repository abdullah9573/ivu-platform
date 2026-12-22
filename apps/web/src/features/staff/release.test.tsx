import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TestRouter } from '@/test-utils/test-router';
import { AuthProvider } from '@/features/auth/AuthContext';
import { resetMockStore } from '@/mocks/server';
import { signInAs } from '@/test-utils/session';
import { ReleasePage } from './ReleasePage';

function setup(personId: string) {
  signInAs('staff', { personId });
  render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter
          initial="/staff/release"
          routes={[{ pattern: '/staff/release', element: <ReleasePage /> }]}
        />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

describe('results release (05-registry-and-exam-board page 01)', () => {
  beforeEach(() => resetMockStore());
  it('LMS-EXAM-06 HEF-09: lets a second person release a moderated set', async () => {
    setup('p-staff');
    await userEvent.click(await screen.findByRole('button', { name: 'Release to 214 students' }));
    expect(await screen.findByText('Results released to 214 students.')).toBeInTheDocument();
    // The banner stays with the set just released, never beside another set's release button.
    expect(screen.queryByRole('button', { name: /^Release to/ })).not.toBeInTheDocument();
  });

  it('HEF-09: does not let the person who moderated a set release it', async () => {
    setup('sample-person-reviewer');
    expect(
      await screen.findByText(/You moderated or decided marks in these results/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Release to 214 students' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Release results' })).not.toBeInTheDocument();
  });

  it('HEF-09: does not let a person who decided a mark in the set release it', async () => {
    setup('sample-person-marker');
    expect(
      await screen.findByText(/You moderated or decided marks in these results/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Release to 214 students' })).toBeDisabled();
  });

  it('LMS-EXAM-06: never offers release for a set whose moderation failed', async () => {
    setup('p-staff');
    await userEvent.click(await screen.findByRole('button', { name: 'Sample Course 103 · Essay' }));
    expect(screen.queryByRole('button', { name: /Release to/ })).not.toBeInTheDocument();
  });
});
