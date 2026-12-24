import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { decodeJwt } from 'jose';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { specContainerLabels } from '../db/testing/shared-state.js';
import { KeycloakIdentityAdmin } from './keycloak-identity-admin.js';
import { ENROLMENT_LINK_LIFESPAN_SECONDS } from './identity-jobs/mfa-enrolment-job.js';

// An opt-in live test of the Keycloak admin adapter (decision log
// 2026-12-19, task 12 review Q4: required before the worker runs the
// identity jobs; Milestone 0 task 14; threat model IDN-1, IDN-4). It starts
// the pinned Keycloak image with the repository's realm file and checks,
// against the real admin REST API and the real `ivu-api-identity-admin`
// client (realm-management manage-users only):
//
// - login-policy role mappings through `role-mappings/realm/available`;
// - the execute-actions email: the link reaches a local test mail server,
//   and its action token lives exactly one hour (ENROLMENT_LINK_LIFESPAN_SECONDS);
// - listing and deleting a second factor (deleting twice is fine);
// - disabling the user without touching other fields; ending sessions;
// - staff provisioning (Milestone 1 task 3): a user created with the
//   admin-only `ivu_person_id` attribute (realm user profile) and an
//   unverified email, found again only by that attribute, a 409 for an email
//   Keycloak already holds (never linked), and the setup link (verify email,
//   password, one-time code; one hour);
// - a name the realm's person-name rule refuses answers profile_invalid
//   (task 3 review N1);
// - the sessions of a user with their start time, and ending one session
//   (task 3 review B1); sessions are made by admin impersonation, since the
//   realm allows no password grant.
//
// It is skipped unless IVU_KEYCLOAK_LIVE_TEST=1 (the Keycloak image is large
// and slow to start): `IVU_KEYCLOAK_LIVE_TEST=1 pnpm --filter @ivu/api exec
// vitest run --config vitest.integration.config.ts keycloak-identity-admin.live`.
// Only clearly fake data: example.com addresses, random passwords.

const LIVE = process.env.IVU_KEYCLOAK_LIVE_TEST === '1';
const COMPOSE = fileURLToPath(
  new URL('../../../../../docker/keycloak/compose.yaml', import.meta.url),
);
const REALM_FILE = fileURLToPath(
  new URL('../../../../../docker/keycloak/realm-ivu.json', import.meta.url),
);

/** The image of docker/keycloak/compose.yaml, pinned by digest. */
async function keycloakImage(): Promise<string> {
  const match = /image:\s*(quay\.io\/keycloak\/keycloak:\S+@sha256:[0-9a-f]{64})/.exec(
    await readFile(COMPOSE, 'utf8'),
  );
  if (match?.[1] === undefined) throw new Error('no pinned Keycloak image in compose.yaml');
  return match[1];
}

/**
 * A minimal SMTP sink for the test: accepts every message and keeps its
 * text. No TLS and no authentication are offered, so Keycloak sends plain.
 * It listens on every interface (a random port, for the test's lifetime
 * only), because on Linux the container reaches the host through the
 * Docker bridge gateway, not the loopback address.
 */
class MailSink {
  readonly messages: string[] = [];
  private readonly server: Server;

  constructor() {
    this.server = createServer((socket) => this.session(socket));
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, '0.0.0.0', resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    await new Promise((resolve) => this.server.close(resolve));
  }

  private session(socket: Socket): void {
    let buffer = '';
    let inData = false;
    let message = '';
    socket.write('220 mail.example.com test sink\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index: number;
      while ((index = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            this.messages.push(message);
            message = '';
            socket.write('250 queued\r\n');
          } else {
            message += `${line.startsWith('..') ? line.slice(1) : line}\r\n`;
          }
          continue;
        }
        const command = line.slice(0, 4).toUpperCase();
        if (command === 'EHLO' || command === 'HELO') socket.write('250 mail.example.com\r\n');
        else if (command === 'DATA') {
          inData = true;
          socket.write('354 end with .\r\n');
        } else if (command === 'QUIT') {
          socket.end('221 bye\r\n');
        } else socket.write('250 ok\r\n');
      }
    });
    socket.on('error', () => undefined);
  }
}

describe.skipIf(!LIVE)('Keycloak admin adapter against a live Keycloak (opt-in)', () => {
  let container: StartedTestContainer;
  let base: string;
  let adminToken: string;
  let adapter: KeycloakIdentityAdmin;
  const mail = new MailSink();
  const adminUser = `test-admin-${randomBytes(4).toString('hex')}`;
  const adminPassword = `test-only-${randomBytes(16).toString('hex')}`;

  async function admin(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown; location: string | null }> {
    const response = await fetch(`${base}/admin/realms/ivu${path}`, {
      method,
      headers: {
        authorization: `Bearer ${adminToken}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      json: text.length > 0 ? (JSON.parse(text) as unknown) : null,
      location: response.headers.get('location'),
    };
  }

  /** A user with a verified example.com email and a self-enrolled one-time code. */
  async function userWithOtp(): Promise<string> {
    const username = `example-user-${randomBytes(4).toString('hex')}`;
    const imported = await admin('POST', '/partialImport', {
      ifResourceExists: 'FAIL',
      users: [
        {
          username,
          email: `${username}@example.com`,
          emailVerified: true,
          enabled: true,
          firstName: 'Example',
          lastName: 'User',
          credentials: [
            {
              type: 'otp',
              userLabel: 'example',
              secretData: JSON.stringify({ value: 'JBSWY3DPEHPK3PXP' }),
              credentialData: JSON.stringify({
                subType: 'totp',
                digits: 6,
                period: 30,
                algorithm: 'HmacSHA1',
                counter: 0,
              }),
            },
          ],
        },
      ],
    });
    expect(imported.status).toBe(200);
    const found = await admin('GET', `/users?username=${username}&exact=true`);
    const id = (found.json as { id: string }[])[0]?.id;
    if (id === undefined) throw new Error('imported user not found');
    return id;
  }

  async function realmRoleNames(userId: string): Promise<string[]> {
    const response = await admin('GET', `/users/${userId}/role-mappings/realm`);
    return (response.json as { name: string }[]).map((role) => role.name).sort();
  }

  beforeAll(async () => {
    const smtpPort = await mail.listen();
    container = await new GenericContainer(await keycloakImage())
      .withCommand(['start-dev', '--import-realm'])
      .withEnvironment({
        KC_BOOTSTRAP_ADMIN_USERNAME: adminUser,
        KC_BOOTSTRAP_ADMIN_PASSWORD: adminPassword,
        KC_HTTP_PORT: '8080',
        KC_HEALTH_ENABLED: 'true',
        IVU_WEB_BASE_URL: 'http://localhost:3100',
        // The back-channel logout URL placeholder of the realm file (PR #26).
        IVU_API_BASE_URL: 'http://host.docker.internal:3000',
        // The secret placeholders of the OpenFGA clients (Milestone 1 task 5).
        OPENFGA_API_CLIENT_SECRET: `test-only-${randomBytes(16).toString('hex')}`,
        OPENFGA_SYNC_CLIENT_SECRET: `test-only-${randomBytes(16).toString('hex')}`,
        OPENFGA_DEPLOY_CLIENT_SECRET: `test-only-${randomBytes(16).toString('hex')}`,
      })
      .withCopyFilesToContainer([
        { source: REALM_FILE, target: '/opt/keycloak/data/import/realm-ivu.json' },
      ])
      .withExtraHosts([{ host: 'host.docker.internal', ipAddress: 'host-gateway' }])
      .withExposedPorts(8080)
      .withWaitStrategy(Wait.forHttp('/realms/ivu', 8080).forStatusCode(200))
      .withStartupTimeout(240_000)
      // Shared local runs: removed by the next run after a crash (Ryuk is off).
      .withLabels(specContainerLabels())
      .start();
    base = `http://${container.getHost()}:${container.getMappedPort(8080)}`;
    // Requests reach the container through the Docker port mapping, which
    // Keycloak may count as external and refuse over plain HTTP. Inside
    // the throwaway container only, allow HTTP for both realms (the realm
    // file itself is not changed).
    const kcadm = async (args: string[]) => {
      const result = await container.exec(['/opt/keycloak/bin/kcadm.sh', ...args]);
      if (result.exitCode !== 0) throw new Error(`kcadm failed: ${args[0] ?? ''}`);
    };
    await kcadm([
      'config',
      'credentials',
      '--server',
      'http://localhost:8080',
      '--realm',
      'master',
      '--user',
      adminUser,
      '--password',
      adminPassword,
    ]);
    await kcadm(['update', 'realms/master', '-s', 'sslRequired=NONE']);
    await kcadm(['update', 'realms/ivu', '-s', 'sslRequired=NONE']);

    const token = await fetch(`${base}/realms/master/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: 'admin-cli',
        username: adminUser,
        password: adminPassword,
      }).toString(),
    });
    const tokenBody = (await token.json()) as { access_token?: string; error?: string };
    if (tokenBody.access_token === undefined) {
      throw new Error(`master admin token refused (${token.status} ${tokenBody.error ?? ''})`);
    }
    adminToken = tokenBody.access_token;

    // The local test mail server, reached from the container through the host gateway.
    const realm = await admin('GET', '');
    expect(
      (
        await admin('PUT', '', {
          ...(realm.json as object),
          smtpServer: {
            host: 'host.docker.internal',
            port: String(smtpPort),
            from: 'noreply@example.com',
            fromDisplayName: 'Example IVU',
          },
        })
      ).status,
    ).toBe(204);
    // The client secret is generated on import; read a fresh one, as an
    // operator would put it into the worker's secret store.
    const clients = await admin('GET', '/clients?clientId=ivu-api-identity-admin');
    const clientId = (clients.json as { id: string }[])[0]!.id;
    const secret = await admin('POST', `/clients/${clientId}/client-secret`);
    adapter = new KeycloakIdentityAdmin({
      jwksUri: `${base}/realms/ivu/protocol/openid-connect/certs`,
      clientId: 'ivu-api-identity-admin',
      clientSecret: (secret.json as { value: string }).value,
      timeoutMs: 15_000,
    });
  }, 300_000);

  afterAll(async () => {
    await container?.stop();
    await mail.close();
  });

  it('maps and removes the login-policy roles with manage-users only, idempotently', async () => {
    const userId = await userWithOtp();

    await adapter.addLoginPolicyRole(userId, 'ivu-mfa-required');
    await adapter.addLoginPolicyRole(userId, 'ivu-mfa-required');
    await adapter.addLoginPolicyRole(userId, 'ivu-mfa-phishing-resistant');
    expect(await realmRoleNames(userId)).toEqual(
      expect.arrayContaining(['ivu-mfa-phishing-resistant', 'ivu-mfa-required']),
    );

    await adapter.removeLoginPolicyRole(userId, 'ivu-mfa-phishing-resistant');
    await adapter.removeLoginPolicyRole(userId, 'ivu-mfa-phishing-resistant');
    const remaining = await realmRoleNames(userId);
    expect(remaining).toContain('ivu-mfa-required');
    expect(remaining).not.toContain('ivu-mfa-phishing-resistant');
  });

  it('lists the self-enrolled second factor and deletes it (twice is fine)', async () => {
    const userId = await userWithOtp();

    const factors = await adapter.listSecondFactors(userId);
    expect(factors.map((factor) => factor.type)).toEqual(['otp']);
    await adapter.deleteCredential(userId, factors[0]!.id);
    await adapter.deleteCredential(userId, factors[0]!.id);

    expect(await adapter.listSecondFactors(userId)).toEqual([]);
  });

  it('emails the enrolment link, whose action token lives exactly one hour', async () => {
    const userId = await userWithOtp();
    const before = mail.messages.length;

    await adapter.sendEnrolmentLink(userId, 'CONFIGURE_TOTP', ENROLMENT_LINK_LIFESPAN_SECONDS);

    const deadline = Date.now() + 20_000;
    while (mail.messages.length === before && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    // Quoted-printable bodies: join soft line breaks and decode `=3D`.
    const text = mail.messages.slice(before).join('\n').replace(/=\r\n/g, '').replace(/=3D/gi, '=');
    const key = /[?&]key=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/.exec(text)?.[1];
    expect(key).toBeDefined();
    const claims = decodeJwt(key!);
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(ENROLMENT_LINK_LIFESPAN_SECONDS);
    expect(claims.sub).toBe(userId);
    expect(claims.typ).toBe('execute-actions');
    expect(claims.rqac).toEqual(['CONFIGURE_TOTP']);
    // The link signs in to the staff portal client.
    expect(claims.azp).toBe('ivu-staff');
  });

  it('disables the user without changing their other fields, and ends their sessions', async () => {
    const userId = await userWithOtp();
    const before = (await admin('GET', `/users/${userId}`)).json as Record<string, unknown>;

    await adapter.disableUser(userId);
    await adapter.endAllSessions(userId);

    const after = (await admin('GET', `/users/${userId}`)).json as Record<string, unknown>;
    expect(after.enabled).toBe(false);
    expect({
      email: after.email,
      emailVerified: after.emailVerified,
      username: after.username,
    }).toEqual({
      email: before.email,
      emailVerified: before.emailVerified,
      username: before.username,
    });
    expect((await adapter.listSecondFactors(userId)).map((factor) => factor.type)).toEqual(['otp']);
  });

  it('creates a staff user for exactly one person id and finds it only by that id (task 3, Q3)', async () => {
    const personId = randomUUID();
    const email = `example-staff-${randomBytes(4).toString('hex')}@example.com`;

    expect(await adapter.findStaffUser(personId)).toBeUndefined();
    const created = await adapter.createStaffUser({
      personId,
      email,
      givenName: 'Example',
      familyName: 'Staff',
    });

    if (typeof created === 'string') throw new Error('unexpected refusal');
    expect(await adapter.findStaffUser(personId)).toBe(created.subject);
    // A different person id with the same prefix never matches.
    expect(await adapter.findStaffUser(`${personId.slice(0, 35)}0`)).toBeUndefined();
    const user = (await admin('GET', `/users/${created.subject}`)).json as {
      email: string;
      emailVerified: boolean;
      enabled: boolean;
      attributes?: Record<string, string[]>;
    };
    expect(user).toMatchObject({ email, emailVerified: false, enabled: true });
    expect(user.attributes?.ivu_person_id).toEqual([personId]);
    expect(await adapter.hasPassword(created.subject)).toBe(false);
  });

  it('answers email_in_use for an email Keycloak already holds and creates nothing (Q3)', async () => {
    const existing = await userWithOtp();
    const email = ((await admin('GET', `/users/${existing}`)).json as { email: string }).email;
    const personId = randomUUID();

    const created = await adapter.createStaffUser({
      personId,
      email,
      givenName: 'Example',
      familyName: 'Staff',
    });

    expect(created).toBe('email_in_use');
    expect(await adapter.findStaffUser(personId)).toBeUndefined();
    const attributes = (
      (await admin('GET', `/users/${existing}`)).json as {
        attributes?: Record<string, string[]>;
      }
    ).attributes;
    expect(attributes?.ivu_person_id).toBeUndefined();
  });

  it('emails the setup link: verify email, password, one-time code, one hour, staff client', async () => {
    const created = await adapter.createStaffUser({
      personId: randomUUID(),
      email: `example-setup-${randomBytes(4).toString('hex')}@example.com`,
      givenName: 'Example',
      familyName: 'Staff',
    });
    if (typeof created === 'string') throw new Error('unexpected refusal');
    const before = mail.messages.length;

    await adapter.sendAccountSetupLink(created.subject, ENROLMENT_LINK_LIFESPAN_SECONDS);

    const deadline = Date.now() + 20_000;
    while (mail.messages.length === before && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const text = mail.messages.slice(before).join('\n').replace(/=\r\n/g, '').replace(/=3D/gi, '=');
    const key = /[?&]key=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/.exec(text)?.[1];
    expect(key).toBeDefined();
    const claims = decodeJwt(key!);
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(ENROLMENT_LINK_LIFESPAN_SECONDS);
    expect(claims.sub).toBe(created.subject);
    expect(claims.rqac).toEqual(['VERIFY_EMAIL', 'UPDATE_PASSWORD', 'CONFIGURE_TOTP']);
    expect(claims.azp).toBe('ivu-staff');
    // Sending the link verifies nothing: only the person completing it does (R3-5).
    const user = (await admin('GET', `/users/${created.subject}`)).json as {
      emailVerified: boolean;
    };
    expect(user.emailVerified).toBe(false);
  });

  it('answers profile_invalid for a name the realm person-name rule refuses (review N1)', async () => {
    const created = await adapter.createStaffUser({
      personId: randomUUID(),
      email: `example-name-${randomBytes(4).toString('hex')}@example.com`,
      givenName: 'Exa<mple',
      familyName: 'Staff',
    });

    expect(created).toBe('profile_invalid');
  });

  it('lists the sessions of a user with their start and ends exactly one (review B1)', async () => {
    const userId = await userWithOtp();
    const before = Date.now();
    for (let index = 0; index < 2; index += 1) {
      const impersonated = await admin('POST', `/users/${userId}/impersonation`);
      expect(impersonated.status).toBe(200);
    }

    const sessions = await adapter.listSessions(userId);
    expect(sessions).toHaveLength(2);
    for (const session of sessions) {
      expect(session.startedAt.getTime()).toBeGreaterThanOrEqual(before - 5_000);
      expect(session.startedAt.getTime()).toBeLessThanOrEqual(Date.now() + 5_000);
    }
    await adapter.endSession(sessions[0]!.id);
    await adapter.endSession(sessions[0]!.id);

    expect((await adapter.listSessions(userId)).map((session) => session.id)).toEqual([
      sessions[1]!.id,
    ]);
  });

  it('refuses to act without the right client secret', async () => {
    const wrong = new KeycloakIdentityAdmin({
      jwksUri: `${base}/realms/ivu/protocol/openid-connect/certs`,
      clientId: 'ivu-api-identity-admin',
      clientSecret: `test-only-${randomUUID()}`,
    });

    await expect(wrong.disableUser(randomUUID())).rejects.toMatchObject({ step: 'token' });
  });
});
