import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { violations } from '@/test-utils/axe';
import { Button } from './Button';

describe('Button', () => {
  it('renders a real button with the label, type "button" by default', () => {
    render(<Button variant="primary">Submit my work</Button>);
    const b = screen.getByRole('button', { name: 'Submit my work' });
    expect(b).toHaveClass('ivu-btn', 'ivu-btn-primary');
    expect(b).toHaveAttribute('type', 'button');
  });

  it('uses the reference classes: secondary is the base class, lg adds ivu-btn-lg', () => {
    render(
      <>
        <Button>Read lesson notes</Button>
        <Button variant="ai" size="lg">
          Ask the tutor
        </Button>
        <Button variant="danger">Leave class</Button>
      </>,
    );
    expect(screen.getByRole('button', { name: 'Read lesson notes' })).toHaveAttribute(
      'class',
      'ivu-btn',
    );
    expect(screen.getByRole('button', { name: 'Ask the tutor' })).toHaveAttribute(
      'class',
      'ivu-btn ivu-btn-ai ivu-btn-lg',
    );
    expect(screen.getByRole('button', { name: 'Leave class' })).toHaveClass('ivu-btn-danger');
  });

  it('renders a link when href is given', () => {
    render(<Button href="/fees">Pay fees</Button>);
    expect(screen.getByRole('link', { name: 'Pay fees' })).toHaveAttribute('href', '/fees');
  });

  it('passes every other prop to the link, as bundle.js does', async () => {
    const onClick = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
    render(
      <Button
        href="/fees"
        id="pay"
        aria-describedby="why"
        data-track="pay"
        title="Pay your fees"
        onClick={onClick}
      >
        Pay fees
      </Button>,
    );
    const a = screen.getByRole('link', { name: 'Pay fees' });
    expect(a).toHaveAttribute('id', 'pay');
    expect(a).toHaveAttribute('aria-describedby', 'why');
    expect(a).toHaveAttribute('data-track', 'pay');
    expect(a).toHaveAttribute('title', 'Pay your fees');
    expect(a).not.toHaveAttribute('type');
    await userEvent.click(a);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('keeps target and adds rel="noopener noreferrer" to a link that opens a new tab', () => {
    render(
      <Button href="https://ivu.example/handbook" target="_blank">
        Open the handbook
      </Button>,
    );
    const a = screen.getByRole('link', { name: 'Open the handbook' });
    expect(a).toHaveAttribute('target', '_blank');
    expect(a).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('merges the caller rel with noopener noreferrer and drops opener for a new tab', () => {
    render(
      <>
        <Button href="https://ivu.example/a" target="_blank" rel="nofollow noopener">
          First
        </Button>
        <Button href="https://ivu.example/b" target="_blank" rel="opener  Opener nofollow">
          Second
        </Button>
        <Button href="/c" rel="nofollow">
          Third
        </Button>
      </>,
    );
    expect(screen.getByRole('link', { name: 'First' })).toHaveAttribute(
      'rel',
      'nofollow noopener noreferrer',
    );
    expect(screen.getByRole('link', { name: 'Second' })).toHaveAttribute(
      'rel',
      'nofollow noopener noreferrer',
    );
    expect(screen.getByRole('link', { name: 'Third' })).toHaveAttribute('rel', 'nofollow');
  });

  it('SEC-05: keeps relative and https: links', () => {
    for (const href of ['/app/fees', '?page=2', '#notes', 'lesson-7', 'https://ivu.example/x']) {
      const { unmount } = render(<Button href={href}>Go</Button>);
      expect(screen.getByText('Go').closest('a')).toHaveAttribute('href', href);
      unmount();
    }
  });

  it('SEC-05: refuses any other link, so it cannot be followed or clicked', async () => {
    const onClick = vi.fn();
    for (const href of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      ' javascript:alert(1)',
      'java\tscript:alert(1)',
      'data:text/html,<p>x</p>',
      'http://ivu.example',
      'mailto:someone@ivu.example',
      '//evil.example',
      '/\\evil.example',
      '\\\\evil.example',
    ]) {
      const { unmount } = render(
        <Button href={href} onClick={onClick}>
          Go
        </Button>,
      );
      const a = screen.getByText('Go').closest('a');
      expect(a, href).not.toHaveAttribute('href');
      expect(a, href).toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(a!);
      unmount();
    }
    expect(onClick).not.toHaveBeenCalled();
  });

  it('renders a disabled link with no href, aria-disabled and no click', async () => {
    const onClick = vi.fn();
    render(
      <Button href="/fees" disabled onClick={onClick}>
        Pay fees
      </Button>,
    );
    const a = screen.getByText('Pay fees').closest('a');
    expect(a).not.toHaveAttribute('href');
    expect(a).not.toHaveAttribute('disabled');
    expect(a).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(a!);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('gives a disabled or refused link only inert props: no handler, tab stop or target', async () => {
    const handlers = {
      onClickCapture: vi.fn(),
      onKeyDown: vi.fn(),
      onMouseDown: vi.fn(),
      onFocus: vi.fn(),
    };
    for (const extra of [{ disabled: true }, { href: 'javascript:alert(1)' }]) {
      const { unmount } = render(
        <Button
          href="/fees"
          {...extra}
          {...handlers}
          id="pay"
          title="Pay"
          aria-describedby="why"
          data-track="pay"
          tabIndex={0}
          target="_blank"
        >
          Pay fees
        </Button>,
      );
      const a = screen.getByText('Pay fees').closest('a')!;
      expect(a).toHaveAttribute('id', 'pay');
      expect(a).toHaveAttribute('title', 'Pay');
      expect(a).toHaveAttribute('aria-describedby', 'why');
      expect(a).toHaveAttribute('data-track', 'pay');
      for (const gone of ['href', 'tabindex', 'target', 'rel'])
        expect(a, gone).not.toHaveAttribute(gone);
      await userEvent.click(a);
      a.focus();
      await userEvent.keyboard('{Enter}');
      unmount();
    }
    for (const h of Object.values(handlers)) expect(h).not.toHaveBeenCalled();
  });

  it('has no automated accessibility violations', async () => {
    const { container } = render(
      <div>
        <Button variant="primary">Join class</Button>
        <Button href="/notes">Read lesson notes</Button>
        <Button disabled>Activate country</Button>
      </div>,
    );
    expect(await violations(container)).toEqual([]);
  });
});
