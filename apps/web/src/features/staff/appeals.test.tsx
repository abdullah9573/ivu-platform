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

  it('AI-ASSESS-09: asks for an outcome and a reason before anything can be sent', async () => {
    setup('p-other');
    await userEvent.click(await screen.findByRole('button', { name: 'Review decision' }));
    expect(screen.getByText('Choose an outcome.')).toBeInTheDocument();
    expect(screen.getByText(/at least a sentence/)).toBeInTheDocument();
  });

  it('AI-ASSESS-09: lets a different reviewer decide, after a confirmation', async () => {
    setup('p-other');
    await userEvent.click(await screen.findByLabelText(/Uphold the appeal/));
    await userEvent.type(
      screen.getByLabelText(/Reason, shown/),
      'Chaining was taught in lesson 4, so it is correct.',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Review decision' }));
    const dialog = await screen.findByRole('dialog');
    // An upheld appeal changes the grade too, so it passes moderation and release again.
    expect(within(dialog).getByText(/released grade does not change yet/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send decision' }));
    expect(await screen.findByText('Decided: Upheld')).toBeInTheDocument();
  });

  it('LMS-EXAM-06: says an adjusted result goes through moderation and release again', async () => {
    setup('p-other');
    await userEvent.click(await screen.findByLabelText(/Adjust: change the result/));
    await userEvent.type(
      screen.getByLabelText(/Reason, shown/),
      'Part two was marked against the wrong rubric line.',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Review decision' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/released grade does not change yet/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/told the outcome straight away/)).not.toBeInTheDocument();
  });

  it('AI-ASSESS-09: tells the student a rejected appeal straight away', async () => {
    setup('p-other');
    await userEvent.click(await screen.findByLabelText(/Reject/));
    await userEvent.type(
      screen.getByLabelText(/Reason, shown/),
      'The rubric was applied correctly to every part.',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Review decision' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/told the outcome straight away/)).toBeInTheDocument();
    expect(
      within(dialog).queryByText(/released grade does not change yet/),
    ).not.toBeInTheDocument();
  });

  it('HEF-09: does not let the person who marked the work decide the appeal', async () => {
    setup('p-marker-1');
    expect(await screen.findByText('You marked this work.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review decision' })).not.toBeInTheDocument();
  });
});
