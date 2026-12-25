// `pnpm demo:otp <email>`: the current one-time code of a demo staff account
// (and its secret, for an authenticator app). Demo accounts only: the codes
// are derived from the email (seed/factors.js), so they protect nothing and
// exist only in the local stack.
import { totpCode, totpSecretBase32 } from './seed/factors.js';
import { PEOPLE } from './seed/people.js';

const email = process.argv[2];
const person = Object.values(PEOPLE).find((p) => p.email === email);
if (!person) {
  console.error('usage: pnpm demo:otp <demo staff email>, for example counsellor@example.com');
  process.exit(1);
}
if (person.factor === 'key') {
  console.log(
    `${email} signs in with a security key: use pnpm demo:browser (docs/runbooks/local-demo.md).`,
  );
} else if (person.factor === 'none') {
  console.log(`${email} needs no second factor.`);
} else {
  const secondsLeft = 30 - (Math.floor(Date.now() / 1000) % 30);
  console.log(`code ${totpCode(email)} (valid for ${secondsLeft} s more)`);
  console.log(`authenticator app secret (base32): ${totpSecretBase32(email)}`);
}
