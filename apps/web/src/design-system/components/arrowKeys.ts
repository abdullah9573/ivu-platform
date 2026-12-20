import type { KeyboardEvent } from 'react';

/** Arrow, Home and End keys move inside a group of tabs or radio buttons, which is one tab stop. */
export function onArrowKeys(e: KeyboardEvent<HTMLElement>) {
  const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
  const at = items.indexOf(e.target as HTMLButtonElement);
  if (at < 0) return;
  const step: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
  const by = step[e.key];
  let next: number;
  if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = items.length - 1;
  else if (by !== undefined) next = (at + by + items.length) % items.length;
  else return;
  e.preventDefault();
  items[next]?.focus();
  items[next]?.click();
}
