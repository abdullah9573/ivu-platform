import fs from 'node:fs';
import path from 'node:path';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TextSizeControl } from './Shell';

const src = path.resolve(import.meta.dirname, '../..');
const css = (p: string) => fs.readFileSync(path.join(src, p), 'utf8');
const STYLESHEETS = [
  'design-system/components.css',
  'design-system/app-components.css',
  'design-system/shell.css',
  'styles/pages.css',
  'styles/globals.css',
  'styles/tokens.css',
];

/**
 * The size in px a rem value gets at a text scale, as the browser computes it from
 * `html { font-size: calc(16px * var(--text-scale, 1)) }` in globals.css.
 */
function computedPx(rem: string, scale = 1): number {
  const m = /^([\d.]+)rem$/.exec(rem);
  if (!m) throw new Error(`not a rem value: ${rem}`);
  return Number(m[1]) * 16 * scale;
}

/** The font size and height a rule in components.css sets, as written. */
function ruleOf(selector: string): string {
  const all = css('design-system/components.css');
  const start = all.indexOf(`\n${selector} {`);
  if (start < 0) throw new Error(`no rule ${selector}`);
  return all.slice(start, all.indexOf('}', start));
}
function fontSizeOf(selector: string): string {
  const rule = ruleOf(selector);
  const size = /font-size:\s*([\d.]+rem)/.exec(rule) ?? /font:[^;]*?([\d.]+rem)/.exec(rule);
  if (!size?.[1]) throw new Error(`no font size in ${selector}`);
  return size[1];
}

afterEach(() => {
  document.documentElement.style.removeProperty('--text-scale');
  window.localStorage.clear();
});

describe('Text size control (Design principle 6)', () => {
  it('sets the page text scale and remembers the choice', async () => {
    render(<TextSizeControl />);
    expect(document.documentElement.style.getPropertyValue('--text-scale')).toBe('1');
    await userEvent.click(screen.getByRole('radio', { name: 'Large' }));
    expect(document.documentElement.style.getPropertyValue('--text-scale')).toBe('1.125');
    expect(window.localStorage.getItem('ivu-text-size')).toBe('Large');
    await userEvent.click(screen.getByRole('radio', { name: 'Small' }));
    expect(document.documentElement.style.getPropertyValue('--text-scale')).toBe('0.9375');
  });

  it('drives the root font size, so every rem size follows it', () => {
    expect(css('styles/globals.css')).toContain('font-size: calc(16px * var(--text-scale, 1));');
  });

  it('writes no font size in px, so no text is left at a fixed size', () => {
    for (const file of STYLESHEETS) {
      const body = css(file).replace(/\/\*[\s\S]*?\*\//g, '');
      expect(body, file).not.toMatch(/font-size:\s*[\d.]+px/);
      expect(body, file).not.toMatch(/font:[^;]*\b[\d.]+px/);
    }
  });

  it('writes button, input, chip and table text in rem equal to the Design px sizes', () => {
    const cases: [string, number][] = [
      ['.ivu-btn', 15],
      ['.ivu-btn-lg', 16],
      ['.ivu-chip', 14],
      ['.ivu-table', 15],
      ['.ivu-nav', 15],
      ['.ivu-banner', 15],
      ['.ivu-input', 16],
    ];
    for (const [selector, px] of cases) {
      expect(computedPx(fontSizeOf(selector), 1), selector).toBe(px);
    }
  });

  it('writes control heights in rem that are 44px (48px for inputs) at the default size', () => {
    const tokens = css('styles/tokens.css');
    const control = /--control-height:\s*([\d.]+rem)/.exec(tokens)?.[1] ?? '';
    expect(computedPx(control, 1)).toBe(44);
    expect(ruleOf('.ivu-btn')).toContain('min-height: var(--control-height);');
    expect(ruleOf('.ivu-nav')).toContain('min-height: var(--control-height);');
    const input = /height:\s*([\d.]+rem)/.exec(ruleOf('.ivu-input'))?.[1] ?? '';
    expect(computedPx(input, 1)).toBe(48);
    const tab = /height:\s*([\d.]+rem)/.exec(ruleOf('.ivu-seg button'))?.[1] ?? '';
    expect(computedPx(tab, 1)).toBe(44);
  });
});
