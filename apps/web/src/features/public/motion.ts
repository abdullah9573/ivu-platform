'use client';

import { useEffect, useState, useSyncExternalStore, type RefObject } from 'react';

/*
 * Motion helpers for the public site: CSS transitions driven by a few lines of browser API, no
 * animation library (owner decision 2026-12-21: prefer CSS and IntersectionObserver when they give
 * the same quality). Every helper respects `prefers-reduced-motion` and falls back to the final,
 * static state when a browser API is missing.
 */

const REDUCE = '(prefers-reduced-motion: reduce)';

function subscribeReduce(onChange: () => void) {
  if (typeof window === 'undefined' || !window.matchMedia) return () => undefined;
  const mq = window.matchMedia(REDUCE);
  mq.addEventListener?.('change', onChange);
  return () => mq.removeEventListener?.('change', onChange);
}

/** True when the visitor asked for less motion. The server renders the animated version. */
export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribeReduce,
    () => (window.matchMedia ? window.matchMedia(REDUCE).matches : false),
    () => false,
  );
}

function subscribeVisibility(onChange: () => void) {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
}

/** False while the browser tab is hidden, so loops stop using the battery. */
export function usePageVisible(): boolean {
  return useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState !== 'hidden',
    () => true,
  );
}

/**
 * True while the element is on screen. Without IntersectionObserver it stays true, so nothing is
 * stuck hidden.
 */
export function useInView(ref: RefObject<Element | null>, rootMargin = '0px'): boolean {
  const [inView, setInView] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => setInView(entries.some((e) => e.isIntersecting)),
      {
        rootMargin,
      },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [ref, rootMargin]);
  return inView;
}

/**
 * Scroll reveal: every `[data-reveal]` element inside `root` fades and rises into place the first
 * time it comes on screen (CSS in `public-site.css`, `.reveal-on`). The class that hides elements
 * is added only here, in the browser, when IntersectionObserver exists and motion is allowed; so
 * without script, in tests and with reduced motion, everything simply shows.
 */
export function useRevealOnScroll(root: RefObject<HTMLElement | null>, reduced: boolean) {
  useEffect(() => {
    const el = root.current;
    if (!el || reduced || typeof IntersectionObserver === 'undefined') return;
    const targets = [...el.querySelectorAll<HTMLElement>('[data-reveal]')];
    el.classList.add('reveal-on');
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.classList.add('is-in');
          io.unobserve(entry.target);
        }
      },
      { rootMargin: '0px 0px -10% 0px', threshold: 0.12 },
    );
    targets.forEach((t) => io.observe(t));
    return () => {
      io.disconnect();
      el.classList.remove('reveal-on');
    };
  }, [root, reduced]);
}

/**
 * Scroll progress through an element, 0 to 1, written to its `--progress` CSS variable (no React
 * state, so no re-render per frame). Used for the timeline line, which grows as a transform. With
 * reduced motion, or without the browser API, the line shows full.
 */
export function useScrollProgress(ref: RefObject<HTMLElement | null>, reduced: boolean) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (reduced || typeof window.requestAnimationFrame !== 'function') {
      el.style.setProperty('--progress', '1');
      return;
    }
    let frame = 0;
    const update = () => {
      frame = 0;
      const r = el.getBoundingClientRect();
      const view = window.innerHeight || 1;
      // 0 when the top reaches 75% of the screen, 1 when the bottom reaches 55%.
      const start = view * 0.75;
      const end = view * 0.55;
      const total = r.height + (start - end);
      const done = Math.min(1, Math.max(0, (start - r.top) / (total || 1)));
      el.style.setProperty('--progress', done.toFixed(3));
    };
    const onScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(update);
    };
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [ref, reduced]);
}
