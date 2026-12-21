import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/*
 * A simple lint over the screens' source: the Design voice rules that a regular expression can
 * check (Design README, Voice and content, Type). It reads screen code, layouts, mock data that
 * screens show, the home page content, and the page styles; tests are left out.
 */
const SRC = path.resolve(import.meta.dirname, '..');
const ROOTS = ['features', 'layouts', 'mocks', 'lib', 'app', 'content', 'styles/pages.css'];

function files(p: string): string[] {
  const full = path.join(SRC, p);
  if (statSync(full).isFile()) return [p];
  return readdirSync(full).flatMap((n) => files(path.join(p, n)));
}

const sources = ROOTS.flatMap(files)
  .filter((f) => /\.(tsx?|css)$/.test(f) && !/\.test\.tsx?$/.test(f))
  .map((f) => ({ file: f, text: readFileSync(path.join(SRC, f), 'utf8') }));

/** Each line that matches, as "file:line: text", so a failure says where to look. */
function hits(re: RegExp, only?: RegExp): string[] {
  return sources
    .filter((s) => !only || only.test(s.file))
    .flatMap((s) =>
      s.text
        .split('\n')
        .map((line, i) => (re.test(line) ? `${s.file}:${i + 1}: ${line.trim()}` : ''))
        .filter(Boolean),
    );
}

describe('UI copy follows the Design voice rules', () => {
  it('reads the screen sources', () => {
    expect(sources.length).toBeGreaterThan(50);
  });

  it('has no exclamation marks in text (only whiteboard notes may have them)', () => {
    // A letter followed by "!" and then a space, quote, tag or line end: text, not `a!.b` or `!==`.
    expect(hits(/[A-Za-z.]![\s'"`<]|[A-Za-z]!$/, /\.tsx?$/)).toEqual([]);
  });

  it('writes "and", not "&", in text', () => {
    expect(hits(/'[^'\n]* & [^'\n]*'|>[^<>{}\n]* & [^<>{}\n]*</, /\.tsx?$/)).toEqual([]);
  });

  it('has no emoji', () => {
    expect(hits(/\p{Extended_Pictographic}/u)).toEqual([]);
  });

  it('has no uppercase labels and no letter-spacing', () => {
    expect(hits(/\b(uppercase|tracking-[\w-]+)\b/, /\.tsx?$/)).toEqual([]);
    expect(hits(/text-transform:\s*uppercase|letter-spacing:\s*(?!0\b|normal)/)).toEqual([]);
  });

  it('formats dates through the shared formatter in lib/format.ts', () => {
    expect(
      hits(/new Intl\.DateTimeFormat|toLocale(Date|Time)?String/, /^(features|layouts)\//).filter(
        // A month heading has no day, so the day formatter does not apply.
        (h) => !h.includes("month: 'long', year: 'numeric'"),
      ),
    ).toEqual([]);
  });
});
