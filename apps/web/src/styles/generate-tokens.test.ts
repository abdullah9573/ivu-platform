import fs from 'node:fs';
import path from 'node:path';
import {
  buildThemeCss,
  buildTokensCss,
  pxToRem,
  typeStyles,
  type TokensJson,
} from './generate-tokens';

const web = path.resolve(import.meta.dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(web, p), 'utf8');
const tokens = JSON.parse(
  fs.readFileSync(path.resolve(web, '../../Design/IVU design system/tokens.json'), 'utf8'),
) as TokensJson;
const tokensCss = buildTokensCss(tokens);
const themeCss = buildThemeCss(tokens);

/** The value of one custom property in generated CSS, without its comment. */
function prop(css: string, name: string): string | undefined {
  const lines = css.split('\n');
  const start = lines.findIndex((l) => l.trimStart().startsWith(`--${name}:`));
  if (start < 0) return undefined;
  // A long value may continue on the next lines, so read up to the first semicolon.
  const rest = lines.slice(start).join(' ').trimStart().slice(`--${name}:`.length);
  const end = rest.indexOf(';');
  return end < 0 ? undefined : rest.slice(0, end).trim();
}

/** The declarations of the rule whose selector line is exactly `<selector> {`. */
function ruleBody(css: string, selector: string): string {
  const lines = css.split('\n');
  const start = lines.indexOf(`${selector} {`);
  if (start < 0) return '';
  const end = lines.indexOf('}', start);
  return lines.slice(start + 1, end).join('\n');
}

describe('token generator', () => {
  it('matches the committed tokens.css and theme.css (run `pnpm --filter @ivu/web tokens`)', () => {
    expect(read('src/styles/tokens.css')).toBe(tokensCss);
    expect(read('src/styles/theme.css')).toBe(themeCss);
  });

  it('scopes colours to the light theme like the Design tokens.css', () => {
    expect(tokensCss).toContain(":root,\n[data-theme='light'] {");
  });

  it('writes every colour with its value and its usage comment', () => {
    for (const c of tokens.color.tokens) {
      const v = typeof c.value === 'string' ? c.value : '';
      expect(tokensCss).toContain(`--${c.name}: ${v.toLowerCase()}; /* ${c.usage} */`);
    }
  });

  it('writes the 13 type tokens in rem that equal the Design px sizes', () => {
    const styles = typeStyles(tokens);
    expect(styles).toHaveLength(13);
    for (const s of styles) {
      const value = prop(tokensCss, `text-${s.name}`);
      const rem = Number(/ ([\d.]+)rem\//.exec(value ?? '')?.[1]);
      expect(`${rem * 16}px`).toBe(s.fontSize);
      expect(value).toBe(`${s.fontWeight} ${rem}rem/${s.lineHeight} var(--font-${s.family})`);
    }
    expect(prop(tokensCss, 'text-section-title')).toBe('600 1.25rem/1.3 var(--font-sans)');
    expect(prop(tokensCss, 'text-page-title')).toBe('600 2rem/1.2 var(--font-serif)');
  });

  it('writes one class per type style, with no letter-spacing', () => {
    for (const s of typeStyles(tokens)) {
      const rule = ruleBody(tokensCss, `.${s.name}`);
      expect(rule).toContain(`font-family: var(--font-${s.family});`);
      expect(rule).toContain(`font-size: ${pxToRem(s.fontSize)};`);
      expect(rule).toContain(`font-weight: ${s.fontWeight};`);
      expect(rule).toContain('letter-spacing: 0;');
    }
  });

  it('keeps 44px controls at the default size, in rem so they scale', () => {
    expect(prop(tokensCss, 'control-height')).toBe('2.75rem');
    expect(prop(tokensCss, 'control-height-lg')).toBe('3rem');
    // Layout sizes do not follow the text size.
    expect(prop(tokensCss, 'sidebar-width')).toBe('248px');
    expect(prop(tokensCss, 'space-4')).toBe('16px');
  });

  it('converts px to rem on a 16px base', () => {
    expect(pxToRem('15px')).toBe('0.9375rem');
    expect(pxToRem('13px')).toBe('0.8125rem');
    expect(pxToRem('52px')).toBe('3.25rem');
    expect(pxToRem('1.5')).toBe('1.5');
  });
});

describe('Tailwind theme', () => {
  const theme = themeCss.slice(themeCss.indexOf('@theme inline {'));

  it("removes all of Tailwind's defaults first", () => {
    expect(theme).toMatch(/^@theme inline \{\n {2}--\*: initial;/);
  });

  it('has only Design tokens: no shadows but none, no tracking, leading or text sizes', () => {
    const names = [...theme.matchAll(/^\s*--([a-z0-9-]+):/gm)].map((m) => m[1]);
    for (const n of names) {
      expect(n).toMatch(/^(color|spacing|radius|shadow-none|font)(-|$)/);
    }
    expect(names.filter((n) => n?.startsWith('radius-'))).toEqual([
      'radius-sm',
      'radius-md',
      'radius-lg',
      'radius-xl',
      'radius-pill',
    ]);
  });

  it('never points a variable at itself', () => {
    for (const m of themeCss.matchAll(/^\s*--([a-z0-9-]+):\s*([^;]+);/gm)) {
      expect(m[2]).not.toContain(`var(--${m[1]})`);
    }
  });

  it('maps every Design colour and spacing step', () => {
    for (const c of tokens.color.tokens)
      expect(theme).toContain(`--color-${c.name}: var(--${c.name});`);
    for (const s of tokens.spacing.tokens) {
      expect(theme).toContain(`--${s.name.replace('space-', 'spacing-')}: var(--${s.name});`);
    }
  });

  it('uses the self-hosted fonts from next/font', () => {
    expect(prop(themeCss, 'font-sans')).toBe(
      "var(--ff-sans), system-ui, -apple-system, 'Segoe UI', sans-serif",
    );
    expect(prop(themeCss, 'font-serif')).toBe('var(--ff-serif), Georgia, serif');
    expect(prop(themeCss, 'font-hand')).toBe("var(--ff-hand), 'Comic Sans MS', cursive");
  });
});
