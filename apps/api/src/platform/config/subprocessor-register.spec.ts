import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  configSchema,
  LOCAL_ACCOUNTING_EXPORT_PROVIDERS,
  LOCAL_EMAIL_PROVIDERS,
  LOCAL_ESIGNATURE_PROVIDERS,
  LOCAL_MALWARE_SCANNERS,
  LOCAL_PAYMENT_PROVIDERS,
  LOCAL_VIDEO_PROVIDERS,
  workerConfigSchema,
} from './config.js';

// The subprocessor register (Milestone 1 task 49, go-live gate (d), SEC-11)
// must list every outside company a provider setting can send personal data
// to, before any environment receives real personal data. This test keeps
// docs/security/subprocessors.md and the config in step: a new provider
// setting or a new real adapter value fails here until the register has a
// row for it, and a row marked `in use` needs a signed agreement reference.

const register = readFileSync(
  new URL('../../../../../docs/security/subprocessors.md', import.meta.url),
  'utf8',
);

/** The settings whose values choose an outside company (or a local fake). */
const PROVIDER_SETTING = /_(PROVIDER|SCANNER|EXPORTER)$/;

/** Values production refuses to start with, per setting (config.ts LOCAL_* lists). */
const LOCAL_VALUES: Readonly<Record<string, readonly string[]>> = {
  EMAIL_PROVIDER: LOCAL_EMAIL_PROVIDERS,
  MALWARE_SCANNER: LOCAL_MALWARE_SCANNERS,
  PAYMENT_PROVIDER: LOCAL_PAYMENT_PROVIDERS,
  ESIGNATURE_PROVIDER: LOCAL_ESIGNATURE_PROVIDERS,
  ACCOUNTING_EXPORT_PROVIDER: LOCAL_ACCOUNTING_EXPORT_PROVIDERS,
  VIDEO_PROVIDER: LOCAL_VIDEO_PROVIDERS,
};

const STATUSES = ['in use', 'chosen, not in use', 'planned, not chosen', 'not used'];

/** The cells of every Markdown table row under the given `## ` heading. */
function tableRows(heading: string): string[][] {
  const start = register.indexOf(`\n## ${heading}`);
  if (start < 0) throw new Error(`register has no section "${heading}"`);
  const next = register.indexOf('\n## ', start + 1);
  const section = register.slice(start, next < 0 ? undefined : next);
  return section
    .split('\n')
    .filter((line) => line.startsWith('| ') && !line.startsWith('|---'))
    .slice(1) // header row
    .map((line) =>
      line
        .slice(1, -1)
        .split(' | ')
        .map((cell) => cell.trim()),
    );
}

/** Strips one pair of backticks. */
function code(cell: string): string {
  return cell.replace(/^`(.*)`$/, '$1');
}

/** The enum values of a setting, through its default or optional wrapper. */
function enumValues(schema: z.ZodType): readonly string[] {
  let inner: z.ZodType = schema;
  while (inner instanceof z.ZodDefault || inner instanceof z.ZodOptional) {
    inner = inner.unwrap() as z.ZodType;
  }
  if (!(inner instanceof z.ZodEnum)) throw new Error('provider setting is not an enum');
  return inner.options as readonly string[];
}

const settings = new Map<string, readonly string[]>();
for (const shape of [configSchema.shape, workerConfigSchema.shape]) {
  for (const [name, schema] of Object.entries(shape)) {
    if (PROVIDER_SETTING.test(name)) settings.set(name, enumValues(schema as z.ZodType));
  }
}

const registerRows = tableRows('3. Register');
const rowIds = new Set(registerRows.map((cells) => cells[0]));
const settingRows = tableRows('4. Provider settings (machine-checked)').map(
  ([setting = '', value = '', rows = '']) => ({
    setting: code(setting),
    value: code(value),
    rows,
  }),
);

describe('subprocessor register (M1-49, SEC-11)', () => {
  it('finds the provider settings it guards', () => {
    expect([...settings.keys()]).toEqual(
      expect.arrayContaining([
        'EMAIL_PROVIDER',
        'MALWARE_SCANNER',
        'PAYMENT_PROVIDER',
        'ESIGNATURE_PROVIDER',
        'ACCOUNTING_EXPORT_PROVIDER',
        'OTEL_TRACES_EXPORTER',
      ]),
    );
  });

  it('lists every value of every provider setting, and nothing else', () => {
    const fromConfig = [...settings].flatMap(([name, values]) => values.map((v) => `${name}=${v}`));
    const fromRegister = settingRows.map((row) => `${row.setting}=${row.value}`);
    expect(fromRegister.sort()).toEqual(fromConfig.sort());
  });

  it('marks only `none` as off, and `none` always as off', () => {
    for (const row of settingRows) {
      expect({ ...row, off: row.rows === 'off' }).toEqual({ ...row, off: row.value === 'none' });
    }
  });

  it('marks a value local only when production refuses it', () => {
    for (const row of settingRows) {
      const refusedInProduction = LOCAL_VALUES[row.setting]?.includes(row.value) ?? false;
      expect({ ...row, local: row.rows === 'local' }).toEqual({
        ...row,
        local: refusedInProduction,
      });
    }
  });

  it('points every value that reaches an outside company at existing register rows', () => {
    for (const row of settingRows) {
      if (row.rows === 'off' || row.rows === 'local') continue;
      const ids = row.rows.split(', ');
      expect(ids.length).toBeGreaterThan(0);
      for (const id of ids)
        expect({ ...row, id, known: rowIds.has(id) }).toMatchObject({ known: true });
    }
  });

  it('gives every register row a known status and an agreement cell', () => {
    expect(registerRows.length).toBeGreaterThan(0);
    for (const cells of registerRows) {
      expect(cells).toHaveLength(10);
      const [id = '', , , , , , , status = '', agreement = ''] = cells;
      expect(id).toMatch(/^SP-\d{2}$/);
      expect(STATUSES.some((s) => status.startsWith(`\`${s}\``))).toBe(true);
      expect(agreement).not.toBe('');
    }
  });

  it('allows `in use` only with a signed agreement reference', () => {
    for (const cells of registerRows) {
      const [id, , , , , , , status = '', agreement = ''] = cells;
      if (!status.startsWith('`in use`')) continue;
      // Register section 2: a document ID only, never a contact or a copy.
      expect({ id, agreement }).toMatchObject({
        agreement: expect.stringMatching(/^Signed: `[A-Za-z0-9._/-]+`/),
      });
    }
  });
});
