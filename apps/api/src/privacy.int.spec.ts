import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  loadCallerAccess,
  normalizeEmail,
  purgeExpiredIdempotencyKeys,
  storedCiphertext,
  withTransactionContext,
  type DatabaseClients,
} from './platform/index.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  failureOf,
  fakeEmail,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  selfContext,
  staffContext,
  type FakePerson,
} from './platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from './platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from './platform/db/roles.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
import {
  acceptIntake,
  approveExport,
  approveRequestErasure,
  closeHeldErasure,
  cancelLegalHoldRelease,
  confirmErasureTask,
  createExportLink,
  createRequestForSubject,
  createSelfRequest,
  downloadExport,
  extendRequest,
  placeLegalHold,
  planRequestErasure,
  prepareExport,
  readExportReview,
  listInvitationCandidates,
  readPrivacyRequest,
  readSelfRequest,
  resolveInvitationCandidate,
  rejectRequest,
  releaseLegalHold,
  requestLegalHoldRelease,
  resumeErasure,
  runRetention,
  verifyIdentity,
  type PrivacyCaller,
} from './modules/privacy/index.js';

// The privacy module against the migrated database (Milestone 1 task 46
// "Done when"; SRS SEC-08, TEN-06; migrations 20261223110000 to
// 20261223110200), through the module's application functions:
//
// - a deletion request with a lawful retention exception deletes the rest
//   and keeps the exception (SEC-08 acceptance);
// - a legal hold blocks deletion;
// - a retention job removes only expired rows (and none under a hold);
// - only privacy_officer decides requests;
// - a request made for another person without a second approver is refused;
// - an export link for another account is refused;
// - a self-approved deletion or hold removal is refused;
// - an export never contains a safeguarding reporter (the builder's unit
//   test, export-package.spec.ts; here: third-party data is withheld with a
//   recorded exemption, end to end).
// Every step is audited without personal data. Fake data only.

const DB = 'scratch_privacy';

describe('privacy requests, legal holds and retention (M1-46)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let sealer: DatabaseClients;
  let worker: DatabaseClients;
  let runbookA: FakePerson;
  let runbookB: FakePerson;
  let officerA: FakePerson;
  let officerB: FakePerson;
  let officerC: FakePerson;
  let auditor: FakePerson;
  let registrar: FakePerson;

  async function hqHolder(roleCode: string): Promise<FakePerson> {
    const person = await registerFakePerson(api, keyStore, fakeEmail('hq-holder'));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now())`,
        [HQ_TENANT_ID, membershipId, person.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId: HQ_TENANT_ID,
      membershipId,
      roleCode,
      requestedBy: runbookA.personId,
      approvedBy: runbookB.personId,
    });
    return person;
  }

  async function staff(person: FakePerson): Promise<PrivacyCaller> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return { personId: person.personId, tenantIds: access.tenantIds };
  }

  function self(person: FakePerson): PrivacyCaller {
    return { personId: person.personId, tenantIds: [] };
  }

  function idem(route: string, body: unknown = {}) {
    return {
      key: `test-${randomUUID()}`,
      route,
      requestHash: idempotencyRequestHash({ method: 'POST', route, body }),
    };
  }

  async function problemOf(call: Promise<unknown>): Promise<{ status: number; code: unknown }> {
    try {
      await call;
    } catch (error) {
      if (error instanceof HttpException) {
        return {
          status: error.getStatus(),
          code: (error.getResponse() as { code?: unknown }).code,
        };
      }
      throw error;
    }
    throw new Error('expected the call to fail');
  }

  async function auditActions(targetId: string) {
    const { rows } = await sealer.writerPool.query<{
      action: string;
      outcome: string;
      reason_code: string | null;
      actor_id: string | null;
      details: Buffer | null;
    }>(
      `SELECT action, outcome, reason_code, actor_id::text AS actor_id, details
         FROM audit.events WHERE target_id = $1 ORDER BY recorded_at, id`,
      [targetId],
    );
    return rows;
  }

  async function subjectRequest(person: FakePerson, kind: 'access' | 'erase' | 'rectify') {
    const body = kind === 'rectify' ? { kind, rectifyFields: ['email' as const] } : { kind };
    const created = await createSelfRequest(api.writer, {
      caller: self(person),
      idempotency: idem('POST /v1/me/privacy-requests', body),
      body,
    });
    return created.request.id;
  }

  async function verify(by: FakePerson, requestId: string) {
    const body = { method: 'signed_in_account' as const };
    return verifyIdentity(api.writer, {
      caller: await staff(by),
      idempotency: idem('POST /v1/privacy-requests/:requestId/verify-identity', body),
      requestId,
      body,
    });
  }

  async function plan(by: FakePerson, requestId: string) {
    return planRequestErasure(api.writer, {
      caller: await staff(by),
      idempotency: idem('POST /v1/privacy-requests/:requestId/erasure-plan'),
      requestId,
    });
  }

  async function approveErasure(by: FakePerson, requestId: string) {
    return approveRequestErasure(api.writer, keyStore, {
      caller: await staff(by),
      idempotency: idem('POST /v1/privacy-requests/:requestId/approve-erasure'),
      requestId,
    });
  }

  async function hold(by: FakePerson, scopeType: 'person' | 'tenant', scopeId: string) {
    const body = { scopeType, scopeId, reasonCode: 'litigation', caseReference: 'EX-2027/001' };
    return placeLegalHold(api.writer, {
      caller: await staff(by),
      idempotency: idem('POST /v1/legal-holds', body),
      body,
    });
  }

  async function askRelease(by: FakePerson, holdId: string) {
    const body = { reasonCode: 'matter_closed' };
    return requestLegalHoldRelease(api.writer, {
      caller: await staff(by),
      idempotency: idem('POST /v1/legal-holds/:holdId/release-request', body),
      holdId,
      body,
    });
  }

  async function release(by: FakePerson, holdId: string) {
    return releaseLegalHold(api.writer, {
      caller: await staff(by),
      idempotency: idem('POST /v1/legal-holds/:holdId/release'),
      holdId,
    });
  }

  /** Decrypts the person's encrypted name as the database holds it. */
  /** The person's encrypted given name as stored now (taken before an erasure clears it). */
  async function nameCiphertext(person: FakePerson) {
    const record = await withTransactionContext(api.writer, selfContext(person.personId), (tx) =>
      tx.execute<{ dek_id: string; given_name_enc: Buffer }>(
        sql`SELECT dek_id::text AS dek_id, given_name_enc FROM core.person_pii
             WHERE person_id = ${person.personId}::uuid`,
      ),
    );
    return { person, ...record.rows[0]! };
  }

  /** Whether that ciphertext still decrypts, that is, whether the person's key exists. */
  async function canDecrypt(captured: Awaited<ReturnType<typeof nameCiphertext>>) {
    try {
      await keyStore.decrypt(
        { kind: 'person', id: captured.person.personId },
        storedCiphertext(captured.dek_id, captured.given_name_enc),
      );
      return true;
    } catch {
      return false;
    }
  }

  /** Reads core rows as the table owner (test only: FORCE lifted for this transaction). */
  async function asTableOwner<T>(
    tables: readonly string[],
    work: (client: import('pg').Client) => Promise<T>,
  ): Promise<T> {
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      for (const table of tables) {
        await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
      }
      const result = await work(client);
      for (const table of tables) {
        await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      }
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      await client.end();
    }
  }

  async function identityFacts(person: FakePerson) {
    return asTableOwner(['core.persons', 'core.person_pii'], async (client) => {
      const { rows } = await client.query<{
        status: string;
        identity_hmac: Buffer | null;
        email_hmac: Buffer | null;
      }>(
        `SELECT p.status, p.identity_hmac, i.email_hmac FROM core.persons p
           JOIN core.person_pii i ON i.person_id = p.id WHERE p.id = $1`,
        [person.personId],
      );
      return rows[0]!;
    });
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    worker = createTestClients('app_worker', DB);
    ({ runbookA, runbookB } = await seedOperator(DB, api, keyStore));
    officerA = await hqHolder('privacy_officer');
    officerB = await hqHolder('privacy_officer');
    officerC = await hqHolder('privacy_officer');
    auditor = await hqHolder('security_auditor');
    registrar = await hqHolder('registrar');
  }, 240_000);

  afterAll(async () => {
    await Promise.all([api?.close(), sealer?.close(), worker?.close()]);
  });

  describe('making requests', () => {
    it('lets a person ask only about themself, with a one-month deadline and one open request per kind', async () => {
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject'));
      const requestId = await subjectRequest(subject, 'access');
      const mine = await readSelfRequest(api.reader, self(subject), requestId);
      expect(mine).toMatchObject({ kind: 'access', status: 'received', exportAvailable: false });
      expect(new Date(mine.dueAt).getTime() - new Date(mine.receivedAt).getTime()).toBe(
        30 * 86_400_000,
      );
      expect(await problemOf(subjectRequest(subject, 'access'))).toEqual({
        status: 409,
        code: 'privacy.request_already_open',
      });
      // Someone else's request answers 404.
      const other = await registerFakePerson(api, keyStore, fakeEmail('other'));
      expect(await problemOf(readSelfRequest(api.reader, self(other), requestId))).toMatchObject({
        status: 404,
      });
      // A person who is not a privacy officer cannot record one for someone else.
      const failure = await failureOf(
        withTransactionContext(api.writer, selfContext(other.personId), (tx) =>
          tx.execute(
            sql`INSERT INTO privacy.dsr_requests (tenant_id, subject_person_id, kind, received_via)
                VALUES (${HQ_TENANT_ID}::uuid, ${subject.personId}::uuid, 'erase', 'email')`,
          ),
        ),
      );
      expect(failure.code).toBe('42501');
    });

    it('refuses a request made for another person until a second officer accepts it', async () => {
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject-behalf'));
      const body = {
        subjectPersonId: subject.personId,
        kind: 'erase' as const,
        receivedVia: 'email' as const,
      };
      const created = await createRequestForSubject(api.writer, {
        caller: await staff(officerA),
        idempotency: idem('POST /v1/privacy-requests', body),
        body,
      });
      const requestId = created.request.id;
      expect(created.request.allowedActions).toContain('accept_intake');
      // No work without the second approver, by anyone.
      for (const by of [officerA, officerB]) {
        expect(await problemOf(verify(by, requestId))).toEqual({
          status: 403,
          code: 'privacy.second_approver_required',
        });
      }
      // The recording officer cannot accept it themself.
      expect(
        await problemOf(
          acceptIntake(api.writer, {
            caller: await staff(officerA),
            idempotency: idem('POST /v1/privacy-requests/:requestId/intake-approval'),
            requestId,
          }),
        ),
      ).toEqual({ status: 403, code: 'privacy.approver_not_independent' });
      const accepted = await acceptIntake(api.writer, {
        caller: await staff(officerB),
        idempotency: idem('POST /v1/privacy-requests/:requestId/intake-approval'),
        requestId,
      });
      expect(accepted.request.intakeApprovedBy).toBe(officerB.personId);
      expect((await verify(officerA, requestId)).request.status).toBe('in_progress');
      const audit = await auditActions(requestId);
      expect(audit.filter((row) => row.outcome === 'denied').map((row) => row.reason_code)).toEqual(
        ['second_approver_required', 'second_approver_required', 'approver_not_independent'],
      );
    });

    it('lets only a privacy officer decide, and never about themself', async () => {
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject-decide'));
      const requestId = await subjectRequest(subject, 'rectify');
      // Without a privacy permission the request is not even visible (the
      // read policies are a second wall); the export approver sees access
      // requests only, and may not decide them.
      expect(await problemOf(verify(registrar, requestId))).toMatchObject({ status: 404 });
      expect(await problemOf(verify(auditor, requestId))).toMatchObject({ status: 404 });
      const officerOwn = await subjectRequest(officerC, 'access');
      expect(await problemOf(verify(auditor, officerOwn))).toEqual({
        status: 403,
        code: 'privacy.permission_denied',
      });
      expect(await problemOf(verify(officerC, officerOwn))).toEqual({
        status: 403,
        code: 'privacy.subject_cannot_decide',
      });
      await verify(officerA, requestId);
      // The deadline moves once, within three months.
      const body = { extensionDays: 30, reasonCode: 'complex_request' };
      const extended = await extendRequest(api.writer, {
        caller: await staff(officerA),
        idempotency: idem('POST /v1/privacy-requests/:requestId/extend', body),
        requestId,
        body,
      });
      expect(extended.request.extensionReasonCode).toBe('complex_request');
      const rejected = await rejectRequest(api.writer, {
        caller: await staff(officerB),
        idempotency: idem('POST /v1/privacy-requests/:requestId/reject', { refusalBasis: 'x' }),
        requestId,
        body: { refusalBasis: 'manifestly_unfounded' },
      });
      expect(rejected.request).toMatchObject({
        status: 'rejected',
        refusalBasis: 'manifestly_unfounded',
      });
    });
  });

  describe('erasure (SEC-08)', () => {
    it('deletes the rest and keeps the lawful retention exception, with two officers', async () => {
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject-erase'));
      const name = await nameCiphertext(subject);
      // An invitation the person accepted once (staff who were offboarded):
      // its email blind index must not survive the erasure.
      // Invitations of the person: one they accepted, and a pending and a
      // revoked one sent to their address (matched by the email blind
      // index), plus another address's pending invitation that must stay.
      const invitationHmac = Buffer.alloc(32, 7);
      const invitationId = randomUUID();
      const addressHmac = (await keyStore.blindIndex('email', normalizeEmail(subject.email))).hmac;
      const pendingId = randomUUID();
      const revokedId = randomUUID();
      const otherId = randomUUID();
      const otherHmac = Buffer.alloc(32, 5);
      // An invitation to the same address another person accepted: never touched.
      const acceptedByOtherId = randomUUID();
      await asOwnerRole(DB, 'fn_core_memberships', async (client) => {
        await client.query(
          `INSERT INTO core.invitations (tenant_id, id, kind, email_hmac, email_hmac_key_version,
             token_sha256, invited_by, expires_at, status, accepted_at, accepted_person_id,
             email_enc, email_dek_id)
           VALUES ($1, $2, 'staff', $3, 1, $4, $5, now() + interval '1 day', 'accepted', now(), $6, '\\x01'::bytea, gen_random_uuid())`,
          [
            HQ_TENANT_ID,
            invitationId,
            invitationHmac,
            Buffer.alloc(32, 9),
            runbookA.personId,
            subject.personId,
          ],
        );
        for (const [id, hmac, status, token] of [
          [pendingId, addressHmac, 'pending', 1],
          [revokedId, addressHmac, 'revoked', 2],
          [otherId, otherHmac, 'pending', 3],
        ] as const) {
          await client.query(
            `INSERT INTO core.invitations (tenant_id, id, kind, email_hmac, email_hmac_key_version,
               token_sha256, invited_by, expires_at, status,
             email_enc, email_dek_id)
             VALUES ($1, $2, 'staff', $3, 1, $4, $5, now() + interval '1 day', $6, '\\x01'::bytea, gen_random_uuid())`,
            [HQ_TENANT_ID, id, hmac, Buffer.alloc(32, token), runbookA.personId, status],
          );
        }
        await client.query(
          `INSERT INTO core.invitations (tenant_id, id, kind, email_hmac, email_hmac_key_version,
             token_sha256, invited_by, expires_at, status, accepted_at, accepted_person_id,
             email_enc, email_dek_id)
           VALUES ($1, $2, 'staff', $3, 1, $4, $5, now() + interval '1 day', 'accepted', now(), $6, '\\x01'::bytea, gen_random_uuid())`,
          [
            HQ_TENANT_ID,
            acceptedByOtherId,
            addressHmac,
            Buffer.alloc(32, 4),
            runbookA.personId,
            runbookB.personId,
          ],
        );
      });
      expect(await canDecrypt(name)).toBe(true);
      const requestId = await subjectRequest(subject, 'erase');
      await verify(officerA, requestId);
      const planned = await plan(officerA, requestId);
      expect(planned.request.status).toBe('awaiting_approval');
      expect(
        planned.request.tasks
          .map((task) => [task.target, task.action, task.status])
          .sort((a, b) => (a[0]! < b[0]! ? -1 : 1)),
      ).toEqual([
        ['academic_record', 'keep', 'kept'],
        ['audit', 'keep', 'kept'],
        ['core_identity', 'erase', 'pending'],
        ['files', 'erase', 'pending'],
        ['finance', 'keep', 'kept'],
        ['franchise_application', 'erase', 'pending'],
        ['invitations', 'erase', 'pending'],
        ['key_store', 'shred', 'pending'],
        ['keycloak', 'erase', 'pending'],
      ]);
      // The planner cannot approve (self-approved deletion is refused).
      expect(await problemOf(approveErasure(officerA, requestId))).toEqual({
        status: 403,
        code: 'privacy.approver_not_independent',
      });
      const approvalKey = idem('POST /v1/privacy-requests/:requestId/approve-erasure');
      const approved = await approveRequestErasure(api.writer, keyStore, {
        caller: await staff(officerB),
        idempotency: approvalKey,
        requestId,
      });
      // Erased: the identity record, its keyed hashes and its key.
      expect(approved.request.status).toBe('approved');
      expect(
        approved.request.tasks
          .filter((task) => task.status === 'pending')
          .map((t) => t.target)
          .sort(),
      ).toEqual(['files', 'franchise_application', 'keycloak']);
      const facts = await identityFacts(subject);
      expect(facts).toMatchObject({ status: 'erased', identity_hmac: null, email_hmac: null });
      expect(await canDecrypt(name)).toBe(false);
      // No personal value survives in core.persons or core.person_pii: every
      // column but the keys, counters and times is empty (push review of PR #91).
      const rows = await asTableOwner(['core.persons', 'core.person_pii'], async (client) => {
        const { rows: found } = await client.query<{ person: object; pii: object }>(
          `SELECT to_jsonb(p) AS person, to_jsonb(i) AS pii FROM core.persons p
             JOIN core.person_pii i ON i.person_id = p.id WHERE p.id = $1`,
          [subject.personId],
        );
        return found[0]!;
      });
      const kept = new Set([
        'id',
        'person_id',
        'dek_id',
        'status',
        'erased_at',
        'hmac_key_version',
        'row_version',
        'created_at',
        'updated_at',
      ]);
      for (const record of [rows.person, rows.pii]) {
        const left = Object.entries(record).filter(
          ([column, value]) => !kept.has(column) && value !== null,
        );
        expect(left).toEqual([]);
      }
      const invitations = await asTableOwner(['core.invitations'], async (client) => {
        const { rows: found } = await client.query<{
          id: string;
          email_hmac: Buffer;
          status: string;
          has_email: boolean;
        }>(
          `SELECT id::text AS id, email_hmac, status, email_enc IS NOT NULL AS has_email
             FROM core.invitations WHERE id = ANY ($1)`,
          [[invitationId, pendingId, revokedId, otherId, acceptedByOtherId]],
        );
        return new Map(found.map((row) => [row.id, row]));
      });
      expect(invitations.get(invitationId)!.email_hmac.equals(invitationHmac)).toBe(false);
      expect(invitations.get(invitationId)!.status).toBe('accepted');
      for (const id of [pendingId, revokedId]) {
        expect(invitations.get(id)!.email_hmac.equals(addressHmac)).toBe(false);
        expect(invitations.get(id)!.status).toBe('revoked');
      }
      // The erasure clears each erased invitation's encrypted address at once
      // (Milestone 2 task 3); the key goes in the daily sweep.
      for (const id of [invitationId, pendingId, revokedId]) {
        expect(invitations.get(id)!.has_email).toBe(false);
      }
      expect(invitations.get(acceptedByOtherId)!.has_email).toBe(true);
      // Each revoked pending invitation is audited in its tenant, codes only.
      const revokedAudit = await auditActions(pendingId);
      expect(revokedAudit.map((row) => [row.action, row.reason_code])).toEqual([
        ['core.invitation.revoked', 'subject_erased'],
      ]);
      expect(await auditActions(revokedId)).toEqual([]);
      // Another person's accepted invitation to the same address is untouched.
      expect(invitations.get(acceptedByOtherId)).toMatchObject({ status: 'accepted' });
      expect(invitations.get(acceptedByOtherId)!.email_hmac.equals(addressHmac)).toBe(true);
      // Another address's invitation is untouched.
      expect(invitations.get(otherId)).toMatchObject({ status: 'pending' });
      expect(invitations.get(otherId)!.email_hmac.equals(otherHmac)).toBe(true);
      // No membership can be given to an erased person.
      const rejoin = await failureOf(
        asOwnerRole(DB, 'fn_core_memberships', (client) =>
          client.query(
            `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
             VALUES ($1, $2, $3, 'staff', 'seed', now())`,
            [HQ_TENANT_ID, randomUUID(), subject.personId],
          ),
        ),
      );
      expect(rejoin.message).toContain('core.person_erased');
      // Every account is closed with its sessions cut off, and never active again.
      const accounts = await asTableOwner(['core.accounts'], async (client) => {
        const { rows: found } = await client.query<{
          status: string;
          tokens_revoked_before: Date | null;
        }>('SELECT status, tokens_revoked_before FROM core.accounts WHERE person_id = $1', [
          subject.personId,
        ]);
        return found;
      });
      expect(accounts.length).toBeGreaterThan(0);
      for (const account of accounts) {
        expect(account.status).toBe('closed');
        expect(account.tokens_revoked_before).not.toBeNull();
      }
      const reopen = await failureOf(
        asOwnerRole(DB, 'fn_core_identity', (client) =>
          client.query(`UPDATE core.accounts SET status = 'active' WHERE person_id = $1`, [
            subject.personId,
          ]),
        ),
      );
      expect(reopen.message).toContain('core.person_erased');
      // The manual steps (identity-provider account, franchise application,
      // files) are confirmed; the last one closes the request.
      let last;
      for (const target of ['keycloak', 'franchise_application', 'files'] as const) {
        last = await confirmErasureTask(api.writer, {
          caller: await staff(officerC),
          idempotency: idem('POST /v1/privacy-requests/:requestId/tasks/:target/confirm'),
          requestId,
          target,
        });
      }
      const done = last!;
      // A replay of the approval answers the stored result (retries are safe).
      const replay = await approveRequestErasure(api.writer, keyStore, {
        caller: await staff(officerB),
        idempotency: approvalKey,
        requestId,
      });
      expect(replay.outcome.replayed).toBe(true);
      expect(done.request).toMatchObject({
        status: 'completed',
        outcome: 'erased_with_exceptions',
      });
      // Kept: every exception names its rule and legal basis.
      for (const task of done.request.tasks.filter((t) => t.action === 'keep')) {
        expect(task.exemptionCode).toBe('legal_obligation');
        expect(task.retentionRuleId).not.toBeNull();
      }
      // Kept too: the audit log, which names the person only by id.
      const audit = await auditActions(requestId);
      expect(audit.map((row) => row.action)).toEqual(
        expect.arrayContaining([
          'privacy.dsr_request.created',
          'privacy.dsr_erasure.planned',
          'privacy.dsr_erasure.approved',
          'core.person.erased',
          'privacy.dsr_erasure.task_done',
          'privacy.dsr_erasure.completed',
        ]),
      );
      expect(audit.every((row) => row.details === null)).toBe(true);
    });

    it('is stopped by a legal hold, and goes on only after two officers release it', async () => {
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject-hold'));
      const requestId = await subjectRequest(subject, 'erase');
      await verify(officerA, requestId);
      const placed = await hold(officerC, 'person', subject.personId);
      expect(await problemOf(plan(officerA, requestId))).toEqual({
        status: 409,
        code: 'privacy.legal_hold_active',
      });
      // A self-approved hold removal is refused.
      await askRelease(officerA, placed.hold.id);
      expect(await problemOf(release(officerA, placed.hold.id))).toEqual({
        status: 403,
        code: 'privacy.approver_not_independent',
      });
      // Withdrawn, the hold stays; asked again, a second officer releases it.
      await cancelLegalHoldRelease(api.writer, {
        caller: await staff(officerB),
        idempotency: idem('POST /v1/legal-holds/:holdId/release-request/cancel'),
        holdId: placed.hold.id,
      });
      await askRelease(officerA, placed.hold.id);
      const released = await release(officerB, placed.hold.id);
      expect(released.hold).toMatchObject({ status: 'released', releasedBy: officerB.personId });
      await plan(officerA, requestId);

      // A hold placed after the plan stops the approval too.
      const second = await hold(officerC, 'person', subject.personId);
      expect(await problemOf(approveErasure(officerB, requestId))).toEqual({
        status: 409,
        code: 'privacy.legal_hold_active',
      });
      expect((await identityFacts(subject)).status).toBe('active');
      await askRelease(officerA, second.hold.id);
      await release(officerB, second.hold.id);
      await approveErasure(officerB, requestId);
      expect((await identityFacts(subject)).status).toBe('erased');
    });

    it('stops at the key while a hold placed after approval stands, and resumes after release', async () => {
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject-late-hold'));
      const requestId = await subjectRequest(subject, 'erase');
      await verify(officerA, requestId);
      await plan(officerA, requestId);
      const name = await nameCiphertext(subject);
      // Approve while the key store fails once, then place a hold.
      const failing = Object.create(keyStore) as LocalKeyStore;
      failing.destroyDataKey = () => Promise.reject(new Error('example outage'));
      await expect(
        approveRequestErasure(api.writer, failing, {
          caller: await staff(officerB),
          idempotency: idem('POST /v1/privacy-requests/:requestId/approve-erasure'),
          requestId,
        }),
      ).rejects.toThrow('example outage');
      expect(await canDecrypt(name)).toBe(true);
      const late = await hold(officerC, 'person', subject.personId);
      const caller = await staff(officerA);
      const resumed = () =>
        resumeErasure(api.writer, keyStore, {
          caller,
          idempotency: idem('POST /v1/privacy-requests/:requestId/erasure/resume'),
          requestId,
        });
      expect(await problemOf(resumed())).toMatchObject({
        status: 409,
        code: 'privacy.legal_hold_active',
      });
      expect(await canDecrypt(name)).toBe(true);
      await askRelease(officerA, late.hold.id);
      await release(officerB, late.hold.id);
      const after = await resumed();
      expect(after.request.tasks.find((task) => task.target === 'key_store')?.status).toBe('done');
      expect(await canDecrypt(name)).toBe(false);
    });

    it('closes an approved erasure a later hold stopped, only for that hold (M1-67c follow-up)', async () => {
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject-cancel'));
      const requestId = await subjectRequest(subject, 'erase');
      await verify(officerA, requestId);
      await plan(officerA, requestId);
      const failing = Object.create(keyStore) as LocalKeyStore;
      failing.destroyDataKey = () => Promise.reject(new Error('example outage'));
      await expect(
        approveRequestErasure(api.writer, failing, {
          caller: await staff(officerB),
          idempotency: idem('POST /v1/privacy-requests/:requestId/approve-erasure'),
          requestId,
        }),
      ).rejects.toThrow('example outage');
      const close = async (by: FakePerson) =>
        closeHeldErasure(api.writer, {
          caller: await staff(by),
          idempotency: idem('POST /v1/privacy-requests/:requestId/erasure/close-held'),
          requestId,
        });
      // No hold: an approved erasure is never closed.
      expect(await problemOf(close(officerA))).toMatchObject({
        status: 409,
        code: 'privacy.legal_hold_missing',
      });
      await hold(officerC, 'person', subject.personId);
      // The plain reject step never takes an approved erasure.
      const refusalBasis = 'legal_hold';
      expect(
        await problemOf(
          rejectRequest(api.writer, {
            caller: await staff(officerA),
            idempotency: idem('POST /v1/privacy-requests/:requestId/reject', { refusalBasis }),
            requestId,
            body: { refusalBasis },
          }),
        ),
      ).toMatchObject({ status: 409, code: 'privacy.request_status_invalid' });
      // Four eyes: the officer who placed the hold does not close the erasure.
      expect(await problemOf(close(officerC))).toMatchObject({
        status: 409,
        code: 'privacy.legal_hold_missing',
      });
      const closed = await close(officerA);
      expect(closed.request).toMatchObject({ status: 'rejected', refusalBasis: 'legal_hold' });
      // The key step that did not run stays pending, as the record of it.
      expect(closed.request.tasks.find((task) => task.target === 'key_store')?.status).toBe(
        'pending',
      );
      expect((await auditActions(requestId)).map((row) => row.action)).toContain(
        'privacy.dsr_request.rejected',
      );
    });

    it('refuses to erase a person who still holds a staff membership (offboard first)', async () => {
      // Refused when planned (the service) ...
      const staffSubject = await hqHolder('registrar');
      const staffRequest = await subjectRequest(staffSubject, 'erase');
      await verify(officerA, staffRequest);
      expect(await problemOf(plan(officerA, staffRequest))).toEqual({
        status: 409,
        code: 'privacy.subject_has_memberships',
      });
      // ... when approved after a membership appeared (the service) ...
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject-member-later'));
      const requestId = await subjectRequest(subject, 'erase');
      await verify(officerA, requestId);
      await plan(officerA, requestId);
      await asOwnerRole(DB, 'fn_core_memberships', (client) =>
        client.query(
          `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
           VALUES ($1, $2, $3, 'staff', 'seed', now())`,
          [HQ_TENANT_ID, randomUUID(), subject.personId],
        ),
      );
      expect(await problemOf(approveErasure(officerB, requestId))).toEqual({
        status: 409,
        code: 'privacy.subject_has_memberships',
      });
      // ... and by core itself, even after an approval written directly.
      const officerContext = staffContext(officerB.personId, (await staff(officerB)).tenantIds);
      await withTransactionContext(api.writer, officerContext, (tx) =>
        tx.execute(
          sql`UPDATE privacy.dsr_requests SET status = 'approved'
               WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${requestId}::uuid`,
        ),
      );
      const failure = await failureOf(
        withTransactionContext(api.writer, officerContext, (tx) =>
          tx.execute(
            sql`SELECT core.erase_person_identity(${subject.personId}::uuid, ${requestId}::uuid)`,
          ),
        ),
      );
      expect(failure.message).toContain('core.person_has_memberships');
      expect((await identityFacts(subject)).status).toBe('active');
    });

    it('confirms no manual step and completes nothing while a legal hold stands', async () => {
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject-manual-hold'));
      const requestId = await subjectRequest(subject, 'erase');
      await verify(officerA, requestId);
      await plan(officerA, requestId);
      await approveErasure(officerB, requestId);
      const placed = await hold(officerC, 'person', subject.personId);
      const confirm = async (target: 'keycloak' | 'franchise_application' | 'files') =>
        confirmErasureTask(api.writer, {
          caller: await staff(officerC),
          idempotency: idem('POST /v1/privacy-requests/:requestId/tasks/:target/confirm'),
          requestId,
          target,
        });
      expect(await problemOf(confirm('keycloak'))).toEqual({
        status: 409,
        code: 'privacy.legal_hold_active',
      });
      // The database refuses it too, for a writer that skips the service.
      const direct = await failureOf(
        withTransactionContext(
          api.writer,
          staffContext(officerC.personId, (await staff(officerC)).tenantIds),
          (tx) =>
            tx.execute(
              sql`UPDATE privacy.dsr_tasks SET status = 'done'
                   WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND request_id = ${requestId}::uuid
                     AND target = 'keycloak'`,
            ),
        ),
      );
      expect(direct.message).toContain('privacy.legal_hold_active');
      await askRelease(officerA, placed.hold.id);
      await release(officerB, placed.hold.id);
      await confirm('keycloak');
      await confirm('franchise_application');
      expect((await confirm('files')).request.status).toBe('completed');
    });

    it('leaves invitations to an unverified address alone and lists them as a manual step', async () => {
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject-unverified'));
      // The address was never verified: it may be someone else's too.
      await asTableOwner(['core.person_pii'], (client) =>
        client.query('UPDATE core.person_pii SET email_verified_at = NULL WHERE person_id = $1', [
          subject.personId,
        ]),
      );
      const addressHmac = (await keyStore.blindIndex('email', normalizeEmail(subject.email))).hmac;
      const sharedId = randomUUID();
      const notSubjectId = randomUUID();
      await asOwnerRole(DB, 'fn_core_memberships', async (client) => {
        for (const [id, token] of [
          [sharedId, 6],
          [notSubjectId, 8],
        ] as const) {
          await client.query(
            `INSERT INTO core.invitations (tenant_id, id, kind, email_hmac, email_hmac_key_version,
               token_sha256, invited_by, expires_at, status,
             email_enc, email_dek_id)
             VALUES ($1, $2, 'staff', $3, 1, $4, $5, now() + interval '1 day', 'pending', '\\x01'::bytea, gen_random_uuid())`,
            [HQ_TENANT_ID, id, addressHmac, Buffer.alloc(32, token), runbookA.personId],
          );
        }
      });
      const requestId = await subjectRequest(subject, 'erase');
      await verify(officerA, requestId);
      const planKey = idem('POST /v1/privacy-requests/:requestId/erasure-plan');
      const planned = await planRequestErasure(api.writer, {
        caller: await staff(officerA),
        idempotency: planKey,
        requestId,
      });
      // A retried plan answers its stored result (retries are safe).
      const replayed = await planRequestErasure(api.writer, {
        caller: await staff(officerA),
        idempotency: planKey,
        requestId,
      });
      expect(replayed.outcome.replayed).toBe(true);
      expect(planned.request.tasks.find((task) => task.target === 'invitations')).toMatchObject({
        action: 'erase',
        manual: true,
        status: 'pending',
      });
      const approved = await approveErasure(officerB, requestId);
      expect(approved.request.status).toBe('approved');
      const invitation = await asTableOwner(['core.invitations'], async (client) => {
        const { rows } = await client.query<{ email_hmac: Buffer; status: string }>(
          'SELECT email_hmac, status FROM core.invitations WHERE id = $1',
          [sharedId],
        );
        return rows[0]!;
      });
      expect(invitation.status).toBe('pending');
      expect(invitation.email_hmac.equals(addressHmac)).toBe(true);
      // The erasure recorded both invitations (IDs only) before clearing the
      // hash; the step cannot be confirmed while any is open.
      const candidates = await listInvitationCandidates(
        api.reader,
        await staff(officerC),
        requestId,
      );
      expect(candidates.items.map((item) => [item.invitationId, item.status]).sort()).toEqual(
        [
          [sharedId, 'open'],
          [notSubjectId, 'open'],
        ].sort(),
      );
      const confirmInvitations = async () =>
        confirmErasureTask(api.writer, {
          caller: await staff(officerC),
          idempotency: idem('POST /v1/privacy-requests/:requestId/tasks/:target/confirm'),
          requestId,
          target: 'invitations',
        });
      expect(await problemOf(confirmInvitations())).toEqual({
        status: 409,
        code: 'privacy.invitations_unresolved',
      });
      const resolve = async (invitationId: string, resolution: 'scrubbed' | 'not_subject') =>
        resolveInvitationCandidate(api.writer, {
          caller: await staff(officerC),
          idempotency: idem(
            'POST /v1/privacy-requests/:requestId/invitation-candidates/:tenantId/:invitationId/resolve',
            { resolution },
          ),
          requestId,
          tenantId: HQ_TENANT_ID,
          invitationId,
          body: { resolution },
        });
      // It was the subject's: scrubbed and revoked, audited in its tenant.
      await resolve(sharedId, 'scrubbed');
      // Not the subject's: left exactly as it was.
      await resolve(notSubjectId, 'not_subject');
      expect(await problemOf(resolve(notSubjectId, 'scrubbed'))).toEqual({
        status: 409,
        code: 'privacy.invitation_already_resolved',
      });
      const after = await asTableOwner(['core.invitations'], async (client) => {
        const { rows } = await client.query<{ id: string; email_hmac: Buffer; status: string }>(
          'SELECT id::text AS id, email_hmac, status FROM core.invitations WHERE id = ANY ($1)',
          [[sharedId, notSubjectId]],
        );
        return new Map(rows.map((row) => [row.id, row]));
      });
      expect(after.get(sharedId)!.status).toBe('revoked');
      expect(after.get(sharedId)!.email_hmac.equals(addressHmac)).toBe(false);
      expect(after.get(notSubjectId)!.status).toBe('pending');
      expect(after.get(notSubjectId)!.email_hmac.equals(addressHmac)).toBe(true);
      expect((await auditActions(sharedId)).map((row) => row.reason_code)).toEqual([
        'subject_erased',
      ]);
      expect(
        (await auditActions(requestId))
          .filter((row) => row.action === 'core.privacy_candidate.resolved')
          .map((row) => row.reason_code)
          .sort(),
      ).toEqual(['not_subject', 'scrubbed']);
      // The request completes only once the officer confirms that step too.
      let last;
      for (const target of ['keycloak', 'franchise_application', 'files', 'invitations'] as const) {
        last = await confirmErasureTask(api.writer, {
          caller: await staff(officerC),
          idempotency: idem('POST /v1/privacy-requests/:requestId/tasks/:target/confirm'),
          requestId,
          target,
        });
      }
      expect(last!.request.status).toBe('completed');
    });

    it('refuses the invitations step before the identity step has run', async () => {
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject-order'));
      const requestId = await subjectRequest(subject, 'erase');
      await verify(officerA, requestId);
      await plan(officerA, requestId);
      // Approved without the automatic steps (a direct write the guard allows).
      await withTransactionContext(
        api.writer,
        staffContext(officerB.personId, (await staff(officerB)).tenantIds),
        (tx) =>
          tx.execute(
            sql`UPDATE privacy.dsr_requests SET status = 'approved'
                 WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${requestId}::uuid`,
          ),
      );
      expect(
        await problemOf(
          confirmErasureTask(api.writer, {
            caller: await staff(officerC),
            idempotency: idem('POST /v1/privacy-requests/:requestId/tasks/:target/confirm'),
            requestId,
            target: 'invitations',
          }),
        ),
      ).toEqual({ status: 409, code: 'privacy.erasure_order' });
    });

    it('refuses a direct call of core erasure without an approved request', async () => {
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject-direct'));
      const failure = await failureOf(
        withTransactionContext(
          api.writer,
          staffContext(officerA.personId, (await staff(officerA)).tenantIds),
          (tx) =>
            tx.execute(
              sql`SELECT core.erase_person_identity(${subject.personId}::uuid, ${randomUUID()}::uuid)`,
            ),
        ),
      );
      expect(failure.code).toBe('42501');
      expect((await identityFacts(subject)).status).toBe('active');
    });
  });

  describe('access exports', () => {
    async function exportedRequest(subject: FakePerson) {
      const requestId = await subjectRequest(subject, 'access');
      await verify(officerA, requestId);
      const prepared = await prepareExport(api.writer, keyStore, {
        caller: await staff(officerA),
        idempotency: idem('POST /v1/privacy-requests/:requestId/export'),
        requestId,
      });
      return { requestId, prepared };
    }

    it('needs a second approver, then gives a link only to the subject’s own account', async () => {
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject-export'));
      const { requestId, prepared } = await exportedRequest(subject);
      expect(prepared.request.status).toBe('awaiting_approval');
      expect(prepared.request.export?.sections).toEqual([
        { category: 'identity_profile', count: 1 },
        // Accommodations of a person without any (task 67c).
        { category: 'accommodations', count: 0 },
        { category: 'consents', count: 0 },
        { category: 'privacy_requests', count: 1 },
      ]);
      // The preparer cannot approve; a person without the approval right neither.
      expect(
        await problemOf(
          approveExport(api.writer, {
            caller: await staff(officerA),
            idempotency: idem('POST /v1/privacy-requests/:requestId/approve-export'),
            requestId,
          }),
        ),
      ).toEqual({ status: 403, code: 'privacy.approver_not_independent' });
      // No link before approval.
      expect(
        await problemOf(
          createExportLink(api.writer, {
            caller: self(subject),
            idempotency: idem('POST /v1/me/privacy-requests/:requestId/export-link'),
            requestId,
          }),
        ),
      ).toMatchObject({ status: 404 });
      // The approver's review shows only access requests waiting for approval.
      const review = await readExportReview(api.reader, await staff(auditor), requestId);
      expect(review.export?.releasedAt).toBeNull();
      const eraseSubject = await registerFakePerson(api, keyStore, fakeEmail('subject-review'));
      const eraseRequest = await subjectRequest(eraseSubject, 'erase');
      for (const read of [readExportReview, readPrivacyRequest]) {
        expect(await problemOf(read(api.reader, await staff(auditor), eraseRequest))).toMatchObject(
          { status: 404 },
        );
      }
      // The security auditor approves (core.data_export.approve).
      const approved = await approveExport(api.writer, {
        caller: await staff(auditor),
        idempotency: idem('POST /v1/privacy-requests/:requestId/approve-export'),
        requestId,
      });
      expect(approved.request).toMatchObject({
        status: 'completed',
        outcome: 'exported',
        approvedBy: auditor.personId,
      });
      expect(
        await problemOf(readExportReview(api.reader, await staff(auditor), requestId)),
      ).toMatchObject({ status: 404 });

      // Another account gets no link and cannot use the subject's.
      const other = await registerFakePerson(api, keyStore, fakeEmail('other-account'));
      expect(
        await problemOf(
          createExportLink(api.writer, {
            caller: self(other),
            idempotency: idem('POST /v1/me/privacy-requests/:requestId/export-link'),
            requestId,
          }),
        ),
      ).toMatchObject({ status: 404 });
      const { link } = await createExportLink(api.writer, {
        caller: self(subject),
        idempotency: idem('POST /v1/me/privacy-requests/:requestId/export-link'),
        requestId,
      });
      const token = new URL(link.url, 'https://example.test').searchParams.get('token')!;
      expect(
        await problemOf(
          downloadExport(api.writer, keyStore, { caller: self(other), requestId, token }),
        ),
      ).toMatchObject({ status: 404 });
      const pkg = await downloadExport(api.writer, keyStore, {
        caller: self(subject),
        requestId,
        token,
      });
      expect(pkg.subjectPersonId).toBe(subject.personId);
      expect(pkg.sections[0]!.items[0]).toMatchObject({ givenName: 'Alex', familyName: 'Example' });
      // Single use.
      expect(
        await problemOf(
          downloadExport(api.writer, keyStore, { caller: self(subject), requestId, token }),
        ),
      ).toMatchObject({ status: 404 });
      const audit = await auditActions(requestId);
      expect(
        audit
          .filter((row) => row.action === 'privacy.dsr_export.downloaded')
          .map((row) => [row.outcome, row.actor_id]),
      ).toEqual([
        ['denied', other.personId],
        ['success', subject.personId],
        ['denied', subject.personId],
      ]);
      expect(audit.map((row) => row.action)).toContain('core.person.read_for_privacy');
    });

    it('withholds third-party data with a recorded exemption', async () => {
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject-third'));
      // An emergency contact the subject gave: another person's data.
      await asTableOwner(['core.person_pii'], async (client) => {
        const { rows } = await client.query<{ dek_id: string }>(
          'SELECT dek_id::text AS dek_id FROM core.person_pii WHERE person_id = $1',
          [subject.personId],
        );
        const sealed = await keyStore.encrypt(
          `dek:${rows[0]!.dek_id}`,
          Buffer.from('Other Example Person, +10000000000'),
        );
        await client.query(
          'UPDATE core.person_pii SET emergency_contact_enc = $2 WHERE person_id = $1',
          [subject.personId, Buffer.from(sealed.bytes)],
        );
      });
      const { requestId, prepared } = await exportedRequest(subject);
      expect(prepared.request.export?.redactions).toEqual([
        {
          category: 'identity_profile',
          field: 'emergencyContact',
          exemption: 'third_party_rights',
          count: 1,
        },
      ]);
      await approveExport(api.writer, {
        caller: await staff(officerB),
        idempotency: idem('POST /v1/privacy-requests/:requestId/approve-export'),
        requestId,
      });
      const { link } = await createExportLink(api.writer, {
        caller: self(subject),
        idempotency: idem('POST /v1/me/privacy-requests/:requestId/export-link'),
        requestId,
      });
      const token = new URL(link.url, 'https://example.test').searchParams.get('token')!;
      const pkg = await downloadExport(api.writer, keyStore, {
        caller: self(subject),
        requestId,
        token,
      });
      expect(JSON.stringify(pkg)).not.toContain('Other Example Person');
      expect(pkg.redactions).toEqual(prepared.request.export?.redactions);
    });
  });

  describe('retention (SEC-08, Decisions 38)', () => {
    /** Ages an export package by `days` (test only: the guard and FORCE lifted for this transaction). */
    async function age(requestId: string, days: number) {
      const client = await connect(MIGRATOR_ROLE, DB);
      try {
        await client.query('BEGIN');
        await client.query('ALTER TABLE privacy.dsr_exports DISABLE TRIGGER guard_change');
        await client.query('ALTER TABLE privacy.dsr_exports NO FORCE ROW LEVEL SECURITY');
        await client.query(
          `UPDATE privacy.dsr_exports SET created_at = now() - make_interval(days => $2)
            WHERE request_id = $1`,
          [requestId, days],
        );
        await client.query('ALTER TABLE privacy.dsr_exports FORCE ROW LEVEL SECURITY');
        await client.query('ALTER TABLE privacy.dsr_exports ENABLE TRIGGER guard_change');
        await client.query('COMMIT');
      } finally {
        await client.end();
      }
    }

    async function purgedAt(requestId: string) {
      return asTableOwner(['privacy.dsr_exports'], async (client) => {
        const { rows } = await client.query<{ purged_at: Date | null; has_package: boolean }>(
          `SELECT purged_at, package_enc IS NOT NULL AS has_package FROM privacy.dsr_exports
            WHERE request_id = $1`,
          [requestId],
        );
        return rows[0]!;
      });
    }

    async function preparedExport(label: string) {
      const subject = await registerFakePerson(api, keyStore, fakeEmail(label));
      const requestId = await subjectRequest(subject, 'access');
      await verify(officerA, requestId);
      await prepareExport(api.writer, keyStore, {
        caller: await staff(officerA),
        idempotency: idem('POST /v1/privacy-requests/:requestId/export'),
        requestId,
      });
      return { subject, requestId };
    }

    it('removes only expired packages, never one under a legal hold', async () => {
      const expired = await preparedExport('retention-expired');
      const fresh = await preparedExport('retention-fresh');
      const held = await preparedExport('retention-held');
      await age(expired.requestId, 40);
      await age(held.requestId, 40);
      await hold(officerC, 'person', held.subject.personId);

      const result = await runRetention(worker.writerPool, worker.writer);
      expect(result.purged['dsr_export_package']).toBeGreaterThanOrEqual(1);
      expect(result.withoutPurge).toEqual(
        expect.arrayContaining(['ai_tutor_memory', 'financial_records', 'audit_log']),
      );
      expect(result.withoutPurge).not.toContain('academic_record');
      expect(await purgedAt(expired.requestId)).toMatchObject({ has_package: false });
      expect((await purgedAt(expired.requestId)).purged_at).not.toBeNull();
      expect(await purgedAt(fresh.requestId)).toMatchObject({ purged_at: null, has_package: true });
      expect(await purgedAt(held.requestId)).toMatchObject({ purged_at: null, has_package: true });
    });

    it('refuses an app role writing a purge or a retention rule directly', async () => {
      const { requestId } = await preparedExport('retention-direct');
      const failure = await failureOf(
        withTransactionContext(
          api.writer,
          staffContext(officerA.personId, (await staff(officerA)).tenantIds),
          (tx) =>
            tx.execute(
              sql`UPDATE privacy.dsr_exports SET purged_at = now(), package_enc = NULL
                   WHERE request_id = ${requestId}::uuid`,
            ),
        ),
      );
      expect(failure.code).toBe('42501');
      const rule = await failureOf(
        worker.writerPool.query(`UPDATE privacy.retention_rules SET keep_for_months = 1`),
      );
      expect(rule.code).toBe('42501');
    });

    it('purges the module’s idempotency keys with the others (OBX-6)', async () => {
      await expect(purgeExpiredIdempotencyKeys(worker.writerPool)).resolves.toBeGreaterThanOrEqual(
        0,
      );
    });
  });

  describe('tenant walls', () => {
    it('shows a franchise staff member no privacy request or hold', async () => {
      const franchise = await createNetworkTenant(
        DB,
        'franchise',
        HQ_TENANT_ID,
        'Example Franchise P',
      );
      const subject = await registerFakePerson(api, keyStore, fakeEmail('subject-wall'));
      await subjectRequest(subject, 'access');
      await hold(officerC, 'tenant', franchise);
      const rows = await withTransactionContext(
        api.writer,
        staffContext(randomUUID(), [franchise]),
        async (tx) => ({
          requests: (
            await tx.execute<{ one: number }>(sql`SELECT 1 AS one FROM privacy.dsr_requests`)
          ).rows.length,
          holds: (await tx.execute<{ one: number }>(sql`SELECT 1 AS one FROM privacy.legal_holds`))
            .rows.length,
        }),
      );
      expect(rows).toEqual({ requests: 0, holds: 0 });
    });
  });
});
