import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DataTable } from './DataTable';

const columns = [
  { key: 'name', label: 'Name' },
  { key: 'status', label: 'Status' },
];
const rows = [{ name: 'Example Student', status: 'Active' }];

describe('DataTable', () => {
  it('lets a keyboard user reach the sideways-scrolling box, named by its caption (WCAG 2.1.1)', async () => {
    render(<DataTable columns={columns} rows={rows} caption="Example people" />);
    const box = screen.getByRole('region', { name: 'Example people' });
    await userEvent.tab();
    expect(box).toHaveFocus();
  });

  it('adds no unnamed tab stop when the table has no caption', () => {
    const { container } = render(<DataTable columns={columns} rows={rows} />);
    expect(container.querySelector('.ivu-table-wrap')).not.toHaveAttribute('tabindex');
    expect(screen.queryByRole('region')).toBeNull();
  });
});
