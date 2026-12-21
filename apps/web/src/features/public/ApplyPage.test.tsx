import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TestRouter } from '@/test-utils/test-router';
import { ApplyPage } from './ApplyPage';

function setup() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TestRouter
        initial="/apply/bsc-cs"
        routes={[{ pattern: '/apply/:id', element: <ApplyPage /> }]}
      />
    </QueryClientProvider>,
  );
}

describe('ApplyPage', () => {
  beforeEach(() => localStorage.clear());

  it('says what to fix and stays on the step when details are missing', async () => {
    setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Continue to documents' }));
    expect(
      await screen.findByText('Enter your full name as it appears on your ID.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Your details', { selector: 'li' })).toHaveAttribute(
      'aria-current',
      'step',
    );
  });

  it('moves to documents once details are valid', async () => {
    setup();
    await userEvent.type(await screen.findByLabelText('Full name'), 'Example Student');
    await userEvent.type(screen.getByLabelText('Email'), 'sara@example.com');
    await userEvent.selectOptions(screen.getByLabelText('Country you live in'), 'Pakistan');
    await userEvent.type(screen.getByLabelText('Date of birth'), '2005-03-04');
    await userEvent.click(screen.getByRole('button', { name: 'Continue to documents' }));
    expect(await screen.findByLabelText('Identity and education documents')).toBeInTheDocument();
  });
});
