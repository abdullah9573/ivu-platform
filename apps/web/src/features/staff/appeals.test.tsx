import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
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

describe('appeal decision (04-teacher-portal page 04)', () => {
  beforeEach(() => resetMockStore());

  it('AI-ASSESS-09: asks for an outcome and a reason before anything can be sent', async () => {
    setup('p-other');
    await userEvent.click(await screen.findByRole('button', { name: 'Send decision' }));
    expect(screen.getByText('Choose an outcome.')).toBeInTheDocument();
    expect(screen.getByText(/at least a sentence/)).toBeInTheDocument();
  });

  it('AI-ASSESS-09: lets a different reviewer change the mark, with a new mark and a reason', async () => {
    setup('p-other');
    expect(await screen.findByText('You did not mark this work before')).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText('Change the mark'));
    await userEvent.type(screen.getByLabelText('New mark (out of 10)'), '10');
    await userEvent.type(
      screen.getByLabelText('Reason the student will read'),
      'The rubric gives full marks for any working method, and yours works.',
    );
    // A changed mark passes moderation and release again before the student sees it.
    expect(screen.getByText(/released grade does not change yet/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Send decision' }));
    expect(await screen.findByText('Decided: Mark changed')).toBeInTheDocument();
  });

  it("LMS-EXAM-06: asks for the new mark within the question's marks", async () => {
    setup('p-other');
    await userEvent.click(await screen.findByLabelText('Change the mark'));
    await userEvent.type(screen.getByLabelText('New mark (out of 10)'), '12');
    await userEvent.click(screen.getByRole('button', { name: 'Send decision' }));
    expect(screen.getByText('Enter the new mark, from 0 to 10.')).toBeInTheDocument();
  });

  it('AI-ASSESS-09: tells the student a kept mark straight away', async () => {
    setup('p-other');
    await userEvent.click(await screen.findByLabelText('Keep the original mark'));
    expect(screen.getByText(/told the outcome straight away/)).toBeInTheDocument();
    expect(screen.queryByText(/released grade does not change yet/)).not.toBeInTheDocument();
  });

  it('HEF-09: does not let the person who marked the work decide the appeal', async () => {
    setup('p-marker-1');
    expect(await screen.findByText('You marked this work.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send decision' })).not.toBeInTheDocument();
  });
});
