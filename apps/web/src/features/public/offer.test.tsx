import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TestRouter } from '@/test-utils/test-router';
import { OfferPage } from './OfferPage';

function setup() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TestRouter
        initial="/offer/APP-3F9A2C"
        routes={[{ pattern: '/offer/:ref', element: <OfferPage /> }]}
      />
    </QueryClientProvider>,
  );
}

describe('offer reply', () => {
  it('asks the applicant to choose before continuing', async () => {
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'Review my reply' }));
    expect(screen.getByText('Choose how you want to reply.')).toBeInTheDocument();
  });

  it('confirms before sending, then says what happens next', async () => {
    setup();
    await userEvent.click(screen.getByLabelText(/Accept the offer/));
    await userEvent.click(screen.getByRole('button', { name: 'Review my reply' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send reply' }));
    expect(await screen.findByText('You have accepted your place.')).toBeInTheDocument();
  });
});
