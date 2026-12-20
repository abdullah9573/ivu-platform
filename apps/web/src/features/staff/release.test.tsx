import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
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

describe('grade release', () => {
  beforeEach(() => resetMockStore());
  it('LMS-EXAM-06 HEF-09: lets a second person release a decided grade', async () => {
    setup('p-staff');
    await userEvent.click(await screen.findByRole('button', { name: 'Release grade' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Release grade' }));
    expect(await screen.findByText('Nothing is waiting for release')).toBeInTheDocument();
  });

  it('HEF-09: does not offer release to the person who made the decision', async () => {
    setup('p-reviewer');
    expect(await screen.findByText('You decided this one')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Release grade' })).not.toBeInTheDocument();
  });
});
