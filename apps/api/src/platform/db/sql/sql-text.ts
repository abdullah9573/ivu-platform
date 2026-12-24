// A small PostgreSQL text scanner shared by the migration-safety check and the
// cross-module guard. It understands line and block comments (nested), quoted
// identifiers, single-quoted strings (including E'' escapes) and dollar-quoted
// bodies, so a keyword inside a comment or a string is never mistaken for SQL.
// It is not a parser: callers use it to mask text and split statements only.

export interface MaskOptions {
  /**
   * When true, the contents of string literals and dollar-quoted bodies are
   * replaced by spaces too. Quoted identifiers ("schema"."table") are kept.
   */
  readonly maskLiterals: boolean;
}

type Segment =
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'comment'; readonly text: string }
  | {
      readonly kind: 'literal';
      readonly open: string;
      readonly body: string;
      readonly close: string;
    }
  | { readonly kind: 'separator' };

const DOLLAR_TAG = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/;

function isIdentifierChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_$]/.test(char);
}

/** The index just past a block comment that starts at `i` (nested comments count). */
function blockCommentEnd(sql: string, i: number): number {
  let depth = 0;
  let j = i;
  while (j < sql.length) {
    if (sql[j] === '/' && sql[j + 1] === '*') {
      depth += 1;
      j += 2;
    } else if (sql[j] === '*' && sql[j + 1] === '/') {
      depth -= 1;
      j += 2;
      if (depth === 0) break;
    } else {
      j += 1;
    }
  }
  return j;
}

/** The index just past a quoted identifier that starts at `i`. */
function quotedIdentifierEnd(sql: string, i: number): number {
  // "" inside is an escaped quote.
  let j = i + 1;
  while (j < sql.length) {
    if (sql[j] === '"') {
      if (sql[j + 1] === '"') {
        j += 2;
        continue;
      }
      j += 1;
      break;
    }
    j += 1;
  }
  return j;
}

/** A single-quoted string that starts at `i` (E'' escapes too) and where scanning goes on. */
function stringLiteral(sql: string, i: number): { segment: Segment; next: number } {
  const previous = sql[i - 1];
  const escapes =
    (previous === 'E' || previous === 'e') && !isIdentifierChar(sql[i - 2] ?? undefined);
  let j = i + 1;
  while (j < sql.length) {
    if (escapes && sql[j] === '\\') {
      j += 2;
      continue;
    }
    if (sql[j] === "'") {
      if (sql[j + 1] === "'") {
        j += 2;
        continue;
      }
      break;
    }
    j += 1;
  }
  const closed = j < sql.length;
  return {
    segment: { kind: 'literal', open: "'", body: sql.slice(i + 1, j), close: closed ? "'" : '' },
    next: closed ? j + 1 : j,
  };
}

/** A dollar-quoted body that starts at `i`, or undefined when no tag starts there. */
function dollarLiteral(sql: string, i: number): { segment: Segment; next: number } | undefined {
  const match = DOLLAR_TAG.exec(sql.slice(i));
  if (match === null) return undefined;
  const tag = match[0];
  const bodyStart = i + tag.length;
  const end = sql.indexOf(tag, bodyStart);
  const bodyEnd = end === -1 ? sql.length : end;
  return {
    segment: {
      kind: 'literal',
      open: tag,
      body: sql.slice(bodyStart, bodyEnd),
      close: end === -1 ? '' : tag,
    },
    next: end === -1 ? sql.length : end + tag.length,
  };
}

/** Splits SQL text into code, comments, literals and statement separators. */
function scan(sql: string): Segment[] {
  const segments: Segment[] = [];
  let code = '';
  let i = 0;
  const flushCode = (): void => {
    if (code !== '') segments.push({ kind: 'code', text: code });
    code = '';
  };
  const literal = (found: { segment: Segment; next: number }): void => {
    flushCode();
    segments.push(found.segment);
    i = found.next;
  };

  while (i < sql.length) {
    const char = sql[i];
    const next = sql[i + 1];

    if (char === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length : end;
      flushCode();
      segments.push({ kind: 'comment', text: sql.slice(i, stop) });
      i = stop;
      continue;
    }

    if (char === '/' && next === '*') {
      const j = blockCommentEnd(sql, i);
      flushCode();
      segments.push({ kind: 'comment', text: sql.slice(i, j) });
      i = j;
      continue;
    }

    if (char === '"') {
      // Quoted identifier: kept as code.
      const j = quotedIdentifierEnd(sql, i);
      code += sql.slice(i, j);
      i = j;
      continue;
    }

    if (char === "'") {
      literal(stringLiteral(sql, i));
      continue;
    }

    if (char === '$' && !isIdentifierChar(sql[i - 1])) {
      const found = dollarLiteral(sql, i);
      if (found !== undefined) {
        literal(found);
        continue;
      }
    }

    if (char === ';') {
      flushCode();
      segments.push({ kind: 'separator' });
      i += 1;
      continue;
    }

    code += char;
    i += 1;
  }
  flushCode();
  return segments;
}

function blank(text: string): string {
  return text.replace(/[^\n]/g, ' ');
}

function render(segments: readonly Segment[], options: MaskOptions): string {
  return segments
    .map((segment) => {
      switch (segment.kind) {
        case 'code':
          return segment.text;
        case 'comment':
          return blank(segment.text);
        case 'literal':
          return (
            segment.open +
            (options.maskLiterals ? blank(segment.body) : segment.body) +
            segment.close
          );
        case 'separator':
          return ';';
      }
    })
    .join('');
}

/**
 * Returns the SQL with comments replaced by spaces (and, if asked, literal
 * bodies too). Offsets and line breaks are kept.
 */
export function maskSql(sql: string, options: MaskOptions): string {
  return render(scan(sql), options);
}

/**
 * Splits SQL text into statements on top-level semicolons. Each returned
 * statement is the original text (comments included), trimmed. Statements
 * that hold only comments or white space are dropped.
 */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current: Segment[] = [];
  const flush = (): void => {
    const original = current
      .map((segment) =>
        segment.kind === 'comment' ? segment.text : render([segment], { maskLiterals: false }),
      )
      .join('');
    const withoutComments = current
      .filter((segment) => segment.kind !== 'comment')
      .map((segment) => render([segment], { maskLiterals: false }))
      .join('');
    if (withoutComments.trim() !== '') statements.push(original.trim());
    current = [];
  };
  for (const segment of scan(sql)) {
    if (segment.kind === 'separator') {
      flush();
    } else {
      current.push(segment);
    }
  }
  flush();
  return statements;
}
