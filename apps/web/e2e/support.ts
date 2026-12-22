import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

/**
 * The axe rule tags for WCAG 2.2 level AA (architecture 01 section 2.2): every A and AA rule from
 * WCAG 2.0, 2.1 and 2.2. Unlike the unit tests (src/test-utils/axe.ts), a real browser can check
 * colour contrast and landmarks, so no rule is switched off here.
 */
export const WCAG_22_AA = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/**
 * Waits until no animation or transition that ends is running, twice in a row a moment apart, so
 * axe sees the screen at rest: a scroll reveal starts its fade only after the observer fires, and
 * a contrast check halfway through a fade fails for the wrong reason.
 */
async function settle(page: Page): Promise<void> {
  const idle = () =>
    page.evaluate(() =>
      document
        .getAnimations()
        .every(
          (a) => a.playState !== 'running' || a.effect?.getComputedTiming().iterations === Infinity,
        ),
    );
  await expect(async () => {
    expect(await idle()).toBe(true);
    await page.waitForTimeout(300);
    expect(await idle()).toBe(true);
  }).toPass();
}

/** Runs axe on the whole page and returns one line per rule broken: the rule and where. */
export async function scan(page: Page): Promise<string[]> {
  await settle(page);
  const result = await new AxeBuilder({ page }).withTags(WCAG_22_AA).analyze();
  return result.violations.map(
    (v) =>
      `${v.id} (${v.impact ?? 'unknown'}): ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
  );
}

/** Fails the test, naming each broken rule, when the page as it is now breaks a WCAG 2.2 AA rule. */
export async function expectAccessible(page: Page, screen: string): Promise<void> {
  expect(await scan(page), `axe violations on ${screen}`).toEqual([]);
}

/** Preview accounts of the mock server (src/mocks/fixtures.ts). Clearly fake. */
type PreviewEmail = 'student@example.com' | 'newcomer@example.com';

/**
 * Signs in through the preview form, as a person would. These accounts have no second check; any
 * password of 8 or more characters works in mock mode.
 */
export async function signIn(page: Page, email: PreviewEmail): Promise<void> {
  await page.goto('/login');
  // Text typed before React has taken over the form can be lost, so type until it stays.
  await expect(async () => {
    await page.getByLabel('University email').fill(email);
    await page.getByLabel('Password').fill('example-password');
    await expect(page.getByLabel('University email')).toHaveValue(email, { timeout: 1000 });
  }).toPass();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((url) => url.pathname !== '/login');
}

/** Opens a portal with the preview chips on the sign-in page ("Prototype only: open a portal"). */
export async function openPortal(page: Page, chip: 'Centre' | 'HQ'): Promise<void> {
  await page.goto('/login');
  await page.getByRole('button', { name: chip, exact: true }).click();
  await page.waitForURL((url) => url.pathname !== '/login');
}
