import { gatewayEnv } from '../testing/gateway-env.js';
import { GatewayConfigError, loadGatewayConfig } from './config.js';

// The gateway settings (Milestone 2 task 17): checked at startup, local
// stand-ins refused in production, messages that name settings, not values.

describe('gateway settings', () => {
  it('reads a development environment with its defaults', () => {
    const config = loadGatewayConfig(gatewayEnv());
    expect(config.PORT).toBe(3300);
    expect(config.AI_GATEWAY_AUDIENCE).toBe('ivu-ai-gateway');
    expect(config.AI_GATEWAY_CALLER_CLIENT_IDS).toEqual(['ivu-ai-gateway-caller']);
    expect(config.AI_PROVIDER_MAX_ATTEMPTS).toBe(2);
  });

  it('names a missing setting without its value', () => {
    const env = gatewayEnv({ DATABASE_AI_GATEWAY_PASSWORD: undefined, AI_MODEL_PROVIDER: 'other' });
    expect(() => loadGatewayConfig(env)).toThrow(
      new GatewayConfigError('invalid settings: AI_MODEL_PROVIDER, DATABASE_AI_GATEWAY_PASSWORD'),
    );
  });

  it('refuses every local stand-in in production', () => {
    let message = '';
    try {
      loadGatewayConfig(gatewayEnv({ NODE_ENV: 'production' }));
    } catch (error) {
      message = (error as Error).message;
    }
    for (const name of [
      'AI_MODEL_PROVIDER',
      'DATABASE_SSL',
      'VALKEY_TLS',
      'AWS_ENDPOINT_URL',
      'AUTH_ISSUER',
    ]) {
      expect(message).toContain(name);
    }
    expect(message).not.toContain('not-a-secret');
  });

  it('caps the provider attempts at three', () => {
    expect(() => loadGatewayConfig(gatewayEnv({ AI_PROVIDER_MAX_ATTEMPTS: '4' }))).toThrow(
      /AI_PROVIDER_MAX_ATTEMPTS/,
    );
  });
});
