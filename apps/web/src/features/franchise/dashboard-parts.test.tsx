import type { FranchiseDashboard } from '@ivu/contracts';
import { render, screen } from '@testing-library/react';
import { dashboards } from '@/mocks/franchise-data';
import { monthLabel, ThisWeek, UpNext } from './dashboard-parts';

// The centre dashboard on the contract's answer (OPS-01, task 34): months are civil months, and
// "Up next" and the week show the server's codes in plain words.

const base = Object.values(dashboards)[0] as FranchiseDashboard;

describe('centre dashboard parts (OPS-01)', () => {
  it('reads a month of the answer as that calendar month', () => {
    expect(monthLabel('2026-12')).toBe('December 2026');
    expect(monthLabel('2028-06', 'short')).toBe('Jun 2028');
  });

  it('says a renewal is due, with its date, even with no centre page to open', () => {
    render(
      <UpNext
        d={{ ...base, upNext: [{ code: 'contract_renewal_due', count: 1, dueOn: '2027-03-31' }] }}
        granted={[]}
      />,
    );
    expect(screen.getByText('Your contract renewal is due')).toBeInTheDocument();
    expect(screen.getByText(/Contact IVU headquarters/)).toBeInTheDocument();
  });

  it('links a staff item only for a person who may open the staff page (deny by default)', () => {
    const d = {
      ...base,
      upNext: [{ code: 'staff_checks_expired' as const, count: 2, dueOn: null }],
    };
    const { rerender } = render(<UpNext d={d} granted={[]} />);
    expect(screen.queryByRole('link', { name: 'Open staff' })).toBeNull();
    expect(screen.queryByText('2 staff checks have expired')).toBeNull();
    rerender(<UpNext d={d} granted={['core.membership.manage']} />);
    expect(screen.getByRole('link', { name: 'Open staff' })).toHaveAttribute(
      'href',
      '/franchise/staff',
    );
    expect(screen.getByText('2 staff checks have expired')).toBeInTheDocument();
  });

  it('lists the week from the server, or says nothing is due', () => {
    const { rerender } = render(<ThisWeek d={base} />);
    expect(screen.getByText('Nothing is due at the centre this week.')).toBeInTheDocument();
    rerender(
      <ThisWeek
        d={{ ...base, thisWeek: [{ date: '2026-12-21', code: 'students_start', count: 2 }] }}
      />,
    );
    expect(screen.getByText('2 students start')).toBeInTheDocument();
  });
});
