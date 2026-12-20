import { render, screen } from '@testing-library/react';
import { Button } from './Button';

describe('Button', () => {
  it('renders a real button with the label', () => {
    render(<Button variant="primary">Submit my work</Button>);
    expect(screen.getByRole('button', { name: 'Submit my work' })).toHaveClass('ivu-btn-primary');
  });
  it('renders a link when href is given', () => {
    render(<Button href="/fees">Pay fees</Button>);
    expect(screen.getByRole('link', { name: 'Pay fees' })).toHaveAttribute('href', '/fees');
  });
});
