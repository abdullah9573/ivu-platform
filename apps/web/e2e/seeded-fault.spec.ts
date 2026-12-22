import { expect, test } from '@playwright/test';
import { scan } from './support';

// Task 38 "done when": a seeded accessibility fault fails the run. This proves the check itself
// works in the browser, so a green journey run means axe looked and found nothing.
test('the axe check reports a seeded fault', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'One browser setup is enough for this check.');
  await page.goto('/login');
  await expect(page.getByRole('heading', { name: 'Welcome back', level: 1 })).toBeVisible();
  // The fault goes into a container of its own at the end of <body>, which React does not own.
  // Inside <main> it raced hydration: when the server HTML arrived before the JavaScript, React
  // found the extra nodes, threw "Hydration failed", rendered <main> again without them, and axe
  // saw a clean page. React skips unexpected nodes at the end of <body>, so these stay put
  // whether they are added before or after hydration.
  await page.evaluate(() => {
    const host = document.createElement('div');
    host.id = 'seeded-fault';
    const img = document.createElement('img');
    img.src = '/seeded-fault.png';
    img.id = 'seeded-image-without-alt';
    const button = document.createElement('button');
    button.id = 'seeded-button-without-name';
    host.append(img, button);
    document.body.append(host);
  });
  const found = await scan(page);
  // Checked after the scan, so a failure says whether the fault was gone or axe missed it.
  await expect(page.locator('#seeded-image-without-alt')).toBeAttached();
  await expect(page.locator('#seeded-button-without-name')).toBeAttached();
  expect(found.join('\n')).toContain('image-alt');
  expect(found.join('\n')).toContain('button-name');
});
