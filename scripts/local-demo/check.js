// `pnpm demo:check`: signs in to the local web app (real-API mode) as a few
// demo people, in a headless browser, opens their pages and prints what the
// page shows and every API call it made with its status. A quick proof that
// the screens read the database through the API (docs/runbooks/local-demo.md).
import { demoBrowser } from './browser.js';
import { totpCode } from './seed/factors.js';
import { DEMO_PASSWORD } from './seed/people.js';

const WEB = 'http://localhost:3100';

/** Who signs in, through which button, where they start and which menu links they open. */
const JOURNEYS = [
  { email: null, start: '/programmes', links: [] },
  { email: 'counsellor@example.com', staff: true, start: '/franchise', links: [] },
  { email: 'hq.admin@example.com', staff: true, start: '/hq/people', links: ['Staff'] },
  { email: 'director.a@example.com', staff: true, start: '/hq', links: ['Franchises'] },
];

/**
 * Signs in on the Keycloak pages the way a person does.
 * @param {any} page The Playwright page on /login.
 * @param {{ email: string, staff?: boolean }} journey The person.
 * @returns {Promise<void>}
 */
async function signIn(page, journey) {
  const button = journey.staff
    ? page.getByRole('button', { name: 'Sign in with my organisation' })
    : page.getByRole('button', { name: 'Sign in', exact: true });
  await button.click();
  await page.waitForURL(/:8180\//);
  await page.fill('#username', journey.email);
  await page.fill('#password', DEMO_PASSWORD);
  await page.click('#kc-login');
  await page.waitForLoadState('domcontentloaded');
  // The virtual security key answers by itself once its page asks.
  if (await page.locator('#authenticateWebAuthnButton').count())
    await page.click('#authenticateWebAuthnButton');
  if (await page.locator('#otp').count()) {
    // A code works once: wait for a 30-second period no earlier sign-in used.
    await page.waitForTimeout(30_500 - (Date.now() % 30_000));
    await page.fill('#otp', totpCode(journey.email));
    await page.click('#kc-login');
  }
  await page.waitForURL((url) => url.origin === WEB, { timeout: 30_000 });
}

/**
 * Prints the page's main text and the API calls made since the last print.
 * @param {any} page The page.
 * @param {string[]} calls The collected calls (emptied).
 * @returns {Promise<void>}
 */
async function report(page, calls) {
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(1500);
  const text = await page
    .locator('main')
    .innerText()
    .catch(() => '');
  console.log(`  page ${new URL(page.url()).pathname}: ${text.replace(/\s+/g, ' ').slice(0, 300)}`);
  for (const call of calls.splice(0)) console.log(`    ${call}`);
}

for (const journey of JOURNEYS) {
  console.log(`\n${journey.email ?? 'public visitor'}`);
  const url = journey.email
    ? `${WEB}/login?next=${encodeURIComponent(journey.start)}`
    : `${WEB}${journey.start}`;
  const { browser, page } = await demoBrowser({ headless: true, url: 'about:blank' });
  /** @type {string[]} */
  const calls = [];
  page.on('response', (/** @type {any} */ response) => {
    const target = new URL(response.url());
    if (target.port === '3000')
      calls.push(`${response.status()} ${response.request().method()} ${target.pathname}`);
  });
  try {
    await page.goto(url);
    if (journey.email) await signIn(page, /** @type {{ email: string }} */ (journey));
    await report(page, calls);
    for (const link of journey.links) {
      await page.getByRole('link', { name: link, exact: true }).first().click();
      await report(page, calls);
    }
  } finally {
    await browser.close();
  }
}
