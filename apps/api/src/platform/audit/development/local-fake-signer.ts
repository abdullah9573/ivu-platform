import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuditSignatureVerifier, AuditSigner } from '../signing/audit-signer.js';

// Local fake for the audit signing port (threat model AUD-3, RR-3). Ed25519.
// It lives in development/ (not testing/) because the worker runs it in
// development with the persisted key (decision log 2026-12-19); tests import
// it through testing/. Allowed only when the validated
// config says NODE_ENV is `development` or `test`; anything else, production
// included, is refused. A key the database cannot reach is the whole point of
// signing, and this fake lives in the sealer's process, so it proves the
// format and the checks, not the protection. The KMS signer replaces it in
// Milestone 1 task 13.
//
// By default the key exists only in memory. For local development, pass
// `keyFile: DEV_SIGNING_KEY_FILE`: the key pair is created on first use and
// kept across restarts in a git-ignored file (mode 0600), so seals made
// before a restart still verify (decision log 2026-12-18).

/**
 * NODE_ENV values in which the local fakes (this signer and the in-memory
 * anchor) may run. Production and anything unknown are refused (AUD-3).
 */
export const ALLOWED_FAKE_SIGNER_ENVIRONMENTS: readonly string[] = ['development', 'test'];

/** Where the development key pair is kept: apps/api/.local/audit-dev-signing-key.json (git-ignored). */
export const DEV_SIGNING_KEY_FILE: string = fileURLToPath(
  new URL('../../../../.local/audit-dev-signing-key.json', import.meta.url),
);

/** Options of createLocalFakeSigner(). */
export interface LocalFakeSignerOptions {
  /** NODE_ENV from the validated config. */
  readonly environment: string;
  /** Keep the key pair in this file (created with mode 0600). Default: memory only. */
  readonly keyFile?: string;
}

/** The fake signer and the verifier that knows its public key. */
export interface LocalFakeSigning {
  readonly signer: AuditSigner;
  readonly verifier: AuditSignatureVerifier;
}

const ALGORITHM = 'ed25519';

function loadOrCreate(keyFile: string): { privateKey: KeyObject; publicKey: KeyObject } {
  try {
    const stored = JSON.parse(readFileSync(keyFile, 'utf8')) as { privateKeyPem: string };
    const privateKey = createPrivateKey(stored.privateKeyPem);
    return { privateKey, publicKey: createPublicKey(privateKey) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('the local audit signing key file is unreadable; delete it to start over', {
        cause: error,
      });
    }
  }
  const pair = generateKeyPairSync('ed25519');
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  const privateKeyPem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  writeFileSync(keyFile, JSON.stringify({ algorithm: ALGORITHM, privateKeyPem }), {
    mode: 0o600,
    flag: 'wx',
  });
  chmodSync(keyFile, 0o600);
  return pair;
}

/**
 * Creates the local fake Ed25519 signer and its verifier. Throws outside
 * development and test. With `keyFile`, the key pair survives restarts (the
 * worker uses DEV_SIGNING_KEY_FILE in development); without it, it lives in
 * memory only (tests).
 */
export function createLocalFakeSigner(options: LocalFakeSignerOptions): LocalFakeSigning {
  if (!ALLOWED_FAKE_SIGNER_ENVIRONMENTS.includes(options.environment)) {
    throw new Error(
      'the local fake audit signer runs only in development or test, never in production; use the KMS signer',
    );
  }
  const { privateKey, publicKey } =
    options.keyFile === undefined ? generateKeyPairSync('ed25519') : loadOrCreate(options.keyFile);
  const fingerprint = createHash('sha256')
    .update(publicKey.export({ format: 'der', type: 'spki' }))
    .digest('hex')
    .slice(0, 16);
  const keyId = `local-fake:${fingerprint}`;
  const publicKeys = new Map<string, KeyObject>([[keyId, publicKey]]);

  const signer: AuditSigner = {
    keyId,
    algorithm: ALGORITHM,
    sign: (message) => Promise.resolve(sign(null, message, privateKey)),
  };
  const verifier: AuditSignatureVerifier = {
    verify: (id, message, signature) => {
      const key = publicKeys.get(id);
      if (key === undefined) return Promise.resolve(false);
      try {
        return Promise.resolve(verify(null, message, key, signature));
      } catch {
        return Promise.resolve(false);
      }
    },
  };
  return { signer, verifier };
}
