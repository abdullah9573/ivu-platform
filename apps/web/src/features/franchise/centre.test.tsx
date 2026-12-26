import { readFileSync } from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/features/auth/AuthContext';
import { canOpen } from '@/features/auth/portals';
import { api, ApiError } from '@/lib/api';
import { mockApi, resetMockStore } from '@/mocks/server';
import { violations } from '@/test-utils/axe';
import { signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { SafeguardingReportPage } from './SafeguardingReportPage';
import { StaffPage } from './StaffPage';
import { actionsOf, TransfersPage } from './TransfersPage';

// Centre portal operations on real routes (screen plan FE-5a): transfers (CEN-06), staff checks
// (CEN-09) and the safeguarding report (SAF-01), against the preview server, which answers the
// same routes with the contract shapes and applies the API's rules.

const catalog = JSON.parse(
  readFileSync(
    path.resolve(import.meta.dirname, '../../../../api/refdata/role-catalog.json'),
    'utf8',
  ),
) as { roles: { code: string; permissions: string[] }[] };
const role = (code: string) => catalog.roles.find((r) => r.code === code)?.permissions ?? [];
const FRANCHISE_ADMIN = role('franchise_admin');
const COUNSELLOR = role('counsellor');

function show(url: string, element: ReactNode, permissions: string[]) {
  signInAs('franchise', { personId: 'p-franchise', permissions });
  return render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter initial={url} routes={[{ pattern: url, element }]} />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

beforeEach(() => {
  resetMockStore();
  sessionStorage.clear();
});

describe('centre portal: who may open the FE-5 pages', () => {
  it('opens transfers for the transfer code and the report form for the report code', () => {
    expect(canOpen('/franchise/transfers', 'franchise', FRANCHISE_ADMIN)).toBe(true);
    expect(canOpen('/franchise/transfers', 'franchise', COUNSELLOR)).toBe(false);
    expect(canOpen('/franchise/quality/safeguarding', 'franchise', COUNSELLOR)).toBe(true);
  });
});

describe('student transfers (CEN-06, OPS-06)', () => {
  it('accepts an incoming transfer and offers only a comment on an outgoing one', async () => {
    const { container } = show('/franchise/transfers', <TransfersPage />, FRANCHISE_ADMIN);
    expect(await screen.findByRole('heading', { name: 'Student transfers' })).toBeInTheDocument();
    const outgoing = (await screen.findByText('Leaving you')).closest('tr') as HTMLElement;
    expect(within(outgoing).getByRole('button', { name: 'Comment' })).toBeInTheDocument();
    expect(within(outgoing).queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
    expect(await violations(container)).toEqual([]);
    const incoming = screen.getAllByText('Coming to you')[0]?.closest('tr') as HTMLElement;
    await userEvent.click(within(incoming).getByRole('button', { name: 'Accept' }));
    const dialog = await screen.findByRole('dialog', { name: 'Accept this transfer' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Accept transfer' }));
    expect(
      await screen.findByText('Transfer accepted. Headquarters approves it next.'),
    ).toBeInTheDocument();
  });

  it('never lets the person who asked for a transfer answer it (separation of duties)', async () => {
    const who = {
      personId: 'p-franchise',
      displayName: 'x',
      permissions: FRANCHISE_ADMIN,
      tenantId: 't-franchise',
    };
    const list = await api.tenantTransfers(who);
    const own = list.items.find((t) => t.requestedAt === '2026-12-21T10:00:00Z');
    await expect(api.acceptTransfer(who, own!.id, 'k-own')).rejects.toMatchObject({ status: 403 });
  });

  it('still offers the comment on an outgoing transfer after it is accepted', () => {
    const base = {
      id: 'x',
      direction: 'outgoing' as const,
      studentId: 's',
      programEnrollmentId: 'p',
      programVersionId: 'v',
      requestedAt: '2026-12-20T09:00:00Z',
      commentDeadline: '2999-01-01T00:00:00Z',
      senderCommentCode: null,
      effectiveAt: null,
      rowVersion: 2,
    };
    expect(actionsOf({ ...base, status: 'accepted' })).toEqual(['comment']);
    expect(actionsOf({ ...base, status: 'accepted', senderCommentCode: 'no_objection' })).toEqual(
      [],
    );
    expect(actionsOf({ ...base, direction: 'incoming', status: 'accepted' })).toEqual([]);
  });

  it('needs a reason to decline', async () => {
    show('/franchise/transfers', <TransfersPage />, FRANCHISE_ADMIN);
    const incoming = (await screen.findAllByText('Coming to you'))[0]?.closest('tr') as HTMLElement;
    await userEvent.click(within(incoming).getByRole('button', { name: 'Decline' }));
    const dialog = await screen.findByRole('dialog', { name: 'Decline this transfer' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Decline transfer' }));
    expect(within(dialog).getByText('Choose an answer.')).toBeInTheDocument();
    await userEvent.selectOptions(within(dialog).getByLabelText('Reason'), 'no_capacity');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Decline transfer' }));
    expect(await screen.findByText('Transfer declined.')).toBeInTheDocument();
  });
});

describe('staff checks (CEN-09, OPS-05)', () => {
  it("never offers a check of one's own membership (four eyes)", async () => {
    show('/franchise/staff', <StaffPage />, FRANCHISE_ADMIN);
    const own = (await screen.findByText('Franchise owner')).closest('tr') as HTMLElement;
    expect(within(own).queryByRole('button', { name: 'Record a check' })).toBeNull();
  });

  it('shows the recorded check and records a background check', async () => {
    show('/franchise/staff', <StaffPage />, FRANCHISE_ADMIN);
    const row = (await screen.findByText('Example Counsellor')).closest('tr') as HTMLElement;
    expect(await within(row).findByText(/Background check: Passed/)).toBeInTheDocument();
    const adviser = screen.getByText('Example Adviser').closest('tr') as HTMLElement;
    await userEvent.click(within(adviser).getByRole('button', { name: 'Record a check' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save check' }));
    expect(within(dialog).getByText('Enter the date of the check.')).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText('Date of the check'), '2026-12-01');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save check' }));
    expect(await screen.findByText('Check saved.')).toBeInTheDocument();
    expect(await within(adviser).findByText(/Background check: Passed/)).toBeInTheDocument();
  });

  it('saves a passed training only with its uploaded, checked certificate', async () => {
    show('/franchise/staff', <StaffPage />, FRANCHISE_ADMIN);
    const row = (await screen.findByText('Example Adviser')).closest('tr') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: 'Record a check' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Training' }));
    expect(within(dialog).getByRole('button', { name: 'Save check' })).toBeDisabled();
    expect(within(dialog).queryByRole('radio', { name: 'Not allowed here by law' })).toBeNull();
    // A wrong type is refused before anything is sent.
    const input = within(dialog).getByLabelText('Certificate');
    await userEvent.upload(input, new File(['x'], 'notes.txt', { type: 'text/plain' }), {
      applyAccept: false,
    });
    expect(await within(dialog).findByText('Choose a PDF, PNG or JPEG file.')).toBeInTheDocument();
    const pdf = new File(['%PDF-1.4 example certificate'], 'certificate.pdf', {
      type: 'application/pdf',
    });
    await userEvent.upload(within(dialog).getByLabelText('Certificate'), pdf);
    expect(await within(dialog).findByText(/certificate.pdf, uploaded/)).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText('Date of the check'), '2026-12-01');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save check' }));
    expect(await screen.findByText('Check saved.')).toBeInTheDocument();
    expect(await within(row).findByText(/Training: Passed/)).toBeInTheDocument();
  });
});

describe('shared evidence upload (task 6)', () => {
  it('waits for the virus check when the caller may read files', async () => {
    show('/franchise/staff', <StaffPage />, [...FRANCHISE_ADMIN, 'core.file.read']);
    const row = (await screen.findByText('Example Adviser')).closest('tr') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: 'Record a check' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Certification' }));
    const pdf = new File(['%PDF-1.4 example'], 'cert.pdf', { type: 'application/pdf' });
    await userEvent.upload(within(dialog).getByLabelText('Certificate'), pdf);
    expect(await within(dialog).findByText(/cert.pdf, checked and ready/)).toBeInTheDocument();
  });

  it('the preview refuses a staff-check upload by someone who may not manage staff', async () => {
    const who = {
      personId: 'p-c',
      displayName: 'x',
      permissions: COUNSELLOR,
      tenantId: 't-franchise',
    };
    const body = {
      purpose: 'franchise.staff_check' as const,
      contentType: 'application/pdf' as const,
      sizeBytes: 10,
      sha256: 'a'.repeat(64),
    };
    await expect(api.createTenantFile(who, body, 'k-up')).rejects.toMatchObject({ status: 403 });
  });
});

describe('staff check refused until the virus check passes', () => {
  it('says to wait or choose another file when the API has not checked the certificate', async () => {
    const spy = vi
      .spyOn(mockApi, 'recordStaffCheck')
      .mockRejectedValueOnce(
        new ApiError(422, 'Check the form.', 'franchise.evidence_not_checked'),
      );
    show('/franchise/staff', <StaffPage />, FRANCHISE_ADMIN);
    const row = (await screen.findByText('Example Adviser')).closest('tr') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: 'Record a check' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Date of the check'), '2026-12-01');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save check' }));
    expect(await within(dialog).findByText(/still being checked for viruses/)).toBeInTheDocument();
    spy.mockRestore();
  });
});

describe('safeguarding report (SAF-01, REG-04)', () => {
  it('sends a report and shows its receipt, never a list', async () => {
    const { container } = show(
      '/franchise/quality/safeguarding',
      <SafeguardingReportPage />,
      COUNSELLOR,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Send report' }));
    expect(screen.getByText('Say what happened.')).toBeInTheDocument();
    expect(await violations(container)).toEqual([]);
    await userEvent.type(screen.getByLabelText('What happened'), 'Example concern at the centre.');
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    expect(await screen.findByText('Your report was sent')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Your receipt' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Check the status' }));
    expect(
      await screen.findByText('Received: a safeguarding officer is looking at it'),
    ).toBeInTheDocument();
  });
});
