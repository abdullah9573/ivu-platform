import { expect, test } from '@playwright/test';
import { expectAccessible, openPortal, signIn } from './support';

/** Preview catalog entries of the mock server (src/mocks/catalog-data.ts). Clearly fake ids. */
const OPEN_ENTRY = '00000000-0000-4000-8000-00000000c001';
const CLOSED_ENTRY = '00000000-0000-4000-8000-00000000c003';

// The critical journeys of milestone 1 task 38, each checked with axe (WCAG 2.2 AA) at every step
// that shows a new screen or state. Each project in playwright.config.ts runs them all: desktop,
// phone and reduced motion. Tasks 39 to 44 add the checks of their own journeys here.

test.describe('public site', () => {
  test('the home page passes WCAG 2.2 AA, including what appears on scroll', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expectAccessible(page, 'home');
    // Every part that fades in on scroll, brought on screen one by one as a reader scrolls down.
    for (const part of await page.locator('[data-reveal]').all()) {
      await part.scrollIntoViewIfNeeded();
    }
    await expectAccessible(page, 'home, scrolled through');
  });

  test('the programme catalogue and a programme page pass WCAG 2.2 AA (task 39)', async ({
    page,
  }) => {
    await page.goto('/programmes');
    await expect(page.getByRole('heading', { name: 'Programmes', level: 1 })).toBeVisible();
    await expect(page.getByText(/Showing 10 programmes/)).toBeVisible();
    await expectAccessible(page, 'programme catalogue');
    await page.getByRole('button', { name: 'Show more programmes' }).click();
    await expect(page.getByText(/Showing 12 programmes/)).toBeVisible();
    await expectAccessible(page, 'programme catalogue, second page');
    await page.getByLabel('Studying from').selectOption('AE');
    await expect(page.getByText(/for students in United Arab Emirates\./)).toBeVisible();
    await expectAccessible(page, 'programme catalogue, one country');
    // Task 22b: level, subject, study mode and search words, applied by the API before paging.
    await page.getByLabel('Studying from').selectOption('');
    await page.getByRole('checkbox', { name: 'Undergraduate' }).check();
    await page
      .getByRole('group', { name: 'Subject' })
      .getByRole('checkbox', { name: 'Computer Science' })
      .check();
    await page.getByRole('searchbox', { name: 'Search programmes' }).fill('comp');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(page.getByText(/Showing \d+ programmes?\./)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Clear all' })).toBeVisible();
    await expectAccessible(page, 'programme catalogue, filtered');
    await page.getByRole('searchbox', { name: 'Search programmes' }).fill('zzz');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(page.getByText('No programmes match')).toBeVisible();
    await expectAccessible(page, 'programme catalogue, nothing matches');
    await page.getByRole('searchbox', { name: 'Search programmes' }).fill('comp:*');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(page.getByText(/letters and numbers only/)).toBeVisible();
    await expectAccessible(page, 'programme catalogue, search refused');

    await page.goto(`/programmes/${OPEN_ENTRY}`);
    await expect(page.getByRole('link', { name: 'Start my application' })).toBeVisible();
    await expectAccessible(page, 'programme page, open');
    await page.goto(`/programmes/${CLOSED_ENTRY}`);
    await expect(page.getByText('This programme is not open for applications.')).toBeVisible();
    await expectAccessible(page, 'programme page, not open');
  });

  test('the enquiry form passes WCAG 2.2 AA, also with its errors shown (task 39)', async ({
    page,
  }) => {
    await page.goto(`/enquire?entry=${OPEN_ENTRY}`);
    await expect(page.getByRole('heading', { name: 'Ask a question', level: 1 })).toBeVisible();
    await expectAccessible(page, 'enquiry');
    await page.getByRole('button', { name: 'Send my question' }).click();
    await expect(page.getByRole('group', { name: 'Check these answers' })).toBeVisible();
    await expectAccessible(page, 'enquiry with errors');
  });

  test('news, policies and franchise opportunities pass WCAG 2.2 AA (task 39)', async ({
    page,
  }) => {
    for (const [path, heading] of [
      ['/news', 'News'],
      ['/policies', 'Policies'],
      ['/franchise-opportunities', 'Run IVU in your country'],
    ]) {
      await page.goto(path as string);
      await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
      await expectAccessible(page, heading as string);
    }
  });
});

test.describe('sign in', () => {
  test('the sign-in page passes WCAG 2.2 AA, also with its errors shown', async ({ page }) => {
    await page.goto('/login');
    await expect(page.getByRole('heading', { name: 'Welcome back', level: 1 })).toBeVisible();
    await expectAccessible(page, 'sign in');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByText('Enter your password.')).toBeVisible();
    await expectAccessible(page, 'sign in with errors');
  });
});

test.describe('sign up and apply', () => {
  test('a new applicant finishes their account on screens that pass WCAG 2.2 AA', async ({
    page,
  }) => {
    await signIn(page, 'newcomer@example.com');
    await page.goto('/register');
    await expect(
      page.getByRole('heading', { name: 'Create your account', level: 1 }),
    ).toBeVisible();
    await expectAccessible(page, 'register');
    await page.getByRole('button', { name: 'Save my name' }).click();
    await expect(page.getByRole('group', { name: 'Check these answers' })).toBeVisible();
    await expectAccessible(page, 'register with errors');
    await page.getByLabel('Given name').fill('Example');
    await page.getByLabel('Family name').fill('Newcomer');
    await page.getByRole('button', { name: 'Save my name' }).click();
    await expect(page.getByRole('heading', { name: 'Your account is ready' })).toBeVisible();
    await expectAccessible(page, 'account ready');
  });

  test('an applicant starts an application on screens that pass WCAG 2.2 AA', async ({ page }) => {
    await signIn(page, 'student@example.com');
    await page.goto(`/apply/${OPEN_ENTRY}`);
    await expect(page.getByRole('heading', { name: 'About you', level: 1 })).toBeVisible();
    await expectAccessible(page, 'apply, first step');
    await page.getByRole('button', { name: 'Save and continue' }).click();
    await expect(page.getByRole('group', { name: 'Check these answers' })).toBeVisible();
    await expectAccessible(page, 'apply with errors');
  });
});

test.describe('student portal', () => {
  test('a student reads their fees and an invoice on screens that pass WCAG 2.2 AA', async ({
    page,
  }) => {
    await signIn(page, 'student@example.com');
    await page.goto('/app/fees');
    await expect(page.getByRole('heading', { name: 'Fees and payments', level: 1 })).toBeVisible();
    await expectAccessible(page, 'fees');
    await page.getByRole('main').getByRole('link', { name: /^INV-/ }).first().click();
    await page.waitForURL(/\/app\/fees\/[^/]+$/);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expectAccessible(page, 'invoice');
  });

  test('the portal shell with Text size open and a page that comes later pass WCAG 2.2 AA', async ({
    page,
  }) => {
    await signIn(page, 'student@example.com');
    await page.goto('/app/assignments');
    await expect(
      page.getByRole('heading', { name: 'Assignments and exams', level: 1 }),
    ).toBeVisible();
    await expectAccessible(page, 'coming-later page');
    await page.getByRole('button', { name: 'Text size' }).click();
    await expect(page.getByRole('radiogroup', { name: 'Text size' })).toBeVisible();
    await expectAccessible(page, 'Text size open');
  });
});

test.describe('franchise portal', () => {
  test('the franchise dashboard, leads and the add-a-lead dialog pass WCAG 2.2 AA', async ({
    page,
  }) => {
    await openPortal(page, 'Centre');
    await page.goto('/franchise');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expectAccessible(page, 'franchise dashboard');
    await page.goto('/franchise/leads');
    await expect(page.getByRole('heading', { name: 'Leads', level: 1 })).toBeVisible();
    await expectAccessible(page, 'leads');
    await page.getByRole('button', { name: 'Add a lead' }).click();
    await expect(page.getByRole('dialog', { name: 'Add a lead' })).toBeVisible();
    await expectAccessible(page, 'add a lead');
  });

  test('transfers, staff checks and the safeguarding report pass WCAG 2.2 AA (FE-5)', async ({
    page,
  }) => {
    await openPortal(page, 'Centre');
    await page.goto('/franchise/transfers');
    await expect(page.getByRole('heading', { name: 'Student transfers', level: 1 })).toBeVisible();
    await expect(page.getByText('Leaving you')).toBeVisible();
    await expectAccessible(page, 'student transfers');
    await page.getByRole('button', { name: 'Decline' }).first().click();
    await expect(page.getByRole('dialog', { name: 'Decline this transfer' })).toBeVisible();
    await expectAccessible(page, 'decline a transfer');
    await page.goto('/franchise/staff');
    await page.getByRole('button', { name: 'Record a check' }).first().click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expectAccessible(page, 'record a staff check');
    await page.goto('/franchise/quality/safeguarding');
    await expect(
      page.getByRole('heading', { name: 'Report a safeguarding concern', level: 1 }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Send report' }).click();
    await expectAccessible(page, 'safeguarding report with an error');
    await page.getByLabel('What happened').fill('Example concern at the centre.');
    await page.getByRole('button', { name: 'Send report' }).click();
    await expect(page.getByRole('heading', { name: 'Your receipt' })).toBeVisible();
    await expectAccessible(page, 'safeguarding receipt');
  });

  test('fees and invoices pass WCAG 2.2 AA (live-test fix 2026-12-26)', async ({ page }) => {
    await openPortal(page, 'Centre');
    await page.goto('/franchise/finance');
    await expect(page.getByRole('heading', { name: 'Fees and invoices', level: 1 })).toBeVisible();
    await expect(page.getByRole('table', { name: 'Invoices' })).toBeVisible();
    await expectAccessible(page, 'fees and invoices');
  });

  test('application review and a staff check with its certificate pass WCAG 2.2 AA (FE-5b)', async ({
    page,
  }) => {
    await openPortal(page, 'Centre');
    await page.goto('/franchise/applications');
    await page.getByRole('link', { name: 'APP-2026-0002' }).click();
    await expect(
      page.getByRole('heading', { name: 'Application APP-2026-0002', level: 1 }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Make an offer' })).toBeVisible();
    await expectAccessible(page, 'application review');
    await page.getByRole('button', { name: 'Make an offer' }).click();
    await expect(page.getByRole('dialog', { name: 'Make an offer' })).toBeVisible();
    await expectAccessible(page, 'make an offer');
    await page.goto('/franchise/staff');
    await page.getByRole('button', { name: 'Record a check' }).first().click();
    await page.getByRole('radio', { name: 'Training' }).check();
    await page.getByLabel('Certificate').setInputFiles({
      name: 'certificate.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 example certificate'),
    });
    await expect(page.getByText(/certificate.pdf, uploaded/)).toBeVisible();
    await expectAccessible(page, 'staff check with a certificate');
  });
});

test.describe('headquarters portal', () => {
  const queues: [string, string][] = [
    ['/hq/catalog', 'Programmes and intakes'],
    ['/hq/finance/fees', 'Fee approval'],
    ['/hq/admissions/exceptions', 'Eligibility exceptions'],
    ['/hq/admissions/duplicates', 'Possible duplicate persons'],
    ['/hq/people/removals', 'Remove a privileged holder'],
  ];
  test('the headquarters home and approval queues pass WCAG 2.2 AA', async ({ page }) => {
    await openPortal(page, 'HQ');
    await page.goto('/hq');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expectAccessible(page, 'headquarters home');
    for (const [path, heading] of queues) {
      await page.goto(path);
      await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
      await expectAccessible(page, heading);
    }
  });
});
