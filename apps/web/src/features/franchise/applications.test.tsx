import { readFileSync } from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AuthProvider } from '@/features/auth/AuthContext';
import { api } from '@/lib/api';
import { resetMockStore } from '@/mocks/server';
import { violations } from '@/test-utils/axe';
import { signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { ApplicationDetailPage } from './ApplicationDetailPage';

// Application review on real routes (screen plan FE-5b, CEN-04): the counsellor records findings
// and runs the rule, asks headquarters for an exception, decides and offers, records condition
// results and asks for a waiver, with only the commands the preview server (the API's rules)
// allows. Every person and record is fake.

const catalog = JSON.parse(
  readFileSync(
    path.resolve(import.meta.dirname, '../../../../api/refdata/role-catalog.json'),
    'utf8',
  ),
) as { roles: { code: string; permissions: string[] }[] };
const COUNSELLOR = catalog.roles.find((r) => r.code === 'counsellor')?.permissions ?? [];
const NEW = '00000000-0000-4000-8000-000000008101';
const ELIGIBLE = '00000000-0000-4000-8000-000000008102';
const NOT_ELIGIBLE = '00000000-0000-4000-8000-000000008103';

function show(id: string) {
  signInAs('franchise', { personId: 'p-franchise', permissions: COUNSELLOR });
  return render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter
          initial={`/franchise/applications/${id}`}
          routes={[{ pattern: '/franchise/applications/:id', element: <ApplicationDetailPage /> }]}
        />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

const dialogNamed = (name: string) => screen.findByRole('dialog', { name });

beforeEach(() => {
  resetMockStore();
  sessionStorage.clear();
});

describe('application review: eligibility (CMS-ADM-03)', () => {
  it('gives the counsellor the reference headquarters needs for the identity check', async () => {
    show(NEW);
    expect(await screen.findByText(/Reference for headquarters/)).toBeInTheDocument();
  });

  it('records a finding for each check, then the rule decides', async () => {
    const { container } = show(NEW);
    expect(await screen.findByText('Not checked yet')).toBeInTheDocument();
    expect(await violations(container)).toEqual([]);
    for (const check of ['secondary completion', 'english b2']) {
      await userEvent.click(screen.getByRole('button', { name: 'Record a finding' }));
      const dialog = await dialogNamed('Record a finding');
      await userEvent.selectOptions(
        within(dialog).getByLabelText('Check'),
        check.replaceAll(' ', '_'),
      );
      await userEvent.click(within(dialog).getByRole('radio', { name: 'By video call' }));
      await userEvent.click(within(dialog).getByRole('button', { name: 'Save finding' }));
      const table = await screen.findByRole('table', { name: 'Findings' });
      expect(await within(table).findByText(check)).toBeInTheDocument();
    }
    await userEvent.click(screen.getByRole('button', { name: 'Run the eligibility rule' }));
    expect(await screen.findByText('Eligible')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record a finding' })).toBeNull();
  });

  it('a document finding names a document', async () => {
    show(NEW);
    await userEvent.click(await screen.findByRole('button', { name: 'Record a finding' }));
    const dialog = await dialogNamed('Record a finding');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save finding' }));
    expect(within(dialog).getByText('Choose the document.')).toBeInTheDocument();
  });

  it('never overrides "not eligible": only a request to headquarters', async () => {
    show(NOT_ELIGIBLE);
    expect(await screen.findByText('You cannot override this result.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Make an offer' })).toBeNull();
    await userEvent.click(
      screen.getByRole('button', { name: 'Ask headquarters for an exception' }),
    );
    const dialog = await dialogNamed('Ask headquarters for an exception');
    await userEvent.selectOptions(within(dialog).getByLabelText('Reason'), 'equivalent_experience');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send request' }));
    expect(await screen.findByText('Exception asked')).toBeInTheDocument();
  });
});

describe('application review: decisions and offers (CMS-ADM-04)', () => {
  it('makes a conditional offer, records a condition and asks to waive another', async () => {
    const { container } = show(ELIGIBLE);
    await userEvent.click(await screen.findByRole('button', { name: 'Make an offer' }));
    const offer = await dialogNamed('Make an offer');
    await userEvent.click(within(offer).getByRole('checkbox', { name: 'Final transcript' }));
    await userEvent.click(within(offer).getByRole('checkbox', { name: 'Original documents' }));
    await userEvent.click(within(offer).getByRole('button', { name: 'Send offer' }));
    expect(await screen.findByText(/Conditional offer/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Withdraw offer' })).toBeInTheDocument();
    expect(await violations(container)).toEqual([]);
    const transcript = screen.getByText('Final transcript').closest('li') as HTMLElement;
    await userEvent.click(within(transcript).getByRole('button', { name: 'Record result' }));
    const result = await dialogNamed('Condition: Final transcript');
    await userEvent.click(within(result).getByRole('radio', { name: 'By post' }));
    await userEvent.click(within(result).getByRole('button', { name: 'Save' }));
    expect(await within(transcript).findByText('Met')).toBeInTheDocument();
    const originals = screen.getByText('Original documents').closest('li') as HTMLElement;
    await userEvent.click(within(originals).getByRole('button', { name: 'Ask to waive' }));
    const waiver = await dialogNamed('Ask headquarters to waive: Original documents');
    await userEvent.selectOptions(within(waiver).getByLabelText('Reason'), 'issued_in_error');
    await userEvent.click(within(waiver).getByRole('button', { name: 'Send request' }));
    expect(await within(originals).findByText('Waiver asked')).toBeInTheDocument();
  });

  it('rejects with a reason only', async () => {
    show(ELIGIBLE);
    await userEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    const dialog = await dialogNamed('Reject this application');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reject' }));
    expect(within(dialog).getByText('Choose a reason.')).toBeInTheDocument();
    await userEvent.selectOptions(within(dialog).getByLabelText('Reason'), 'cohort_full');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reject' }));
    expect(await screen.findAllByText('Rejected')).not.toHaveLength(0);
  });

  it('the API refuses an offer the view does not allow, whatever the screen sends', async () => {
    const viewer = {
      personId: 'p-franchise',
      displayName: 'x',
      permissions: COUNSELLOR,
      tenantId: 't-franchise',
    };
    await expect(
      api.issueOffer(viewer, NOT_ELIGIBLE, { responseDays: 14, conditions: [] }, 'k-offer'),
    ).rejects.toMatchObject({ status: 409 });
  });
});
