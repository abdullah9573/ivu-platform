import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AuthProvider } from '@/features/auth/AuthContext';
import { ToastProvider } from '@/design-system';
import { resetMockStore } from '@/mocks/server';
import { TestRouter } from '@/test-utils/test-router';
import { signInAs } from '@/test-utils/session';
import { AppealDetailPage } from './AppealDetailPage';

function setup(personId: string) {
  signInAs('staff', { personId });
  render(
    <AuthProvider>
      <ToastProvider>
        <QueryClientProvider client={new QueryClient()}>
          <TestRouter
            initial="/staff/appeals/ap1"
            routes={[{ pattern: '/staff/appeals/:id', element: <AppealDetailPage /> }]}
          />
        </QueryClientProvider>
      </ToastProvider>
    </AuthProvider>,
  );
}

describe('appeal decision', () => {
  beforeEach(() => resetMockStore());

  it('LMS-EXAM-07: asks for an outcome and a reason before anything can be sent', async () => {
    setup('p-other');
    await userEvent.click(await screen.findByRole('button', { name: 'Review decision' }));
    expect(screen.getByText('Choose an outcome.')).toBeInTheDocument();
    expect(screen.getByText(/at least a sentence/)).toBeInTheDocument();
  });

  it('LMS-EXAM-07: lets a different reviewer decide, after a confirmation', async () => {
    setup('p-other');
    await userEvent.click(await screen.findByLabelText(/Uphold the appeal/));
    await userEvent.type(
      screen.getByLabelText(/Reason, shown/),
      'Chaining was taught in lesson 4, so it is correct.',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Review decision' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send decision' }));
    expect(await screen.findByText('Decided: Upheld')).toBeInTheDocument();
  });

  it('HEF-09: does not let the person who marked the work decide the appeal', async () => {
    setup('p-marker-1');
    expect(await screen.findByText('You marked this work.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review decision' })).not.toBeInTheDocument();
  });
});
