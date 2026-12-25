import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  IN_APP_AUDIENCES,
  IN_APP_TEMPLATES,
  InAppTemplateError,
  inAppContentHash,
  pickInAppVariables,
  renderInApp,
  type InAppTemplateContent,
} from './in-app-templates.js';
import { EMAIL_TEMPLATES, templateKey } from './email-templates.js';

// In-app template content (Milestone 1 task 59; CMS-AWARD-05; data model
// 2.15): pinned by hash, filled only with typed non-personal values, and
// never with sensitive content.

const MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261222059100_in_app_notices.pre.sql',
    import.meta.url,
  ),
);

// Later message types add their in-app rows in their own migration.
const HQ_ACCESS_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261223170100_hq_access_templates.pre.sql',
    import.meta.url,
  ),
);

const ENROLLMENT_ALERT_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261225000600_enrollment_alert_templates.pre.sql',
    import.meta.url,
  ),
);
const SAFEGUARDING_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261224300600_safeguarding_templates.pre.sql',
    import.meta.url,
  ),
);

const RENEWAL_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261228900400_renewal_templates.pre.sql',
    import.meta.url,
  ),
);

const TRANSFER_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261231750400_transfer_templates.pre.sql',
    import.meta.url,
  ),
);
const REFUND_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20270107000300_refund_templates.pre.sql',
    import.meta.url,
  ),
);
const WINDOW_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261231700400_enrollment_window_templates.pre.sql',
    import.meta.url,
  ),
);

const ADMISSIONS_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261224200500_admissions_notice_templates.pre.sql',
    import.meta.url,
  ),
);

const FIXTURE: InAppTemplateContent = {
  code: 'fixture.notice',
  versionNo: 1,
  locale: 'en',
  title: 'About {{thing}}',
  text: '{{count}} things happened to {{thing}}.',
  variables: { thing: 'catalog_name', count: 'count' },
};

describe('in-app templates (M1-59)', () => {
  it('declares exactly the placeholders each template uses, each with a kind', () => {
    for (const template of Object.values(IN_APP_TEMPLATES)) {
      const used = new Set(
        [...`${template.title}\n${template.text}`.matchAll(/\{\{([a-zA-Z0-9]+)\}\}/g)].map(
          (match) => match[1],
        ),
      );
      expect([...used].sort()).toEqual(Object.keys(template.variables).sort());
      expect(
        IN_APP_TEMPLATES[templateKey(template.code, template.versionNo, template.locale)],
      ).toBe(template);
    }
  });

  it('has an in-app version for every email template of the pilot', () => {
    // The staff invitation is email only: the invitee is not a person yet,
    // so there is nobody to show an in-app notice to (Milestone 2 task 3).
    const emailOnly = new Set(['identity.invitation']);
    const emailCodes = new Set(
      Object.values(EMAIL_TEMPLATES)
        .map((t) => t.code)
        .filter((code) => !emailOnly.has(code)),
    );
    const inAppCodes = new Set(Object.values(IN_APP_TEMPLATES).map((t) => t.code));
    expect([...inAppCodes].sort()).toEqual([...emailCodes].sort());
  });

  it('pins every in-app text by the hash its migration stores', async () => {
    const sql =
      (await readFile(MIGRATION, 'utf8')) +
      (await readFile(HQ_ACCESS_MIGRATION, 'utf8')) +
      (await readFile(ADMISSIONS_MIGRATION, 'utf8')) +
      (await readFile(SAFEGUARDING_MIGRATION, 'utf8')) +
      (await readFile(ENROLLMENT_ALERT_MIGRATION, 'utf8')) +
      (await readFile(WINDOW_MIGRATION, 'utf8')) +
      (await readFile(RENEWAL_MIGRATION, 'utf8')) +
      (await readFile(TRANSFER_MIGRATION, 'utf8')) +
      (await readFile(REFUND_MIGRATION, 'utf8'));
    for (const template of Object.values(IN_APP_TEMPLATES)) {
      expect(sql).toContain(`'\\x${inAppContentHash(template).toString('hex')}'::bytea`);
    }
  });

  it('changes the hash when the text changes, so a new text needs a new version', () => {
    expect(inAppContentHash(FIXTURE).equals(inAppContentHash({ ...FIXTURE, text: 'x' }))).toBe(
      false,
    );
  });

  it('keeps only the declared values, so a send-time value never reaches a notice', () => {
    expect(
      pickInAppVariables(FIXTURE, { thing: 'Admissions', count: '3', token: 'secret-token' }),
    ).toEqual({ thing: 'Admissions', count: '3' });
  });

  it.each([
    ['a missing value', { thing: 'Admissions' }],
    ['a count that is not a number', { thing: 'Admissions', count: 'three' }],
    ['a name with a line break', { thing: 'A\nB', count: '3' }],
    ['a name with an email address', { thing: 'someone@example.com', count: '3' }],
    ['a name over 200 characters', { thing: 'x'.repeat(201), count: '3' }],
  ])('refuses %s instead of storing it', (_label, values) => {
    expect(() => pickInAppVariables(FIXTURE, values)).toThrow(InAppTemplateError);
  });

  it('accepts ids, flags and counts only in their exact form', () => {
    const template: InAppTemplateContent = {
      ...FIXTURE,
      title: '{{a}} {{b}} {{c}}',
      text: 'x',
      variables: { a: 'id', b: 'flag', c: 'count' },
    };
    const id = '019b2a00-0000-7000-8000-0000000000a1';
    expect(pickInAppVariables(template, { a: id, b: 'yes', c: '0' })).toEqual({
      a: id,
      b: 'yes',
      c: '0',
    });
    expect(() => pickInAppVariables(template, { a: 'x', b: 'yes', c: '0' })).toThrow(
      'notifications.in_app_value_invalid',
    );
    expect(() => pickInAppVariables(template, { a: id, b: 'maybe', c: '0' })).toThrow(
      'notifications.in_app_value_invalid',
    );
  });

  it('renders the stored values at read time, and refuses values that do not fit', () => {
    expect(renderInApp(FIXTURE, { thing: 'Admissions', count: '3' })).toEqual({
      title: 'About Admissions',
      text: '3 things happened to Admissions.',
    });
    expect(() => renderInApp(FIXTURE, { thing: 'Admissions' })).toThrow(InAppTemplateError);
  });

  it('never names a sensitive value kind: safeguarding details and unreleased grades have no variable kind', () => {
    for (const template of Object.values(IN_APP_TEMPLATES)) {
      for (const kind of Object.values(template.variables)) {
        expect(['id', 'count', 'flag', 'catalog_name']).toContain(kind);
      }
    }
  });

  it('limits removal alerts to current security auditors, and names only known templates (least privilege)', () => {
    const codes = new Set(Object.values(IN_APP_TEMPLATES).map((t) => t.code));
    for (const code of Object.keys(IN_APP_AUDIENCES)) expect(codes.has(code)).toBe(true);
    expect(IN_APP_AUDIENCES['identity.privileged_removal_requested']).toEqual({
      role: 'security_auditor',
    });
    // Break-glass reviews and bulk exports (Milestone 1 task 57).
    expect(IN_APP_AUDIENCES['identity.break_glass_review_due']).toEqual({
      role: 'security_auditor',
    });
    expect(IN_APP_AUDIENCES['identity.bulk_export_requested']).toEqual({
      role: 'security_auditor',
    });
    // Safeguarding case alerts (Milestone 1 task 45): current officers only.
    expect(IN_APP_AUDIENCES['services.safeguarding_case_assigned']).toEqual({
      role: 'safeguarding_officer',
    });
    // A notice about the person themself needs no role.
    expect(IN_APP_AUDIENCES['identity.role_granted']).toBeUndefined();
  });
});
