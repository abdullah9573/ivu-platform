import { expect, test } from '@playwright/test';
import { scan } from './support';

// Task 38 "done when": a seeded accessibility fault fails the run. This proves the check itself
// works in the browser, so a green journey run means axe looked and found nothing.
test('the axe check reports a seeded fault', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'One browser setup is enough for this check.');
  await page.goto('/login');
  await expect(page.getByRole('heading', { name: 'Welcome back', level: 1 })).toBeVisible();
  await page.evaluate(() => {
    const main = document.querySelector('main') ?? document.body;
    const img = document.createElement('img');
    img.src = '/seeded-fault.png';
    img.id = 'seeded-image-without-alt';
    const button = document.createElement('button');
    button.id = 'seeded-button-without-name';
    main.append(img, button);
  });
  const found = await scan(page);
  expect(found.join('\n')).toContain('image-alt');
  expect(found.join('\n')).toContain('button-name');
});
