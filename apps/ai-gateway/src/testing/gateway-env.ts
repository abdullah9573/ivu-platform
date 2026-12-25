/** A complete, valid development environment for the gateway settings, with overrides. */
export function gatewayEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'development',
    AUTH_ISSUER: 'http://localhost:8180/realms/ivu',
    AUTH_JWKS_URI: 'http://localhost:8180/realms/ivu/protocol/openid-connect/certs',
    AI_GATEWAY_CALLER_CLIENT_IDS: 'ivu-ai-gateway-caller',
    DATABASE_HOST: '127.0.0.1',
    DATABASE_NAME: 'ivu',
    DATABASE_AI_GATEWAY_PASSWORD: 'local-test-not-a-secret',
    VALKEY_HOST: '127.0.0.1',
    VALKEY_AI_GATEWAY_PASSWORD: 'local-test-not-a-secret',
    AWS_REGION: 'us-east-1',
    AWS_ENDPOINT_URL: 'http://localhost:4566',
    AI_PAYLOAD_BUCKET: 'ivu-local-ai-payloads',
    AI_MODEL_PROVIDER: 'fake',
    AI_CALL_SCOPE_JWKS: JSON.stringify({
      keys: [{ kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43), kid: 'scope-local-1' }],
    }),
    ...overrides,
  };
}
