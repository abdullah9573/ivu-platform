import { randomUUID } from 'node:crypto';
import {
  asOwnerRole,
  bootstrapGrant,
  fakeEmail,
  registerFakePerson,
  type FakePerson,
} from '../../platform/db/testing/identity-fixtures.js';
import type { PilotApp } from './pilot-app.js';

// The people and the HTTP calls of the CMS pilot journey (Milestone 1 task
// 68). Staff get their role through the bootstrap runbook fixture; their
// tokens are the staff client's, with MFA and a fresh sign-in (step-up),
// and HQ's privileged holders sign in with a phishing-resistant key (IDN-1,
// IDN-10). Applicants and students use the applicant client. Every person
// and value is fake.

/** A staff member of the journey and whether their sign-in needs a hardware key. */
export interface PilotStaff extends FakePerson {
  readonly strong: boolean;
}

/** Roles whose holders must sign in with a phishing-resistant factor (privileged HQ roles). */
const STRONG_ROLES = new Set(['registrar', 'franchise_director', 'hq_finance_approver']);

async function staffMembership(pilot: PilotApp, tenantId: string, person: FakePerson) {
  const membershipId = randomUUID();
  await asOwnerRole(pilot.db, 'fn_core_memberships', async (client) => {
    await client.query(
      `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
       VALUES ($1, $2, $3, 'staff', 'new_person', now() - interval '1 day')`,
      [tenantId, membershipId, person.personId],
    );
    await client.query(`SELECT core.apply_person_link($1, $2, 'staff', $3, NULL, NULL, NULL)`, [
      tenantId,
      person.personId,
      membershipId,
    ]);
  });
  return membershipId;
}

/** A fake person holding `roleCode` on `tenantId` (grants reach OpenFGA at the next syncGrants). */
export async function staffMember(
  pilot: PilotApp,
  tenantId: string,
  roleCode: string,
  options: { readonly secondApprovedBy?: string } = {},
): Promise<PilotStaff> {
  const person = await registerFakePerson(pilot.api, pilot.keyStore, fakeEmail(roleCode));
  await bootstrapGrant(pilot.db, {
    tenantId,
    membershipId: await staffMembership(pilot, tenantId, person),
    roleCode,
    requestedBy: pilot.seeded.runbookA.personId,
    approvedBy: pilot.seeded.runbookB.personId,
    ...(options.secondApprovedBy === undefined
      ? {}
      : { secondApprovedBy: options.secondApprovedBy }),
  });
  return { ...person, strong: STRONG_ROLES.has(roleCode) };
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** A staff access token at the real time, signed in a few seconds ago (fresh step-up). */
export function staffToken(pilot: PilotApp, person: PilotStaff): Promise<string> {
  const now = nowSeconds();
  return pilot.tokens.person({
    claims: {
      sub: person.subject,
      azp: 'ivu-staff',
      sid: randomUUID(),
      acr: 'mfa',
      amr: person.strong ? ['pwd', 'hwk'] : ['pwd', 'otp'],
      iat: now - 5,
      auth_time: now - 10,
      exp: now + 240,
    },
  });
}

/** An applicant-client access token (applicants and students), optionally with a verified email. */
export function applicantToken(pilot: PilotApp, subject: string, email?: string): Promise<string> {
  const now = nowSeconds();
  return pilot.tokens.person({
    claims: {
      sub: subject,
      azp: 'ivu-applicant',
      sid: randomUUID(),
      acr: 'pwd',
      amr: ['pwd'],
      iat: now - 5,
      auth_time: now - 10,
      exp: now + 240,
      ...(email === undefined ? {} : { email, email_verified: true }),
    },
  });
}

/** One API answer: its status and JSON body. */
export interface PilotResponse<T = Record<string, unknown>> {
  readonly status: number;
  readonly body: T;
}

/** Options of one call: the Idempotency-Key to reuse (a retry) and the JSON body. */
export interface CallOptions {
  readonly key?: string;
  readonly body?: unknown;
}

/** Calls the API as the token's holder; every write carries an Idempotency-Key. */
export async function call<T = Record<string, unknown>>(
  pilot: PilotApp,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  url: string,
  token: string | undefined,
  options: CallOptions = {},
): Promise<PilotResponse<T>> {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET') headers['idempotency-key'] = options.key ?? `test-${randomUUID()}`;
  const response = await pilot.app.inject({
    method,
    url,
    headers,
    ...(options.body === undefined ? {} : { payload: options.body as Record<string, unknown> }),
  });
  const text = response.body;
  return { status: response.statusCode, body: (text === '' ? {} : JSON.parse(text)) as T };
}

/** Calls the API and fails with the answer when the status is not the expected one. */
export async function expectCall<T = Record<string, unknown>>(
  expected: number,
  ...args: Parameters<typeof call>
): Promise<T> {
  const response = await call<T>(...args);
  if (response.status !== expected) {
    const [, method, url] = args;
    throw new Error(
      `${method} ${url}: expected ${expected}, got ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
  return response.body;
}
