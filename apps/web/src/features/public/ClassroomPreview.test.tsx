import { act, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import userEvent from '@testing-library/user-event';
import { CLASSMATES, EXAMPLE_LESSON, HOME_PORTRAIT } from '@/content/home';
import { violations } from '@/test-utils/axe';
import { ClassroomPreview } from './ClassroomPreview';

const BOARD = [
  { kind: 'input', text: 'Key' },
  { kind: 'process', text: 'Hash function' },
  { kind: 'result', text: 'Place 3' },
] as const;

function scene() {
  return render(
    <ClassroomPreview
      professor={HOME_PORTRAIT}
      classmates={CLASSMATES}
      lesson={EXAMPLE_LESSON}
      board={BOARD}
      boardNote="same key, same place"
    />,
  );
}

/** Makes the browser report `prefers-reduced-motion: reduce` for one test. */
function preferReducedMotion() {
  const original = window.matchMedia;
  window.matchMedia = (query: string) =>
    ({
      matches: query.includes('reduce'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }) as unknown as MediaQueryList;
  return () => {
    window.matchMedia = original;
  };
}

describe('ClassroomPreview', () => {
  it('labels every AI part, the example lesson and every face (Design principle 7)', () => {
    scene();
    expect(screen.getByText('AI professor', { selector: '.ivu-chip-ai' })).toBeInTheDocument();
    expect(screen.getByText('AI tutor')).toHaveClass('ivu-chip-ai');
    expect(screen.getAllByText('Example lesson').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Released by IVU academics')).toHaveClass('ivu-chip-success');
    expect(
      screen.getByRole('figure', {
        name: 'A preview of an IVU live class. All faces are AI-generated.',
      }),
    ).toBeVisible();
    expect(
      screen.getByRole('group', { name: 'Whiteboard: Key, then Hash function, then Place 3' }),
    ).toBeVisible();
    // Every face is an AI-generated likeness, and says so (owner decisions 2026-12-21).
    const faces = screen.getAllByRole('img');
    expect(faces).toHaveLength(1 + CLASSMATES.length);
    for (const face of faces) expect(face.getAttribute('alt')).toMatch(/AI-generated likeness/);
    expect(
      screen.getByRole('img', { name: 'AI professor (an AI-generated likeness)' }),
    ).toHaveAttribute('fetchpriority', 'high');
    expect(document.querySelector('video')).toBeNull();
  });

  it('serves every face from our own site, as AVIF with a WebP fallback and a fixed size', () => {
    scene();
    for (const img of document.querySelectorAll('img')) {
      expect(img.getAttribute('src')).toMatch(/^\/media\/home\/ai-[\w-]+\.webp$/);
      expect(img).toHaveAttribute('width');
      expect(img).toHaveAttribute('height');
    }
    for (const source of document.querySelectorAll('source')) {
      expect(source).toHaveAttribute('type', 'image/avif');
      for (const part of (source.getAttribute('srcset') ?? '').split(',')) {
        expect(part.trim()).toMatch(/^\/media\/home\/ai-[\w-]+\.avif( \d+w)?$/);
      }
    }
  });

  it('plays the lesson: captions type in and the board draws step by step', () => {
    vi.useFakeTimers();
    try {
      scene();
      const drawn = () =>
        [...document.querySelectorAll('.classroom-step')].filter(
          (s) => s.getAttribute('data-drawn') === 'true',
        ).length;
      expect(drawn()).toBe(0);
      expect(document.querySelector('.classroom-check')).toHaveAttribute('data-on', 'false');
      act(() => vi.advanceTimersByTime(2100));
      expect(drawn()).toBe(1);
      // The caption types; screen readers get the whole lesson once, as a transcript.
      const transcript = screen.getByRole('list', { name: 'Captions of the example lesson' });
      expect(transcript).toHaveClass('ivu-visually-hidden');
      expect(transcript.querySelectorAll('li')).toHaveLength(EXAMPLE_LESSON.captions.length);
      expect(document.querySelector('.classroom-caption')).toHaveAttribute('aria-hidden', 'true');
      act(() => vi.advanceTimersByTime(2500));
      act(() => vi.advanceTimersByTime(2500));
      expect(drawn()).toBe(4);
      // Each beat schedules the next after it renders, so time moves one beat at a time.
      for (const ms of [2700, 1700, 2300]) act(() => vi.advanceTimersByTime(ms));
      expect(document.querySelector('.classroom-check')).toHaveAttribute('data-on', 'true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('without script the server markup shows the finished scene: board, answer and release stamp', () => {
    const html = renderToString(
      <ClassroomPreview
        professor={HOME_PORTRAIT}
        classmates={CLASSMATES}
        lesson={EXAMPLE_LESSON}
        board={BOARD}
        boardNote="same key, same place"
      />,
    );
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(doc.querySelectorAll('.classroom-step[data-drawn="false"]')).toHaveLength(0);
    expect(doc.querySelector('.classroom-thread .classroom-a')?.getAttribute('data-on')).toBe(
      'true',
    );
    expect(doc.querySelector('.classroom-check')?.getAttribute('data-on')).toBe('true');
    expect(doc.querySelector('.classroom-caption')?.textContent).toBe(
      EXAMPLE_LESSON.captions.at(-1),
    );
  });

  it('keeps the tutor chat full: an earlier exchange from the start, then suggestions', () => {
    vi.useFakeTimers();
    try {
      scene();
      // The earlier exchange shows from the first beat, so the panel is never empty.
      expect(screen.getByText(EXAMPLE_LESSON.earlier.question)).toBeVisible();
      expect(screen.getByText(EXAMPLE_LESSON.earlier.answer)).toBeVisible();
      const suggest = screen.getByRole('list', { name: 'Suggested questions' });
      expect(suggest).toHaveAttribute('data-on', 'true');
      for (const ms of [2100, 2500, 2500, 2700]) act(() => vi.advanceTimersByTime(ms));
      // A new question gives the suggestions' place to the new exchange.
      expect(suggest).toHaveAttribute('data-on', 'false');
      expect(document.querySelector('.classroom-thread .classroom-q')).toHaveAttribute(
        'data-on',
        'true',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('has a Pause button that stops the loop (WCAG 2.2.2)', async () => {
    scene();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Pause animation' }));
    expect(screen.getByRole('figure')).toHaveAttribute('data-playing', 'false');
    await user.click(screen.getByRole('button', { name: 'Play animation' }));
    expect(screen.getByRole('figure')).toHaveAttribute('data-playing', 'true');
  });

  it('the Pause button keeps its name in a tooltip that Escape dismisses (WCAG 1.4.13)', async () => {
    scene();
    const user = userEvent.setup();
    const button = screen.getByRole('button', { name: 'Pause animation' });
    button.focus();
    await user.keyboard('{Escape}');
    expect(button).toHaveAttribute('data-tip', 'hidden');
    await user.tab();
    expect(button).toHaveAttribute('data-tip', 'shown');
  });

  it('with reduced motion shows the finished scene, still, with no Pause button', () => {
    const restore = preferReducedMotion();
    try {
      scene();
      expect(screen.getByRole('figure')).toHaveAttribute('data-playing', 'false');
      expect(document.querySelectorAll('.classroom-step[data-drawn="false"]')).toHaveLength(0);
      expect(document.querySelector('.classroom-check')).toHaveAttribute('data-on', 'true');
      expect(document.querySelector('.classroom-thread .classroom-a')).toHaveAttribute(
        'data-on',
        'true',
      );
      expect(screen.queryByRole('button', { name: /animation/ })).toBeNull();
    } finally {
      restore();
    }
  });

  it('hides the pictured window dots, typing dots and tutor input from screen readers', () => {
    scene();
    expect(document.querySelector('.classroom-dots')).toHaveAttribute('aria-hidden', 'true');
    expect(document.querySelector('.classroom-typing')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText('Ask about this lesson')).toHaveAttribute('aria-hidden', 'true');
    expect(document.querySelector('input, textarea')).toBeNull();
  });

  it('has no automated accessibility violations', async () => {
    const { container } = scene();
    expect(await violations(container)).toEqual([]);
  });
});
