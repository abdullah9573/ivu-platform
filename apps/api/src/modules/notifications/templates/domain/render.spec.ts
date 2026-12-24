import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  EMAIL_TEMPLATES,
  templateContentHash,
  templateKey,
  type EmailTemplateContent,
} from './email-templates.js';
import { renderEmail, TemplateRenderError } from './render.js';

// Template content and rendering at send time (data model 2.15; Milestone 1
// task 7): versions are pinned by hash, every value is required, and values
// cannot break the subject line.

const MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261220004100_notifications.pre.sql',
    import.meta.url,
  ),
);

const REMOVAL_TEMPLATE_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261221040100_privileged_removal_template.pre.sql',
    import.meta.url,
  ),
);

const HQ_ACCESS_TEMPLATE_MIGRATION = fileURLToPath(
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
const SAFEGUARDING_TEMPLATE_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261224300600_safeguarding_templates.pre.sql',
    import.meta.url,
  ),
);

const ADMISSIONS_TEMPLATE_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261224200500_admissions_notice_templates.pre.sql',
    import.meta.url,
  ),
);

const RENEWAL_TEMPLATE_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261228900400_renewal_templates.pre.sql',
    import.meta.url,
  ),
);

const REFUND_TEMPLATE_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20270101000300_refund_templates.pre.sql',
    import.meta.url,
  ),
);
const TRANSFER_TEMPLATE_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261231750400_transfer_templates.pre.sql',
    import.meta.url,
  ),
);
const WINDOW_TEMPLATE_MIGRATION = fileURLToPath(
  new URL(
    '../../../../../db/migrations/notifications/20261231700400_enrollment_window_templates.pre.sql',
    import.meta.url,
  ),
);

const FIXTURE: EmailTemplateContent = {
  code: 'fixture.notice',
  versionNo: 1,
  locale: 'en',
  subject: 'About {{thing}}',
  text: 'Hello,\n\n{{thing}} happened.\n',
  variables: ['thing'],
};

describe('email templates (data model 2.15, M1-7)', () => {
  it('declares exactly the placeholders each template uses', () => {
    for (const template of Object.values(EMAIL_TEMPLATES)) {
      const used = new Set(
        [...`${template.subject}\n${template.text}`.matchAll(/\{\{([a-zA-Z0-9]+)\}\}/g)].map(
          (match) => match[1],
        ),
      );
      expect([...used].sort()).toEqual([...template.variables].sort());
      expect(EMAIL_TEMPLATES[templateKey(template.code, template.versionNo, template.locale)]).toBe(
        template,
      );
    }
  });

  it('pins the enrollment-on-hold alerts by their hashes and names the application only (M1-28)', async () => {
    const sql = await readFile(ENROLLMENT_ALERT_MIGRATION, 'utf8');
    for (const code of ['sis.enrollment_on_hold_franchise', 'sis.enrollment_on_hold_hq']) {
      const template = EMAIL_TEMPLATES[templateKey(code, 1, 'en')]!;
      expect(sql).toContain(`'\\x${templateContentHash(template).toString('hex')}'::bytea`);
      // Never why: a duplicate-person review is HQ's knowledge (task 25).
      expect(template.variables).toEqual(['applicationNumber']);
      expect(template.text).not.toMatch(/duplicate|refus|reason/i);
    }
  });

  it('pins the role-granted text by the hash the migration stores', async () => {
    const sql = await readFile(MIGRATION, 'utf8');
    const template = EMAIL_TEMPLATES[templateKey('identity.role_granted', 1, 'en')]!;

    expect(sql).toContain(`'\\x${templateContentHash(template).toString('hex')}'::bytea`);
  });

  it('pins the privileged-removal alert text by the hash its migration stores (M1-4)', async () => {
    const sql = await readFile(REMOVAL_TEMPLATE_MIGRATION, 'utf8');
    const template =
      EMAIL_TEMPLATES[templateKey('identity.privileged_removal_requested', 1, 'en')]!;

    expect(sql).toContain(`'\\x${templateContentHash(template).toString('hex')}'::bytea`);
    // IDs only: the notice never names who is removed or who asked.
    expect(template.variables).toEqual(['requestId', 'recentRequests', 'namesApprover']);
  });

  it('pins the break-glass review and bulk-export alert texts by their hashes (M1-57)', async () => {
    const sql = await readFile(HQ_ACCESS_TEMPLATE_MIGRATION, 'utf8');
    const review = EMAIL_TEMPLATES[templateKey('identity.break_glass_review_due', 1, 'en')]!;
    const bulk = EMAIL_TEMPLATES[templateKey('identity.bulk_export_requested', 1, 'en')]!;

    expect(sql).toContain(`'\\x${templateContentHash(review).toString('hex')}'::bytea`);
    expect(sql).toContain(`'\\x${templateContentHash(bulk).toString('hex')}'::bytea`);
    // IDs and counts only: never the grantee, the requester or the data.
    expect(review.variables).toEqual(['reviewId']);
    expect(bulk.variables).toEqual(['exportId', 'subjectCount', 'tenantCount']);
  });

  it('pins the applicant admissions texts by their hashes (M1-27)', async () => {
    const sql = await readFile(ADMISSIONS_TEMPLATE_MIGRATION, 'utf8');
    const admissions = Object.values(EMAIL_TEMPLATES).filter((t) =>
      t.code.startsWith('admissions.'),
    );
    expect(admissions).toHaveLength(12);
    for (const template of admissions) {
      expect(sql).toContain(`'\\x${templateContentHash(template).toString('hex')}'::bytea`);
      // The application number only: the reasons stay behind the sign-in.
      expect(template.variables).toEqual(['applicationNumber']);
    }
  });

  it('pins the safeguarding case alert by its hash and names the case id only (M1-45)', async () => {
    const sql = await readFile(SAFEGUARDING_TEMPLATE_MIGRATION, 'utf8');
    const alert = EMAIL_TEMPLATES[templateKey('services.safeguarding_case_assigned', 1, 'en')]!;

    expect(sql).toContain(`'\\x${templateContentHash(alert).toString('hex')}'::bytea`);
    // "New case, sign in" with the case id: no names or content (task 45).
    expect(alert.variables).toEqual(['caseId']);
  });

  it('pins the franchise renewal texts by their hashes and names ids and a day count only (M1-50)', async () => {
    const sql = await readFile(RENEWAL_TEMPLATE_MIGRATION, 'utf8');
    const renewal = Object.values(EMAIL_TEMPLATES).filter((t) => t.code.startsWith('franchise.'));
    expect(renewal.map((t) => [t.code, t.variables])).toEqual([
      ['franchise.renewal_reminder', ['versionId', 'daysLeft']],
      ['franchise.agreement_lapsed', ['versionId']],
      ['franchise.remediation_overdue', ['itemId']],
    ]);
    for (const template of renewal) {
      expect(sql).toContain(`'\\x${templateContentHash(template).toString('hex')}'::bytea`);
    }
  });

  it('pins the refund text by its hash and names no amount or method (M2-6)', async () => {
    const sql = await readFile(REFUND_TEMPLATE_MIGRATION, 'utf8');
    const template = EMAIL_TEMPLATES[templateKey('finance.refund_succeeded', 1, 'en')]!;
    expect(sql).toContain(`'\\x${templateContentHash(template).toString('hex')}'::bytea`);
    expect(template.variables).toEqual([]);
  });

  it('pins the completed-transfer text by its hash and names no franchise or grade (M1-30)', async () => {
    const sql = await readFile(TRANSFER_TEMPLATE_MIGRATION, 'utf8');
    const template = EMAIL_TEMPLATES[templateKey('sis.transfer_completed', 1, 'en')]!;
    expect(sql).toContain(`'\\x${templateContentHash(template).toString('hex')}'::bytea`);
    // A franchise never learns of another, and the student's grades stay out of mail.
    expect(template.variables).toEqual([]);
  });

  it('pins the intake-closing alert by its hash and names the number and days only (M1-28c)', async () => {
    const sql = await readFile(WINDOW_TEMPLATE_MIGRATION, 'utf8');
    const template = EMAIL_TEMPLATES[templateKey('sis.enrollment_window_closing_hq', 1, 'en')]!;
    expect(sql).toContain(`'\\x${templateContentHash(template).toString('hex')}'::bytea`);
    // Never why it is held: a duplicate-person review is HQ's knowledge (task 25).
    expect(template.variables).toEqual(['applicationNumber', 'daysLeft']);
    expect(template.text).not.toMatch(/duplicate|refus|reason/i);
  });

  it('changes the hash when the text changes, so a new text needs a new version', () => {
    expect(
      templateContentHash(FIXTURE).equals(templateContentHash({ ...FIXTURE, text: 'x' })),
    ).toBe(false);
  });
});

describe('renderEmail (M1-7)', () => {
  it('fills every placeholder', () => {
    expect(renderEmail(FIXTURE, { thing: 'Admissions' })).toEqual({
      subject: 'About Admissions',
      text: 'Hello,\n\nAdmissions happened.\n',
    });
  });

  it('refuses a missing or an unexpected value instead of sending a half-filled message', () => {
    expect(() => renderEmail(FIXTURE, {})).toThrow(TemplateRenderError);
    expect(() => renderEmail(FIXTURE, { thing: 'a', other: 'b' })).toThrow(
      'notifications.template_values_mismatch',
    );
  });

  it('keeps a value on one line in the subject (no header injection)', () => {
    const rendered = renderEmail(FIXTURE, { thing: 'A\r\nBcc: someone@example.com x' });

    expect(rendered.subject).toBe('About A  Bcc: someone@example.com x');
    expect(rendered.text).toContain('A \nBcc: someone@example.com x happened.');
  });

  it('caps a value at 500 characters', () => {
    const rendered = renderEmail(FIXTURE, { thing: 'x'.repeat(2_000) });

    expect(rendered.subject).toBe(`About ${'x'.repeat(500)}`);
  });
});
