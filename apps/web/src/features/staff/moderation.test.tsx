import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TestRouter } from '@/test-utils/test-router';
import { AuthProvider } from '@/features/auth/AuthContext';
import { resetMockStore } from '@/mocks/server';
import { signInAs } from '@/test-utils/session';
import { ModerationDetailPage } from './ModerationDetailPage';

function setup(personId = 'p-staff') {
  signInAs('staff', { personId });
  render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter
          initial="/staff/moderation/m1"
          routes={[{ pattern: '/staff/moderation/:id', element: <ModerationDetailPage /> }]}
        />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

describe('moderation detail', () => {
  beforeEach(() => resetMockStore());
  it('AI-ASSESS-05: adds the total in code and updates it when a mark changes', async () => {
    setup();
    expect(await screen.findByText('Hash table lab report')).toBeInTheDocument();
    const marks = screen.getAllByLabelText('Your mark') as HTMLInputElement[];
    const second = marks[1] as HTMLInputElement;
    await userEvent.clear(second);
    await userEvent.type(second, '5');
    expect(screen.getByText('17', { selector: '.stat-big' })).toBeInTheDocument();
  });

  it('AI-ASSESS-07: asks for a reason before a changed mark can be sent', async () => {
    setup();
    await screen.findByText('Hash table lab report');
    const marks = screen.getAllByLabelText('Your mark') as HTMLInputElement[];
    const second = marks[1] as HTMLInputElement;
    await userEvent.clear(second);
    await userEvent.type(second, '5');
    await userEvent.click(screen.getByLabelText('Change the marks'));
    await userEvent.click(screen.getByRole('button', { name: 'Send decision' }));
    expect(await screen.findByText(/Write a short reason/)).toBeInTheDocument();
  });

  it('LMS-EXAM-06: saves a confirmation and says a second person releases the grade', async () => {
    setup();
    await screen.findByText('Hash table lab report');
    await userEvent.click(screen.getByLabelText('Confirm the AI marks'));
    await userEvent.click(screen.getByRole('button', { name: 'Send decision' }));
    expect(await screen.findByText('Decision saved.')).toBeInTheDocument();
    expect(screen.getByText(/second authorised person releases it/)).toBeInTheDocument();
  });

  it('LMS-EXAM-06: points a different releaser to the release screen', async () => {
    setup();
    await screen.findByText('Hash table lab report');
    await userEvent.click(screen.getByLabelText('Confirm the AI marks'));
    await userEvent.click(screen.getByRole('button', { name: 'Send decision' }));
    await screen.findByText('Decision saved.');
    cleanup();
    setup('p-releaser');
    expect(await screen.findByRole('link', { name: 'Go to grade release' })).toBeInTheDocument();
    expect(screen.queryByText('You cannot release this grade.')).not.toBeInTheDocument();
  });
});
