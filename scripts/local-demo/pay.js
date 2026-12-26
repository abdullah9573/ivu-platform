// `pnpm demo:pay <session id>`: plays the fake payment provider for the local
// demo. After "Continue to secure payment", the fake's "hosted page" is the
// portal's return page (/app/fees/return?session=<id>); this sends the
// signed webhook the provider would send when the card is charged, through
// the real receive path (POST /v1/payment-webhooks/fake: signature, account
// lookup, posting). It reads the session as the demo student, so it pays
// exactly the amount the student confirmed, and signs with the finance
// module's own signer from the built API (apps/api/dist), so the format never
// drifts. Local development only: the API refuses the fake provider outside
// development and test.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { localEnv, ROOT } from './env.js';
import { DemoApi } from './seed/api.js';
import { DEMO_ACCOUNT_REF } from './seed/payments.js';
import { PEOPLE } from './seed/people.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sessionId = process.argv[2] ?? '';
if (!UUID.test(sessionId)) {
  console.error('usage: pnpm demo:pay <session id from /app/fees/return?session=...>');
  process.exit(2);
}

const env = localEnv();
const secret = env.PAYMENT_WEBHOOK_SECRET;
if (env.PAYMENT_PROVIDER !== 'fake' || !secret) {
  throw new Error('demo:pay: /.env must set PAYMENT_PROVIDER=fake and PAYMENT_WEBHOOK_SECRET');
}
const apiUrl = `http://127.0.0.1:${env.PORT || '3000'}`;
const api = new DemoApi({ apiUrl, issuer: env.AUTH_ISSUER, webBaseUrl: env.IVU_WEB_BASE_URL });
const session = await api.get(PEOPLE.student, `/v1/students/me/checkout-sessions/${sessionId}`);
if (session.status !== 'open') {
  console.log(`demo:pay: the session is ${session.status}; nothing to pay`);
  process.exit(0);
}
const finance = await import(
  pathToFileURL(join(ROOT, 'apps', 'api', 'dist', 'modules', 'finance', 'index.js')).href
);
const now = new Date();
const { body, headers } = finance.signedFakeWebhook(
  secret,
  {
    id: `evt_demo_${randomUUID().replaceAll('-', '')}`,
    type: 'checkout.session.completed',
    account: DEMO_ACCOUNT_REF,
    data: {
      session: `fake_cs_${sessionId.replaceAll('-', '')}`,
      reference: sessionId,
      payment: `pay_demo_${sessionId.replaceAll('-', '')}`,
      amount_minor: session.amountMinor,
      currency: session.currency,
      captured_at: String(Math.floor(now.getTime() / 1000)),
    },
  },
  now,
);
const response = await fetch(`${apiUrl}/v1/payment-webhooks/fake`, {
  method: 'POST',
  headers,
  body,
});
if (!response.ok) throw new Error(`demo:pay: the webhook was refused (${response.status})`);
// The route answers 200 for every verified event, posted or not: read the session again.
const after = await api.get(PEOPLE.student, `/v1/students/me/checkout-sessions/${sessionId}`);
if (after.status !== 'posted' && after.status !== 'processing') {
  console.error(`demo:pay: the payment was not posted (the session is ${after.status})`);
  process.exit(1);
}
console.log(
  `demo:pay: paid ${session.amountMinor} ${session.currency} on ${session.invoiceNumber}`,
);
