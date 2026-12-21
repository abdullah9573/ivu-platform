import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { violations } from '@/test-utils/axe';
import { TextSizeMenu } from './TextSizeMenu';

describe('TextSizeMenu (public header text size)', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.style.removeProperty('--text-scale');
  });

  it('shows one "Text size" button, not three size buttons, until it is opened', () => {
    render(<TextSizeMenu />);
    const button = screen.getByRole('button', { name: 'Text size' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('radiogroup', { name: 'Text size' })).toBeNull();
  });

  it('opens the sizes, moves focus to the chosen one, and saves a new size', async () => {
    render(<TextSizeMenu />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Text size' }));
    expect(screen.getByRole('button', { name: 'Text size' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByRole('radio', { name: 'Medium' })).toHaveFocus();
    await user.click(screen.getByRole('radio', { name: 'Large' }));
    expect(localStorage.getItem('ivu-text-size')).toBe('Large');
    expect(document.documentElement.style.getPropertyValue('--text-scale')).toBe('1.125');
  });

  it('closes with Escape and gives focus back to the button', async () => {
    render(<TextSizeMenu />);
    const user = userEvent.setup();
    const button = screen.getByRole('button', { name: 'Text size' });
    await user.click(button);
    await user.keyboard('{Escape}');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).toHaveFocus();
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('closes on a click outside', async () => {
    render(
      <>
        <TextSizeMenu />
        <p>Outside</p>
      </>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Text size' }));
    await user.click(screen.getByText('Outside'));
    expect(screen.getByRole('button', { name: 'Text size' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('closes when keyboard focus moves past it, so it never covers the next item (WCAG 2.4.11)', async () => {
    render(
      <>
        <TextSizeMenu />
        <a href="/login">Sign in</a>
      </>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Text size' }));
    await user.tab();
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Text size' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('applies a size saved earlier even while closed', () => {
    localStorage.setItem('ivu-text-size', 'Small');
    render(<TextSizeMenu />);
    expect(document.documentElement.style.getPropertyValue('--text-scale')).toBe('0.9375');
  });

  it('has no automated accessibility violations, closed or open', async () => {
    const { container } = render(<TextSizeMenu />);
    expect(await violations(container)).toEqual([]);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Text size' }));
    expect(await violations(container)).toEqual([]);
  });
});
