import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AuthProvider } from '@/features/auth/AuthContext';
import { EXAMPLE_IDENTITY_APPLICATION } from '@/mocks/hq-identity-server';
import { resetMockStore } from '@/mocks/server';
import { violations } from '@/test-utils/axe';
import { membership, signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { IdentityChecksPage } from './IdentityChecksPage';

function open(codes = ['admissions.eligibility_exception.decide', 'admissions.identity.confirm']) {
  signInAs('hq', { personId: 'p-admissions', memberships: [membership('hq', codes)] });
  return render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter
          initial="/hq/admissions/identity"
          routes={[{ pattern: '/hq/admissions/identity', element: <IdentityChecksPage /> }]}
        />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

beforeEach(() => resetMockStore());

describe('HQ identity checks (Decisions 51)', () => {
  it('opens an application by its reference and records a confirmed check', async () => {
    open();
    await userEvent.type(
      screen.getByLabelText('Application reference'),
      EXAMPLE_IDENTITY_APPLICATION,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Open the application' }));
    expect(await screen.findByText('No identity check yet.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Record the check' }));
    expect(await screen.findByText(/Video call: confirmed/)).toBeInTheDocument();
    // A later check is a new record, never a replay of the first (the latest counts).
    await userEvent.click(screen.getByRole('button', { name: 'Record the check' }));
    await waitFor(() => expect(screen.getAllByText(/Video call: confirmed/)).toHaveLength(2));
    expect(screen.getByText(/the latest, which counts/)).toBeInTheDocument();
  });

  it('shows no form to a person without the identity code', async () => {
    open(['admissions.eligibility_exception.decide']);
    await userEvent.type(
      screen.getByLabelText('Application reference'),
      EXAMPLE_IDENTITY_APPLICATION,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Open the application' }));
    expect(await screen.findByText('No identity check yet.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record the check' })).not.toBeInTheDocument();
  });

  it('asks why when the identity could not be confirmed', async () => {
    open();
    await userEvent.type(
      screen.getByLabelText('Application reference'),
      EXAMPLE_IDENTITY_APPLICATION,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Open the application' }));
    await userEvent.click(await screen.findByLabelText('It could not be confirmed'));
    await userEvent.click(screen.getByRole('button', { name: 'Record the check' }));
    expect(await screen.findByText('Choose why it was not confirmed.')).toBeInTheDocument();
  });

  it('refuses a reference that is not an application id, before any call', async () => {
    open();
    await userEvent.type(screen.getByLabelText('Application reference'), 'A2026-0000004');
    await userEvent.click(screen.getByRole('button', { name: 'Open the application' }));
    expect(await screen.findByText(/Enter the application reference/)).toBeInTheDocument();
  });

  it('has no automated violations', async () => {
    const { container } = open();
    await screen.findByRole('heading', { name: 'Identity checks', level: 1 });
    expect(await violations(container)).toEqual([]);
  });
});
