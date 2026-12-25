// Makes a local key pair for the signed scope of AI gateway calls (Milestone
// 2 task 18a): the private JWK for the API process only (setting
// AI_CALL_SCOPE_SIGNING_JWK in /.env; the worker refuses it) and the public key set for the gateway
// (AI_CALL_SCOPE_JWKS in /.env.ai-gateway or the Compose service). Local
// development only: in AWS the key lives in Secrets Manager (task M2-66).
//
// Usage: node scripts/ai-call-scope-keys.js [key-id]
// Prints both settings; nothing is written to disk.
import { generateKeyPairSync } from 'node:crypto';

const kid = process.argv[2] ?? `scope-local-${new Date().toISOString().slice(0, 10)}`;
if (!/^[A-Za-z0-9._-]{1,64}$/.test(kid)) {
  process.stderr.write(
    'ai-call-scope-keys: the key id is 1 to 64 letters, digits, dots, dashes or underscores\n',
  );
  process.exit(2);
}
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const privateJwk = { ...privateKey.export({ format: 'jwk' }), kid, alg: 'EdDSA' };
const publicJwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'EdDSA' };
process.stdout.write(`AI_CALL_SCOPE_SIGNING_JWK=${JSON.stringify(privateJwk)}\n`);
process.stdout.write(`AI_CALL_SCOPE_JWKS=${JSON.stringify({ keys: [publicJwk] })}\n`);
