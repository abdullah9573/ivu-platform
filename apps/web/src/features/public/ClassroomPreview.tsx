'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { AIBadge, StatusChip, Whiteboard, WhiteboardNode, WhiteboardNote } from '@/design-system';
import type { AvatarMedia, BoardStep } from '@/content/home';
import { useInView, usePageVisible, usePrefersReducedMotion } from './motion';

/** The example lesson the scene plays (`EXAMPLE_LESSON` in `src/content/home.ts`). */
export interface SceneLesson {
  title: string;
  /** One caption line per beat; beat 1 draws the first board step, and so on. */
  captions: readonly string[];
  question: string;
  answer: string;
  /** An earlier question and answer, shown from the start. */
  earlier: { question: string; answer: string };
  /** Suggested questions, shown while no new question is being asked. */
  suggestions: readonly string[];
}

/**
 * The loop, in beats. Beats 0 to 3 type one caption line each and draw the board step by step;
 * 4 a student asks the AI tutor and it types; 5 the answer shows; 6 the "Released by IVU
 * academics" stamp settles. Then it starts again. About 15 s in all.
 */
const BEAT_MS = [2000, 2400, 2400, 2600, 1600, 2200, 2400] as const;
/** The last beat: everything shown. Reduced motion shows only this state. */
export const FINAL_BEAT = BEAT_MS.length - 1;
/** Milliseconds per typed caption character. */
const TYPE_MS = 28;

/**
 * An AI-generated likeness as AVIF with a WebP fallback, its own width and height set so nothing
 * moves when it arrives. `priority` for the hero image only.
 */
export function Avatar({
  media,
  className,
  sizes,
  priority = false,
}: {
  media: AvatarMedia;
  className?: string;
  sizes?: string;
  priority?: boolean;
}) {
  return (
    <picture className={className}>
      {media.avifSrcSet ? (
        <source type="image/avif" srcSet={media.avifSrcSet} sizes={sizes} />
      ) : null}
      <img
        src={media.src}
        srcSet={media.srcSet}
        sizes={sizes}
        width={media.width}
        height={media.height}
        alt={media.alt}
        loading={priority ? 'eager' : 'lazy'}
        fetchPriority={priority ? 'high' : undefined}
        decoding="async"
      />
    </picture>
  );
}

/** Props of ClassroomPreview. */
export interface ClassroomPreviewProps {
  professor: AvatarMedia;
  classmates: readonly AvatarMedia[];
  lesson: SceneLesson;
  /** The whiteboard of the example lesson, drawn one step per caption beat. */
  board: readonly BoardStep[];
  /** A handwritten note on the whiteboard, drawn with the last step. */
  boardNote?: string;
}

/**
 * The hero's live virtual classroom: a still-image scene that plays a short example lesson in a
 * loop (owner decisions 2026-12-21: no video; AI-generated avatars; animated). The AI professor
 * speaks with a waveform, captions type in line by line in step with the whiteboard, classmates
 * raise a hand, the AI tutor types an answer, and the "Released by IVU academics" stamp settles.
 *
 * Accessibility: the loop has a Pause button (WCAG 2.2.2) and stops by itself when the scene is
 * off screen or the tab is hidden; with reduced motion it shows the final state and never moves.
 * The typed caption is hidden from screen readers, which get the whole example lesson once as a
 * short transcript instead. Before the page's script runs (and without script) the scene shows its
 * final state, so the board, the answer and the "Released by IVU academics" stamp are never
 * missing. Every AI
 * part keeps its AI label (Design principle 7) and every face says it is AI-generated.
 */
export function ClassroomPreview({
  professor,
  classmates,
  lesson,
  board,
  boardNote,
}: ClassroomPreviewProps) {
  const captionId = useId();
  const sceneRef = useRef<HTMLElement>(null);
  const reduced = usePrefersReducedMotion();
  const pageVisible = usePageVisible();
  const onScreen = useInView(sceneRef);
  const [userPaused, setUserPaused] = useState(false);
  // Escape hides the Pause button's tooltip until the pointer or focus leaves (WCAG 1.4.13).
  const [tipHidden, setTipHidden] = useState(false);
  const [beat, setBeat] = useState(0);
  const [typed, setTyped] = useState(0);
  // False on the server and before hydration: the markup then shows the final, complete state.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const still = reduced || !mounted;
  const playing = !still && !userPaused && pageVisible && onScreen;
  const shown = still ? FINAL_BEAT : beat;
  const captionIndex = Math.min(shown, lesson.captions.length - 1);
  const caption = lesson.captions[captionIndex] ?? '';
  const typedCount = still || shown >= lesson.captions.length ? caption.length : typed;

  // The next beat after this one's time; the loop wraps to 0.
  useEffect(() => {
    if (!playing) return;
    const t = window.setTimeout(() => {
      setBeat((b) => (b + 1) % BEAT_MS.length);
      setTyped(0);
    }, BEAT_MS[beat]);
    return () => window.clearTimeout(t);
  }, [playing, beat]);

  // Types the current caption line.
  useEffect(() => {
    if (!playing || typed >= caption.length) return;
    const t = window.setTimeout(() => setTyped((n) => n + 1), TYPE_MS);
    return () => window.clearTimeout(t);
  }, [playing, typed, caption.length]);

  const stepsDrawn = Math.min(shown, board.length);
  const handRaised = shown >= 3 && shown <= 4;
  const asking = shown >= 4;
  const tutorTyping = shown === 4;
  const answered = shown >= 5;
  const stamped = shown >= FINAL_BEAT;
  const speaking = shown < lesson.captions.length;

  return (
    <figure
      ref={sceneRef}
      className="classroom"
      aria-labelledby={captionId}
      data-playing={playing ? 'true' : 'false'}
    >
      <div className="classroom-window">
        <div className="classroom-bar">
          <span className="classroom-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <span className="classroom-live">
            <span className="classroom-live-dot" aria-hidden="true" />
            Live
          </span>
          <span className="classroom-title">{lesson.title}</span>
          <span className="classroom-example">Example lesson</span>
          <span className="classroom-cc">
            <span aria-hidden="true">CC</span> Captions on
          </span>
        </div>

        <div className="classroom-body">
          <div className="classroom-main">
            <div className="classroom-stage">
              <div className="classroom-prof" data-speaking={speaking ? 'true' : 'false'}>
                <Avatar
                  media={professor}
                  className="classroom-prof-img"
                  sizes="(width <= 640px) 40vw, 260px"
                  priority
                />
                <div className="classroom-prof-tag">
                  <AIBadge>AI professor</AIBadge>
                  <span className="classroom-wave" aria-hidden="true">
                    {[0, 1, 2, 3, 4].map((i) => (
                      <span key={i} />
                    ))}
                  </span>
                </div>
              </div>
              <div className="classroom-board">
                <Whiteboard label={`Whiteboard: ${board.map((b) => b.text).join(', then ')}`}>
                  {board.map((b, i) => (
                    <span
                      key={b.text}
                      className="classroom-step"
                      data-drawn={i < stepsDrawn ? 'true' : 'false'}
                    >
                      <WhiteboardNode kind={b.kind} sub={b.sub}>
                        {b.text}
                      </WhiteboardNode>
                    </span>
                  ))}
                  {boardNote ? (
                    <span
                      className="classroom-step"
                      data-drawn={stepsDrawn >= board.length ? 'true' : 'false'}
                    >
                      <WhiteboardNote>{boardNote}</WhiteboardNote>
                    </span>
                  ) : null}
                </Whiteboard>
              </div>
              <p className="classroom-caption" aria-hidden="true">
                {caption.slice(0, typedCount)}
                {typedCount < caption.length ? <span className="classroom-cursor" /> : null}
              </p>
              <ol className="ivu-visually-hidden" aria-label="Captions of the example lesson">
                {lesson.captions.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ol>
            </div>

            <ul className="classroom-people" aria-label="Classmates">
              {classmates.map((c, i) => (
                <li key={c.src} className="classroom-person">
                  <Avatar media={c} sizes="96px" />
                  {/* A visible mark as well as the alt text: this face is AI-generated. */}
                  <span className="classroom-ai-mark" aria-hidden="true">
                    AI
                  </span>
                  {i === 1 ? (
                    <span className="classroom-flag" data-on={handRaised ? 'true' : 'false'}>
                      Hand raised
                    </span>
                  ) : null}
                  {i === 2 ? (
                    <span className="classroom-flag" data-on={asking ? 'true' : 'false'}>
                      Asked the tutor
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
            {/* How results work, not a record: academics authorize the release of results
                (LMS-EXAM-06, AI-ASSESS-07); they do not check every mark. */}
            <div className="classroom-check" data-on={stamped ? 'true' : 'false'}>
              <span className="classroom-check-label">Results</span>
              <span className="classroom-stamp">
                <StatusChip tone="success">Released by IVU academics</StatusChip>
              </span>
            </div>
          </div>

          <div className="classroom-side">
            <div className="classroom-tutor">
              <AIBadge>AI tutor</AIBadge>
              <div className="classroom-chat">
                <span className="classroom-chat-note">Example lesson</span>
                <p className="classroom-q classroom-earlier">{lesson.earlier.question}</p>
                <p className="classroom-a classroom-earlier">{lesson.earlier.answer}</p>
                {/* The suggestions and the new exchange share one place, so the panel keeps its
                    size while one gives way to the other. */}
                <div className="classroom-chat-now">
                  <ul
                    className="classroom-suggest"
                    data-on={asking ? 'false' : 'true'}
                    aria-label="Suggested questions"
                  >
                    {lesson.suggestions.map((q) => (
                      <li key={q}>{q}</li>
                    ))}
                  </ul>
                  <div className="classroom-thread">
                    <p className="classroom-q" data-on={asking ? 'true' : 'false'}>
                      {lesson.question}
                    </p>
                    <span
                      className="classroom-typing"
                      data-on={tutorTyping ? 'true' : 'false'}
                      aria-hidden="true"
                    >
                      <span />
                      <span />
                      <span />
                    </span>
                    <p className="classroom-a" data-on={answered ? 'true' : 'false'}>
                      {lesson.answer}
                    </p>
                  </div>
                </div>
              </div>
              <span className="classroom-ask" aria-hidden="true">
                Ask about this lesson
              </span>
            </div>
          </div>
        </div>
        {/* WCAG 2.2.2: anything that moves on its own for more than 5 s needs a pause. A small
            round glass button in the window corner; the label shows on hover and focus. */}
        {still ? null : (
          <button
            type="button"
            className="classroom-toggle"
            aria-label={userPaused ? 'Play animation' : 'Pause animation'}
            data-tip={tipHidden ? 'hidden' : 'shown'}
            onClick={() => setUserPaused((p) => !p)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setTipHidden(true);
            }}
            onBlur={() => setTipHidden(false)}
            onMouseLeave={() => setTipHidden(false)}
          >
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              {userPaused ? (
                <path d="M5 3v10l8-5z" fill="currentColor" />
              ) : (
                <path d="M4.5 3h2.5v10H4.5zM9 3h2.5v10H9z" fill="currentColor" />
              )}
            </svg>
            <span className="classroom-tip" aria-hidden="true">
              {userPaused ? 'Play animation' : 'Pause animation'}
            </span>
          </button>
        )}
      </div>

      <figcaption id={captionId} className="classroom-figcaption">
        A preview of an IVU live class. All faces are AI-generated.
      </figcaption>
    </figure>
  );
}
