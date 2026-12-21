import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { TestRouter } from '@/test-utils/test-router';
import { AuthProvider } from '@/features/auth/AuthContext';
import { signInAs } from '@/test-utils/session';
import { mockApi } from '@/mocks/server';
import { ExamPage } from './ExamPage';
import { LiveClassPage } from './LiveClassPage';

function setup(path: string, pattern: string, element: ReactNode) {
  signInAs('student', { personId: 'p-student' });
  render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter initial={path} routes={[{ pattern, element }]} />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

describe('exam', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it('LMS-EXAM-02: sends the answers and then removes the saved attempt', async () => {
    setup('/exam/cs210-quiz4', '/exam/:id', <ExamPage />);
    await userEvent.click(await screen.findByLabelText('Primary key'));
    await userEvent.click(screen.getByRole('button', { name: 'Question 3' }));
    await userEvent.click(screen.getByRole('button', { name: 'Review my answers' }));
    await userEvent.click(screen.getByRole('button', { name: 'Finish exam' }));
    expect(
      await screen.findByRole('heading', { name: 'You finished the exam' }),
    ).toBeInTheDocument();
    expect(localStorage.getItem('ivu-exam-p-student-cs210-quiz4')).toBeNull();
  });

  it('LMS-EXAM-02: sends the answers when the time is already over', async () => {
    // The server's end time is already in the past.
    sessionStorage.setItem('ivu-mock-exam-end-cs210-quiz4', '2020-01-01T00:00:00Z');
    setup('/exam/cs210-quiz4', '/exam/:id', <ExamPage />);
    expect(
      await screen.findByRole('heading', { name: 'You finished the exam' }),
    ).toBeInTheDocument();
  });

  it('LMS-EXAM-02: resends with the same key after a reload', async () => {
    // The first answer to the submission is lost, so the page cannot know it arrived.
    const send = vi.spyOn(mockApi, 'submitExam').mockRejectedValueOnce(new Error('lost'));
    const finish = async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'Question 3' }));
      await userEvent.click(screen.getByRole('button', { name: 'Review my answers' }));
      await userEvent.click(screen.getByRole('button', { name: 'Finish exam' }));
    };
    setup('/exam/cs210-quiz4', '/exam/:id', <ExamPage />);
    await userEvent.click(await screen.findByLabelText('Primary key'));
    await finish();
    expect(await screen.findByText('Your answers were not sent.')).toBeInTheDocument();
    cleanup();
    setup('/exam/cs210-quiz4', '/exam/:id', <ExamPage />);
    await finish();
    expect(
      await screen.findByRole('heading', { name: 'You finished the exam' }),
    ).toBeInTheDocument();
    expect(send.mock.calls[1]?.[2]).toBe(send.mock.calls[0]?.[2]);
    send.mockRestore();
  });

  it('focus mode: the exam header gives a clear way out that goes to the review step', async () => {
    setup('/exam/cs210-quiz4', '/exam/:id', <ExamPage />);
    const header = (await screen.findByRole('timer', { name: 'Time left' })).closest('header');
    await userEvent.click(within(header!).getByRole('button', { name: 'Finish exam' }));
    expect(screen.getByRole('heading', { name: 'Review your answers' })).toHaveFocus();
    // Only the review step's button sends; the header one is gone so there is no second one.
    expect(screen.getAllByRole('button', { name: 'Finish exam' })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Go back to questions' }));
    expect(screen.getByRole('region', { name: 'Question 1' })).toHaveFocus();
  });

  it('says plainly when the exam does not exist', async () => {
    setup('/exam/nothing', '/exam/:id', <ExamPage />);
    expect(await screen.findByText('We could not find this.')).toBeInTheDocument();
  });
});

describe('live class', () => {
  it('focus mode: the header gives a clear way out of the class', async () => {
    setup('/live/cs201', '/live/:id', <LiveClassPage />);
    expect(await screen.findByRole('link', { name: 'Leave class' })).toHaveAttribute(
      'href',
      expect.stringMatching(/^\/app\/courses\//),
    );
  });

  it('adds a sent question to the queue and refuses an empty one', async () => {
    setup('/live/cs201', '/live/:id', <LiveClassPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Send my question' }));
    expect(screen.getByText('Type your question first.')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Ask a question'), 'Why slot 3?');
    await userEvent.click(screen.getByRole('button', { name: 'Send my question' }));
    expect(await screen.findByText('Why slot 3?')).toBeInTheDocument();
  });

  it('REG-06: text-only mode keeps the whiteboard steps and note as plain text', async () => {
    setup('/live/cs201', '/live/:id', <LiveClassPage />);
    const note = 'Two keys can land in slot 3. We call that a collision.';
    expect(await screen.findByText(note)).toHaveClass('ivu-wb-note');
    await userEvent.click(screen.getByLabelText('Text only (uses less data)'));
    const board = screen.getByRole('region', { name: 'Whiteboard' });
    expect(board.querySelector('.ivu-board')).toBeNull();
    const steps = within(board).getAllByRole('listitem');
    expect(steps.map((s) => s.textContent)).toEqual([
      "Key ('example')",
      'Function (hash(key) mod 8)',
      'Index (slot 3)',
    ]);
    expect(within(board).getByText(note)).not.toHaveClass('ivu-wb-note');
  });
});
