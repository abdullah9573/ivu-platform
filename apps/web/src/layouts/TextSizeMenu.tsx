'use client';

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { TextSizeControl } from '@/design-system';

/**
 * The Text size control for the public site, folded into one compact "Aa" button (owner decision
 * 2026-12-21: the three visible size buttons looked like developer controls). The feature stays,
 * because low-vision readers need it (Design README, readable for every age; SRS accessibility
 * goals): the button opens a small popover with the same Small / Medium / Large radio group,
 * which saves the choice as before.
 *
 * Keyboard: opening moves focus to the chosen size; arrow keys move between sizes (the radio
 * group's own behaviour); Escape closes and returns focus to the button; a click outside closes
 * it, and so does focus moving out of it, so the open panel never covers the next focused item
 * (WCAG 2.4.11).
 */
export function TextSizeMenu() {
  const [open, setOpen] = useState(false);
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const wrapper = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus();
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!panel.current?.contains(t) && !button.current?.contains(t)) setOpen(false);
    };
    // Closes only when focus lands outside: a click on a size never closes it first, even in
    // browsers that do not focus a clicked button (Safari, Firefox on macOS).
    const onFocusIn = (e: FocusEvent) => {
      if (!wrapper.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [open]);

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape' && open) {
      // Handled here, so the phone Menu around it stays open.
      e.stopPropagation();
      setOpen(false);
      button.current?.focus();
    }
  }

  return (
    <div ref={wrapper} className="pub-textsize" onKeyDown={onKeyDown}>
      <button
        ref={button}
        type="button"
        className="pub-textsize-button"
        aria-label="Text size"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
      >
        <span aria-hidden="true">
          A<small>a</small>
        </span>
        <span className="pub-textsize-name" aria-hidden="true">
          Text size
        </span>
      </button>
      <div
        id={id}
        ref={panel}
        className="pub-textsize-panel"
        data-open={open ? 'true' : 'false'}
        hidden={!open}
      >
        <TextSizeControl />
      </div>
    </div>
  );
}
