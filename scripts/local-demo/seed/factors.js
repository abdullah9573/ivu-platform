// Second factors of the demo people, derived from their email and the
// machine's random demo salt (LOCAL_DEMO_FACTOR_SALT in the git-ignored
// /.env, written once by `pnpm demo:up`), so every run, `pnpm demo:otp` and
// `pnpm demo:browser` get the same values: a one-time code secret (TOTP,
// RFC 6238) and a software security key (WebAuthn, ES256). Local demo only:
// they exist only in the local stack and are never used anywhere else.
import {
  createECDH,
  createHash,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign,
} from 'node:crypto';
import { readEnvFile } from '../env.js';

const TOTP_PERIOD_SECONDS = 30;

/** @type {string | undefined} */
let salt;

/**
 * The machine's random demo salt, which `pnpm demo:up` writes once into the
 * git-ignored /.env (LOCAL_DEMO_FACTOR_SALT); never a value in the source.
 * @returns {string} The salt.
 */
function demoSalt() {
  salt ??= readEnvFile('.env').LOCAL_DEMO_FACTOR_SALT;
  if (!salt || salt.length < 32) {
    throw new Error('local-demo: LOCAL_DEMO_FACTOR_SALT is missing from /.env; run pnpm demo:up');
  }
  return salt;
}

/**
 * Derived bytes for one purpose and person.
 * @param {string} purpose What the bytes are for.
 * @param {string} email The person's email.
 * @returns {Buffer} 32 bytes.
 */
function derived(purpose, email) {
  return createHmac('sha256', demoSalt()).update(`${purpose}:${email.toLowerCase()}`).digest();
}

/**
 * The TOTP secret as Keycloak stores it (its UTF-8 bytes are the key).
 * @param {string} email The person's email.
 * @returns {string} 20 hexadecimal characters.
 */
export function totpSecret(email) {
  return derived('totp', email).toString('hex').slice(0, 20);
}

/**
 * The same secret in base32, for an authenticator app.
 * @param {string} email The person's email.
 * @returns {string} The base32 text.
 */
export function totpSecretBase32(email) {
  const bytes = Buffer.from(totpSecret(email), 'utf8');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const byte of bytes) bits += byte.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i < bits.length; i += 5)
    out += alphabet[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}

/**
 * The current six-digit code (HMAC-SHA1, 30 s), as Keycloak's default OTP policy.
 * @param {string} email The person's email.
 * @param {number} [at] Milliseconds since the epoch.
 * @returns {string} The code.
 */
export function totpCode(email, at = Date.now()) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / TOTP_PERIOD_SECONDS)));
  const mac = createHmac('sha1', Buffer.from(totpSecret(email), 'utf8'))
    .update(counter)
    .digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const value = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return value.toString().padStart(6, '0');
}

/**
 * The Keycloak credential of the one-time code.
 * @param {string} email The person's email.
 * @returns {object} A CredentialRepresentation.
 */
export function otpCredential(email) {
  return {
    type: 'otp',
    userLabel: 'Local demo code',
    secretData: JSON.stringify({ value: totpSecret(email) }),
    credentialData: JSON.stringify({
      subType: 'totp',
      digits: 6,
      counter: 0,
      period: TOTP_PERIOD_SECONDS,
      algorithm: 'HmacSHA1',
    }),
  };
}

/**
 * The person's software security key: a P-256 key pair and a credential id.
 * @param {string} email The person's email.
 * @returns {{ credentialId: Buffer, privateKey: import('node:crypto').KeyObject, x: Buffer, y: Buffer }} The key.
 */
export function securityKey(email) {
  const d = derived('webauthn-key', email);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  const point = ecdh.getPublicKey();
  const x = point.subarray(1, 33);
  const y = point.subarray(33, 65);
  const privateKey = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: d.toString('base64url'),
      x: x.toString('base64url'),
      y: y.toString('base64url'),
    },
    format: 'jwk',
  });
  return { credentialId: derived('webauthn-id', email), privateKey, x, y };
}

/**
 * The COSE_Key of an ES256 public key (RFC 9053), CBOR-encoded by hand:
 * {1: 2, 3: -7, -1: 1, -2: x, -3: y}.
 * @param {Buffer} x The x coordinate.
 * @param {Buffer} y The y coordinate.
 * @returns {Buffer} The encoded key.
 */
function coseKey(x, y) {
  return Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    x,
    Buffer.from([0x22, 0x58, 0x20]),
    y,
  ]);
}

/**
 * The Keycloak credential of the security key (type `webauthn`, the second
 * factor; attestation `none`).
 * @param {string} email The person's email.
 * @returns {object} A CredentialRepresentation.
 */
export function webauthnCredential(email) {
  const key = securityKey(email);
  return {
    type: 'webauthn',
    userLabel: 'Local demo security key',
    secretData: '{}',
    credentialData: JSON.stringify({
      aaguid: '00000000-0000-0000-0000-000000000000',
      credentialId: key.credentialId.toString('base64'),
      credentialPublicKey: coseKey(key.x, key.y).toString('base64'),
      counter: 0,
      attestationStatementFormat: 'none',
      transports: [],
    }),
  };
}

/**
 * A WebAuthn assertion of the security key, as a browser would send it.
 * @param {string} email The person's email.
 * @param {{ challenge: string, rpId: string, origin: string }} request From the sign-in page.
 * @returns {Record<string, string>} The form fields (base64url values).
 */
export function webauthnAssertion(email, request) {
  const key = securityKey(email);
  const clientData = Buffer.from(
    JSON.stringify({
      type: 'webauthn.get',
      challenge: request.challenge,
      origin: request.origin,
      crossOrigin: false,
    }),
  );
  // rpIdHash, flags (user present + user verified), a rising sign counter.
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(Math.floor(Date.now() / 1000) - 1_700_000_000);
  const authenticatorData = Buffer.concat([
    createHash('sha256').update(request.rpId).digest(),
    Buffer.from([0x05]),
    counter,
  ]);
  const signature = sign(
    'sha256',
    Buffer.concat([authenticatorData, createHash('sha256').update(clientData).digest()]),
    key.privateKey,
  );
  return {
    clientDataJSON: clientData.toString('base64url'),
    authenticatorData: authenticatorData.toString('base64url'),
    signature: signature.toString('base64url'),
    credentialId: key.credentialId.toString('base64url'),
    userHandle: '',
    error: '',
  };
}

/**
 * A random value for PKCE and state.
 * @returns {string} 43 base64url characters.
 */
export function randomToken() {
  return randomBytes(32).toString('base64url');
}
