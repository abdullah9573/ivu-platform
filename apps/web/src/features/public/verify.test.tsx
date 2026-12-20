import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { VerifyPage } from './PublicPages';

async function check(code: string) {
  render(<VerifyPage />);
  await userEvent.type(screen.getByLabelText('Certificate code'), code);
  await userEvent.click(screen.getByRole('button', { name: 'Check this certificate' }));
}

describe('certificate check (CMS-AWARD-03)', () => {
  it('confirms a valid certificate with minimal details', async () => {
    await check('IVU-7K2M-94QD');
    expect(await screen.findByText('This certificate is valid.')).toBeInTheDocument();
  });

  it('warns when a certificate has been withdrawn', async () => {
    await check('IVU-3R8T-55LB');
    expect(await screen.findByText('This certificate has been withdrawn.')).toBeInTheDocument();
  });

  it('says what to do for an unknown code', async () => {
    await check('IVU-AAAA-BBBB');
    expect(await screen.findByText('We could not find this code.')).toBeInTheDocument();
  });

  it('asks for the code in the printed format before checking', async () => {
    await check('nonsense');
    expect(await screen.findByText(/exactly as printed/)).toBeInTheDocument();
  });
});
