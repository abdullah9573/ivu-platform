// `pnpm demo:browser [url]`: opens a browser for the local demo whose
// built-in virtual security key holds the demo keys of the HQ accounts, so
// they can sign in on the Keycloak security-key page (HQ privileged roles
// need one). Uses Playwright's Chrome DevTools virtual authenticator; the
// keys are the derived demo keys (seed/factors.js), local stack only.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ROOT } from './env.js';
import { securityKey } from './seed/factors.js';
import { HQ_BOOTSTRAP } from './seed/people.js';

const require = createRequire(join(ROOT, 'apps', 'web', 'package.json'));

/**
 * Starts the browser with the virtual authenticator and opens `url`.
 * @param {{ url?: string, headless?: boolean }} [options] Where to go; headless for checks.
 * @returns {Promise<{ browser: any, context: any, page: any }>} The browser objects.
 */
export async function demoBrowser(options = {}) {
  const { chromium } = require('@playwright/test');
  const launch = { headless: options.headless ?? false };
  const browser = await chromium
    .launch({ ...launch, channel: 'chrome' })
    .catch(() => chromium.launch(launch));
  const context = await browser.newContext();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'usb',
      hasResidentKey: false,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  // A sign counter that keeps rising across runs, like the seed's own.
  const signCount = Math.floor(Date.now() / 1000) - 1_700_000_000;
  for (const holder of HQ_BOOTSTRAP) {
    const key = securityKey(holder.email);
    await cdp.send('WebAuthn.addCredential', {
      authenticatorId,
      credential: {
        credentialId: key.credentialId.toString('base64'),
        isResidentCredential: false,
        rpId: 'localhost',
        privateKey: key.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
        signCount,
      },
    });
  }
  await page.goto(options.url ?? 'http://localhost:3100/login');
  return { browser, context, page };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await demoBrowser({ url: process.argv[2] });
  console.log('local-demo: browser open with the HQ demo security keys; close it to end.');
}
