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

describe('review an AI mark (04-teacher-portal page 02)', () => {
  beforeEach(() => resetMockStore());
  it('AI-ASSESS-05: adds the total in code and updates it when a mark changes', async () => {
    setup();
    await screen.findByText(/Hash table lab report/, { selector: 'h1' });
    const marks = screen.getAllByLabelText('Your mark') as HTMLInputElement[];
    const second = marks[1] as HTMLInputElement;
    await userEvent.clear(second);
    await userEvent.type(second, '5');
    expect(screen.getByText('17', { selector: '.ivu-stat-value' })).toBeInTheDocument();
    expect(screen.getByText(/you changed this/)).toBeInTheDocument();
  });

  it('AI-ASSESS-07: asks for a reason before a changed mark can be sent', async () => {
    setup();
    await screen.findByText(/Hash table lab report/, { selector: 'h1' });
    const marks = screen.getAllByLabelText('Your mark') as HTMLInputElement[];
    const second = marks[1] as HTMLInputElement;
    await userEvent.clear(second);
    await userEvent.type(second, '5');
    await userEvent.click(screen.getByRole('button', { name: 'Confirm mark and next' }));
    expect(await screen.findByText(/Write a short reason/)).toBeInTheDocument();
  });

  it('LMS-EXAM-06: saves a confirmation and says a second person releases the grade', async () => {
    setup();
    await screen.findByText(/Hash table lab report/, { selector: 'h1' });
    await userEvent.click(screen.getByRole('button', { name: 'Confirm mark and next' }));
    expect(await screen.findByText('Decision saved.')).toBeInTheDocument();
    expect(screen.getByText(/second authorised person releases it/)).toBeInTheDocument();
  });

  it('LMS-EXAM-06: points a different releaser to the release screen', async () => {
    setup();
    await screen.findByText(/Hash table lab report/, { selector: 'h1' });
    await userEvent.click(screen.getByRole('button', { name: 'Confirm mark and next' }));
    await screen.findByText('Decision saved.');
    cleanup();
    setup('p-releaser');
    expect(await screen.findByRole('link', { name: 'Go to grade release' })).toBeInTheDocument();
    expect(screen.queryByText('You cannot release this grade.')).not.toBeInTheDocument();
  });

  it('AI-ASSESS-07: "Ask a colleague" holds the item for a second marker', async () => {
    setup();
    await screen.findByText(/Hash table lab report/, { selector: 'h1' });
    await userEvent.click(screen.getByRole('button', { name: 'Ask a colleague' }));
    expect(await screen.findByText(/Asked a colleague/)).toBeInTheDocument();
  });
});
