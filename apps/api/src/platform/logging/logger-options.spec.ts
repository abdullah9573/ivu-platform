import { Writable } from 'node:stream';
import { pino } from 'pino';
import { parseConfig } from '../config/config.js';
import { runWithCorrelationId } from '../context/correlation-context.js';
import { buildPinoOptions, REDACTED } from './logger-options.js';

const config = parseConfig({
  NODE_ENV: 'production',
  LOG_LEVEL: 'info',
  // Production needs https sign-in URLs (fake example host).
  AUTH_ISSUER: 'https://id.example.com/realms/ivu',
  AUTH_JWKS_URI: 'https://id.example.com/realms/ivu/protocol/openid-connect/certs',
  // Production names its own files bucket (fake name, M1-6).
  FILES_BUCKET: 'ivu-pilot-files-fake',
});
// 2026-01-02T03:04:05.678Z: an injected clock, never the real time.
const FIXED_TIME_MS = Date.UTC(2026, 0, 2, 3, 4, 5, 678);

function captureLogger(): { logger: pino.Logger; lines: () => Record<string, unknown>[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  const logger = pino(buildPinoOptions(config, { now: () => FIXED_TIME_MS }), stream);
  const lines = (): Record<string, unknown>[] =>
    chunks
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { logger, lines };
}

// Clearly fake values only (.claude/rules/tests.md).
const FAKE = {
  authorization: 'Bearer fake-token-abc',
  cookie: 'session=fake-session-cookie',
  password: 'fake-password-123',
  email: 'student@example.com',
  phone: '+10000000000',
  token: 'fake-token-xyz',
  nationalId: 'FAKE-NATIONAL-ID-0000',
  passport: 'FAKE-PASSPORT-0000',
  dateOfBirth: '2000-01-01',
  iban: 'XX00FAKE0000000000',
  pin: '0000-fake-pin',
  ip: '192.0.2.10',
  userAgent: 'FakeAgent/1.0',
};

function expectNoFakeValue(text: string): void {
  for (const value of Object.values(FAKE)) {
    expect(text).not.toContain(value);
  }
}

describe('log redaction (SEC-08, NFR-10)', () => {
  it('redacts secrets and personal data whatever the key spelling', () => {
    const { logger, lines } = captureLogger();

    logger.info(
      {
        headers: {
          Authorization: FAKE.authorization,
          COOKIE: FAKE.cookie,
          'Set-Cookie': FAKE.cookie,
          'X-Api-Key': FAKE.token,
          'x-auth-token': FAKE.token,
          'X-CSRF-Token': FAKE.token,
          'User-Agent': FAKE.userAgent,
          'x-forwarded-for': FAKE.ip,
          accept: 'application/json',
        },
        Password: FAKE.password,
        user: {
          email: FAKE.email,
          Phone: FAKE.phone,
          phone_number: FAKE.phone,
          nationalId: FAKE.nationalId,
          national_id: FAKE.nationalId,
          passport: FAKE.passport,
          dateOfBirth: FAKE.dateOfBirth,
          date_of_birth: FAKE.dateOfBirth,
          iban: FAKE.iban,
          pin: FAKE.pin,
          ipAddress: FAKE.ip,
        },
        body: { refresh_token: FAKE.token, sessionToken: FAKE.token, newPassword: FAKE.password },
        status: 'ok',
      },
      'sign-in attempt',
    );

    const [line] = lines();
    expectNoFakeValue(JSON.stringify(line));
    expect(line).toMatchObject({
      headers: { Authorization: REDACTED, 'Set-Cookie': REDACTED, accept: 'application/json' },
      Password: REDACTED,
      user: { email: REDACTED, nationalId: REDACTED, iban: REDACTED },
      status: 'ok',
      msg: 'sign-in attempt',
    });
  });

  it('redacts fields nested four and more levels deep', () => {
    const { logger, lines } = captureLogger();

    logger.info({
      a: { b: { c: { d: { password: FAKE.password, e: { f: { email: FAKE.email } } } } } },
      list: [{ deep: [{ token: FAKE.token }] }],
    });

    const [line] = lines();
    expectNoFakeValue(JSON.stringify(line));
    expect(line).toMatchObject({ a: { b: { c: { d: { password: REDACTED } } } } });
  });

  it('logs only type, message, stack and code of an HTTP-client error', () => {
    const { logger, lines } = captureLogger();
    const error = Object.assign(new Error('Request failed with status code 401'), {
      code: 'ERR_BAD_REQUEST',
      config: { headers: { Authorization: FAKE.authorization }, data: { email: FAKE.email } },
      response: {
        status: 401,
        config: { headers: { authorization: FAKE.authorization } },
        data: { password: FAKE.password },
      },
    });

    logger.error({ err: error }, 'call failed');
    logger.error({ context: { cause: error } }, 'nested failure');

    const [direct, nested] = lines();
    expectNoFakeValue(JSON.stringify([direct, nested]));
    expect(direct?.err).toEqual({
      type: 'Error',
      message: 'Request failed with status code 401',
      stack: expect.stringContaining('Request failed') as unknown,
      code: 'ERR_BAD_REQUEST',
    });
    expect(nested).toMatchObject({
      context: { cause: { type: 'Error', code: 'ERR_BAD_REQUEST' } },
    });
  });

  it('does not change the object the caller logged', () => {
    const { logger } = captureLogger();
    const input = { user: { email: FAKE.email } };

    logger.info(input);

    expect(input.user.email).toBe(FAKE.email);
  });
});

describe('log format', () => {
  it('writes JSON with the level as a label and the injected time in ISO UTC', () => {
    const { logger, lines } = captureLogger();

    logger.info('hello');

    const [line] = lines();
    expect(line).toMatchObject({ level: 'info', msg: 'hello', time: '2026-01-02T03:04:05.678Z' });
  });

  it('adds the correlation ID to log lines written inside a job context', () => {
    const { logger, lines } = captureLogger();
    const id = '6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b';

    runWithCorrelationId(id, () => logger.info('job step'));
    runWithCorrelationId('invalid-job-id', () => logger.info('replaced'));
    logger.info('outside');

    const [inside, replaced, outside] = lines();
    expect(inside?.correlationId).toBe(id);
    expect(replaced?.correlationIdReplaced).toBe(true);
    expect(outside).not.toHaveProperty('correlationId');
  });
});
