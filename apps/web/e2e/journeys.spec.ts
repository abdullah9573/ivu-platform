import { expect, test } from '@playwright/test';
import { expectAccessible, openPortal, signIn } from './support';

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
    await page.goto('/apply/bsc-cs');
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
});

test.describe('headquarters portal', () => {
  const queues: [string, string][] = [
    ['/hq/catalog', 'Programmes and intakes'],
    ['/hq/finance/fees', 'Fee approval'],
    ['/hq/admissions/exceptions', 'Eligibility exceptions'],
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
