import fs from 'node:fs';
import path from 'node:path';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { violations } from '@/test-utils/axe';
import {
  AIBadge,
  Avatar,
  Banner,
  Card,
  DataTable,
  Dialog,
  EmptyState,
  NavItem,
  NextStepCard,
  Pagination,
  ProgressBar,
  SegmentedControl,
  StatTile,
  StatusChip,
  Stepper,
  Tabs,
  TextField,
  Timeline,
  Whiteboard,
  WhiteboardNode,
  WhiteboardNote,
} from '@/design-system';

const componentsCss = fs.readFileSync(
  path.resolve(import.meta.dirname, '../components.css'),
  'utf8',
);

/** Renders what each component's preview.html in the Design folder renders, with the same props. */
function Gallery() {
  return (
    <main>
      <h1>Components</h1>
      <div>
        <StatusChip tone="neutral">Not started</StatusChip>
        <StatusChip tone="danger" dot>
          Live
        </StatusChip>
        <AIBadge>Marked by AI</AIBadge>
        <AIBadge checkedBy="Dr. Example" />
      </div>
      <Card title="Due soon">
        <span>Hash table lab report · due tomorrow</span>
      </Card>
      <NextStepCard
        title="Data Structures live class starts in 25 minutes"
        meta="Lesson 7: Hash tables · 10:00 to 10:50"
        actionLabel="Join class"
        href="/live/ds-7"
      />
      <StatTile label="Cumulative GPA" value="3.42" note="Good standing" trend="good" />
      <nav aria-label="Example menu">
        <NavItem icon="home" label="Home" current href="/app" />
        <NavItem icon="task" label="Assignments and exams" badge={3} href="/app/work" />
      </nav>
      <TextField label="University email" defaultValue="student@example.com" />
      <TextField
        label="Verification code"
        hint="At the bottom of the certificate"
        defaultValue="IVU-7K2M"
        error="This code is too short. It has 12 characters, like IVU-7K2M-94QD."
      />
      <SegmentedControl
        label="Teaching mode"
        options={['Chat', 'Voice', 'Avatar']}
        value="Avatar"
      />
      <DataTable
        caption="Payments"
        columns={[
          { key: 'd', label: 'Date' },
          { key: 'a', label: 'Amount', align: 'right' },
        ]}
        rows={[{ d: '15 Oct 2026', a: 'PKR 85,000' }]}
      />
      <ProgressBar label="Data Structures" value={64} valueText="64% complete" />
      <Stepper steps={['Check your details', 'Choose courses', 'Confirm']} current={2} />
      <Banner tone="warning" title="Why this needs you:">
        two AI markers gave different totals.
      </Banner>
      <EmptyState
        title="No assignments due"
        text="New work appears here as soon as your teachers set it."
        actionLabel="See all courses"
        href="/app/courses"
      />
      <Avatar initials="ES" name="Example Student" />
      <Avatar initials="A" name="Prof. Aria, AI professor" ai size={52} />
      <Whiteboard label="Whiteboard: key, then hash function, then index">
        <WhiteboardNode kind="input">Key: &quot;apple&quot;</WhiteboardNode>
        <WhiteboardNode kind="process" sub='h("apple")'>
          Hash function
        </WhiteboardNode>
        <WhiteboardNode kind="result">Index 3</WhiteboardNode>
        <WhiteboardNote>same key, same number</WhiteboardNote>
      </Whiteboard>
    </main>
  );
}

describe('design-system components (Design folder, rendered reference)', () => {
  it('have no automated accessibility violations (axe, WCAG 2.2 AA)', async () => {
    const { container } = render(<Gallery />);
    expect(await violations(container)).toEqual([]);
  });

  it('StatusChip shows the small square only with dot, for live states', () => {
    render(
      <>
        <StatusChip tone="success">Paid</StatusChip>
        <StatusChip tone="danger" dot>
          Live
        </StatusChip>
      </>,
    );
    const paid = screen.getByText('Paid');
    expect(paid).toHaveClass('ivu-chip', 'ivu-chip-success');
    expect(paid.querySelector('.ivu-dot')).toBeNull();
    const live = screen.getByText('Live');
    expect(live.querySelector('.ivu-dot')).toHaveAttribute('aria-hidden', 'true');
  });

  it('StatusChip defaults to neutral; AIBadge says who checked it', () => {
    render(
      <>
        <StatusChip>Planned</StatusChip>
        <AIBadge checkedBy="Dr. Example" />
        <AIBadge />
      </>,
    );
    expect(screen.getByText('Planned')).toHaveClass('ivu-chip-neutral');
    expect(screen.getByText('AI · checked by Dr. Example')).toHaveClass('ivu-chip-ai');
    expect(screen.getByText('AI')).toHaveClass('ivu-chip', 'ivu-chip-ai');
  });

  it('Card is a section under a hairline with an h2 title (C3: the rendered reference)', () => {
    render(<Card title="Due soon">Lab report</Card>);
    const card = screen.getByRole('heading', { level: 2, name: 'Due soon' }).parentElement!;
    expect(card.tagName).toBe('SECTION');
    expect(card).toHaveClass('ivu-card');
    expect(componentsCss).toMatch(/\.ivu-card \{\s*border-top: 1px solid var\(--line\);/);
  });

  it('NextStepCard is the white Up next block with a large default button (C1)', () => {
    render(<NextStepCard title="Pay instalment 3" meta="Due Thu 18 Dec" actionLabel="Pay now" />);
    const block = screen.getByRole('region', { name: 'Up next' });
    expect(block).toHaveClass('ivu-next');
    expect(within(block).getByText('Up next')).toHaveClass('ivu-next-over');
    expect(within(block).getByText('Pay instalment 3')).toHaveClass('ivu-next-title');
    expect(within(block).getByRole('button', { name: 'Pay now' })).toHaveAttribute(
      'class',
      'ivu-btn ivu-btn-lg',
    );
  });

  it('NextStepCard fires onAction with and without href', async () => {
    const onAction = vi.fn();
    const { unmount } = render(
      <NextStepCard title="Join class" actionLabel="Join class now" onAction={onAction} />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Join class now' }));
    unmount();
    render(
      <NextStepCard
        title="Join class"
        actionLabel="Join class now"
        href="#join"
        onAction={onAction}
      />,
    );
    const link = screen.getByRole('link', { name: 'Join class now' });
    expect(link).toHaveAttribute('href', '#join');
    await userEvent.click(link);
    expect(onAction).toHaveBeenCalledTimes(2);
  });

  it('StatTile colours the note by trend; NavItem marks the current page', () => {
    render(
      <>
        <StatTile label="Overdue over 30 days" value="1.3M" note="37 students" trend="bad" />
        <NavItem label="Home" current href="/app" />
        <NavItem label="Grades" icon="chart" href="/app/grades" />
      </>,
    );
    // The declared inline style, not the computed one: jsdom 31 resolves var() and rem in
    // getComputedStyle, and the test stylesheet does not define the design tokens.
    expect(screen.getByText('37 students').style.color).toBe('var(--danger)');
    expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Grades' })).not.toHaveAttribute('aria-current');
  });

  it('TextField: aria-describedby names only the hint and error that exist (C8)', () => {
    render(
      <>
        <TextField label="Plain" />
        <TextField label="Hint only" hint="Format: IVU-XXXX" id="h" />
        <TextField label="Error only" error="Enter your email." id="e" />
        <TextField label="Both" hint="Format" error="Too short." id="b" />
      </>,
    );
    expect(screen.getByLabelText('Plain')).not.toHaveAttribute('aria-describedby');
    expect(screen.getByLabelText('Plain')).toHaveAttribute('type', 'text');
    expect(screen.getByLabelText('Hint only')).toHaveAttribute('aria-describedby', 'h-hint');
    expect(screen.getByLabelText('Hint only')).toHaveAccessibleDescription('Format: IVU-XXXX');
    const err = screen.getByLabelText('Error only');
    expect(err).toHaveAttribute('aria-describedby', 'e-error');
    expect(err).toHaveAttribute('aria-invalid', 'true');
    expect(err).toHaveAccessibleDescription('Enter your email.');
    expect(screen.getByLabelText('Both')).toHaveAccessibleDescription('Format Too short.');
    for (const id of ['h-hint', 'e-error', 'b-hint', 'b-error'])
      expect(document.getElementById(id), id).not.toBeNull();
  });

  it('SegmentedControl: one radio is checked, and the stylesheet shows it (C7)', async () => {
    const onChange = vi.fn();
    render(
      <SegmentedControl
        label="Teaching mode"
        options={['Chat', 'Voice', 'Avatar']}
        onChange={onChange}
      />,
    );
    const group = screen.getByRole('radiogroup', { name: 'Teaching mode' });
    expect(group).toHaveClass('ivu-seg');
    expect(screen.getByRole('radio', { name: 'Chat' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(screen.getByRole('radio', { name: 'Voice' }));
    expect(screen.getByRole('radio', { name: 'Voice' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Chat' })).toHaveAttribute('aria-checked', 'false');
    expect(onChange).toHaveBeenCalledWith('Voice');
    expect(componentsCss).toContain(".ivu-seg button[aria-checked='true'] {");
  });

  it('Tabs look like the SegmentedControl: underlined text, not pills', () => {
    render(
      <Tabs
        label="Sections"
        tabs={[
          { id: 'a', label: 'Overview' },
          { id: 'b', label: 'History' },
        ]}
        current="a"
        onChange={() => undefined}
      />,
    );
    expect(screen.getByRole('tablist')).toHaveClass('ivu-seg', 'ivu-tabs');
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
  });

  it('DataTable: the first cell names the row, a caption names the table', () => {
    render(
      <DataTable
        caption="Payments"
        columns={[
          { key: 'd', label: 'Date' },
          { key: 'a', label: 'Amount', align: 'right' },
        ]}
        rows={[{ d: 'Today', a: '85,000' }]}
      />,
    );
    expect(screen.getByRole('table', { name: 'Payments' })).toHaveClass('ivu-table');
    expect(screen.getByRole('rowheader', { name: 'Today' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '85,000' })).toHaveStyle({ textAlign: 'right' });
  });

  it('ProgressBar writes the value as text too, and clamps it', () => {
    render(
      <>
        <ProgressBar label="Outcome 3" value={67} valueText="20 of 30" tone="warn" />
        <ProgressBar label="Over" value={140} />
      </>,
    );
    const bar = screen.getByRole('progressbar', { name: 'Outcome 3' });
    expect(bar).toHaveAttribute('aria-valuenow', '67');
    expect(bar).toHaveAttribute('aria-valuetext', '20 of 30');
    expect(screen.getByText('20 of 30')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Over' })).toHaveAttribute(
      'aria-valuenow',
      '100',
    );
    // Declared in rem so the Text size control scales it; jsdom 31 computes it to px.
    expect(screen.getByText('20 of 30').parentElement?.style.fontSize).toBe('0.875rem');
  });

  it('Stepper: done steps show a tick, the current step is aria-current', () => {
    render(<Stepper steps={['Details', 'Courses', 'Confirm']} current={2} />);
    const items = screen.getAllByRole('listitem');
    expect(items[0]).toHaveClass('ivu-step', 'ivu-step-done');
    expect(items[0]).toHaveTextContent('✓Details');
    expect(items[1]).toHaveAttribute('aria-current', 'step');
    expect(items[2]).toHaveAttribute('class', 'ivu-step');
    expect(screen.getByRole('list', { name: 'Steps' })).toBeInTheDocument();
  });

  it('Banner: danger is announced, the others are notes', () => {
    render(
      <>
        <Banner tone="danger">Payment failed.</Banner>
        <Banner>Two people must approve every refund.</Banner>
      </>,
    );
    expect(screen.getByRole('alert')).toHaveClass('ivu-banner', 'ivu-banner-danger');
    expect(screen.getByRole('note')).toHaveClass('ivu-banner-info');
  });

  it('EmptyState: one primary action whose onAction fires with href (C9)', async () => {
    const onAction = vi.fn((e?: unknown) => e);
    render(
      <EmptyState
        title="No assignments due"
        actionLabel="See all courses"
        href="#courses"
        onAction={onAction}
      />,
    );
    expect(screen.getByRole('heading', { level: 3, name: 'No assignments due' })).toHaveClass(
      'ivu-empty-title',
    );
    const action = screen.getByRole('link', { name: 'See all courses' });
    expect(action).toHaveClass('ivu-btn', 'ivu-btn-primary');
    await userEvent.click(action);
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('Avatar: initials for a person, one serif letter on sage for an AI', () => {
    render(
      <>
        <Avatar initials="ES" name="Example Student" />
        <Avatar initials="AI" name="AI tutor" ai />
      </>,
    );
    expect(screen.getByRole('img', { name: 'Example Student' })).toHaveTextContent('ES');
    const ai = screen.getByRole('img', { name: 'AI tutor' });
    expect(ai).toHaveTextContent(/^A$/);
    expect(ai).toHaveClass('ivu-avatar', 'ivu-avatar-ai');
  });

  it('WhiteboardNode sits on the dotted board, the note in handwriting', () => {
    render(
      <Whiteboard label="Whiteboard">
        <WhiteboardNode kind="process" sub='h("apple")'>
          Hash function
        </WhiteboardNode>
        <WhiteboardNote>same key, same number</WhiteboardNote>
      </Whiteboard>,
    );
    const board = screen.getByRole('group', { name: 'Whiteboard' });
    expect(board).toHaveClass('ivu-board');
    expect(screen.getByText('Hash function').parentElement).toHaveClass('ivu-wb', 'ivu-wb-process');
    expect(screen.getByText('h("apple")')).toHaveClass('ivu-wb-sub');
    expect(screen.getByText('same key, same number')).toHaveClass('ivu-wb-note');
  });
});

describe('app-only components (Design principles)', () => {
  it('Timeline writes the state as words, not colour alone', () => {
    render(
      <Timeline
        label="Application stages"
        events={[
          { id: '1', title: 'Received', state: 'done' },
          { id: '2', title: 'In review', state: 'now' },
          { id: '3', title: 'Decision', state: 'next' },
        ]}
      />,
    );
    const items = screen.getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('Done: Received');
    expect(items[1]).toHaveAttribute('aria-current', 'step');
    expect(within(items[1]!).getByText('Now')).toHaveClass('ivu-chip-info');
  });

  it('Dialog has a written Close button that closes it once', async () => {
    const onClose = vi.fn();
    render(
      <Dialog open title="Appeal this grade" onClose={onClose}>
        <p>Say why.</p>
      </Dialog>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Close', hidden: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Dialog Close in a browser closes the native dialog, which calls onClose once', async () => {
    const onClose = vi.fn();
    // jsdom has no HTMLDialogElement.close; this stands in for the browser's.
    const close = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute('open');
      this.dispatchEvent(new Event('close'));
    });
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      value: close,
      configurable: true,
    });
    render(
      <Dialog open title="Appeal this grade" onClose={onClose}>
        <p>Say why.</p>
      </Dialog>,
    );
    const dialog = screen.getByRole('dialog', { hidden: true }) as HTMLDialogElement;
    dialog.setAttribute('open', '');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close', hidden: true }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    delete (HTMLDialogElement.prototype as { close?: unknown }).close;
  });

  it('Pagination uses real secondary Buttons and disables the ends', async () => {
    const onChange = vi.fn();
    render(<Pagination page={1} pageCount={3} onChange={onChange} />);
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    const next = screen.getByRole('button', { name: 'Next' });
    expect(next).toHaveAttribute('class', 'ivu-btn');
    await userEvent.click(next);
    expect(onChange).toHaveBeenCalledWith(2);
  });
});
