import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { SegmentedControl, Tabs } from '@/design-system';

function TabsHarness() {
  const [current, setCurrent] = useState('a');
  return (
    <Tabs
      label="Sections"
      tabs={[
        { id: 'a', label: 'First' },
        { id: 'b', label: 'Second' },
        { id: 'c', label: 'Third' },
      ]}
      current={current}
      onChange={setCurrent}
    />
  );
}

describe('keyboard use (WCAG 2.2, 2.1.1)', () => {
  it('moves between tabs with the arrow keys and keeps one tab stop', async () => {
    render(<TabsHarness />);
    await userEvent.tab();
    expect(screen.getByRole('tab', { name: 'First' })).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Second' })).toHaveFocus();
    expect(screen.getByRole('tab', { name: 'Second' })).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(screen.getByRole('tab', { name: 'Third' })).toHaveFocus();
    await userEvent.keyboard('{Home}');
    expect(screen.getByRole('tab', { name: 'First' })).toHaveFocus();
  });

  it('chooses a segment with the arrow keys and keeps one tab stop', async () => {
    const chosen: string[] = [];
    render(
      <>
        <SegmentedControl
          label="Size"
          options={['Small', 'Medium', 'Large']}
          value="Medium"
          onChange={(v) => chosen.push(v)}
        />
        <button type="button">After</button>
      </>,
    );
    await userEvent.tab();
    expect(screen.getByRole('radio', { name: 'Medium' })).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('radio', { name: 'Large' })).toHaveFocus();
    expect(chosen).toEqual(['Large']);
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus();
  });
});
