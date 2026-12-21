import { render, screen } from '@testing-library/react';
import { violations } from '@/test-utils/axe';
import { ResetPasswordPage } from './PublicPages';

describe('password reset (task 37)', () => {
  it('never pretends to send a link outside mock mode, and says where to get help', async () => {
    const { container } = render(<ResetPasswordPage mocks={false} />);
    expect(screen.getByRole('heading', { name: 'Reset your password' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Email')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send reset link' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Get help signing in' })).toHaveAttribute(
      'href',
      '/help',
    );
    expect(await violations(container)).toEqual([]);
  });

  it('keeps the preview form in mock mode', () => {
    render(<ResetPasswordPage mocks />);
    expect(screen.getByLabelText('Email')).toBeInTheDocument();
  });
});
