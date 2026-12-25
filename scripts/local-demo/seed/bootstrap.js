// Phase 1 of the demo seed: the people who register themselves, and the
// first holders of HQ privileged roles. No role can grant those roles in the
// application, so their grants follow docs/runbooks/hq-bootstrap-grants.md:
// a seed membership on HQ and a grant requested by operator A and approved
// by operator B, each with its audit event, as the owner roles, in one READ
// COMMITTED transaction. The database guards still check every grant.
import { randomUUID } from 'node:crypto';
import { adminCall } from '../keycloak-admin.js';
import { readyToSignIn } from './context.js';
import { actAs, inTransaction } from './db.js';
import { ensureOwnUser } from './keycloak-users.js';
import { APPLICANTS, HQ_BOOTSTRAP, OPERATORS } from './people.js';

/** The HQ tenant id of the local cell (app.hq_tenant_id()). */
export const HQ_TENANT_ID = '019b2a00-0000-7000-8000-000000000001';

/**
 * Creates each self-registering person's Keycloak user and registers them
 * through POST /v1/registrations (idempotent: it returns the same person).
 * @param {import('./context.js').SeedContext} ctx The seed context.
 * @returns {Promise<void>}
 */
export async function registerPeople(ctx) {
  for (const person of [...OPERATORS, ...HQ_BOOTSTRAP, ...APPLICANTS]) {
    const user = await ensureOwnUser(ctx.admin, person);
    ctx.ids[person.key] = await personIdOf(ctx, person, user);
  }
  ctx.log(`registered ${OPERATORS.length + HQ_BOOTSTRAP.length + APPLICANTS.length} people`);
}

/**
 * The person's IVU id. A holder whose grants already raised their sign-in
 * level (an earlier run) can no longer use the password-only applicant
 * client: they get their factor and read GET /v1/me on the staff client.
 * @param {import('./context.js').SeedContext} ctx The seed context.
 * @param {import('./people.js').DemoPerson} person The person.
 * @param {any} user Their Keycloak user.
 * @returns {Promise<string>} The person id.
 */
async function personIdOf(ctx, person, user) {
  const roles = await adminCall(ctx.admin, 'GET', `/users/${user.id}/role-mappings/realm`);
  if (roles.some((/** @type {any} */ role) => role.name.startsWith('ivu-mfa-'))) {
    await readyToSignIn(ctx, person);
    return (await ctx.api.get(person, '/v1/me', 'staff')).personId;
  }
  const { body } = await ctx.api.call(person, 'POST', '/v1/registrations', {
    kind: 'applicant',
    body: { givenName: person.givenName, familyName: person.familyName },
  });
  return body.personId;
}

/**
 * The person's live seed membership on HQ, created (with its audit event)
 * when missing.
 * @param {import('pg').Client} client As app_migrator, in the transaction.
 * @param {string} personId The holder.
 * @param {string} operatorId Operator A.
 * @returns {Promise<string>} The membership id.
 */
async function hqMembership(client, personId, operatorId) {
  await client.query('SET ROLE fn_core_memberships');
  await actAs(client, operatorId);
  const found = await client.query(
    `SELECT m.id::text FROM core.memberships m
      WHERE m.tenant_id = $1 AND m.person_id = $2 AND m.status = 'active'
        AND (m.valid_to IS NULL OR m.valid_to > now())`,
    [HQ_TENANT_ID, personId],
  );
  if (found.rows[0]) return found.rows[0].id;
  const id = randomUUID();
  await client.query(
    `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
     VALUES ($1, $2, $3, 'staff', 'seed', now())`,
    [HQ_TENANT_ID, id, personId],
  );
  await client.query(
    `SELECT core.write_identity_audit($1, 'admin', 'core.membership.created', 'core.membership',
                                      $2, $3, 'seed')`,
    [HQ_TENANT_ID, id, personId],
  );
  return id;
}

/**
 * Requests (operator A) and approves (operator B) one bootstrap grant, with
 * its audit events, unless the membership already holds the role.
 * @param {import('pg').Client} client As app_migrator, in the transaction.
 * @param {{ membershipId: string, personId: string, role: string, operatorA: string, operatorB: string, second: string | null }} grant The grant.
 * @returns {Promise<boolean>} True when a grant was written.
 */
async function bootstrapGrant(client, grant) {
  await client.query('SET ROLE fn_core_grants');
  const held = await client.query(
    `SELECT 1 FROM core.role_grants g JOIN core.roles r ON r.id = g.role_id
      WHERE g.tenant_id = $1 AND g.membership_id = $2 AND r.code = $3
        AND g.status = 'approved' AND g.revoked_at IS NULL`,
    [HQ_TENANT_ID, grant.membershipId, grant.role],
  );
  if (held.rowCount > 0) return false;
  await actAs(client, grant.operatorA);
  const { rows } = await client.query(
    `INSERT INTO core.role_grants (tenant_id, membership_id, role_id, valid_from, requested_by)
     SELECT $1, $2, r.id, now(), $4 FROM core.roles r WHERE r.code = $3 RETURNING id::text`,
    [HQ_TENANT_ID, grant.membershipId, grant.role, grant.operatorA],
  );
  const grantId = rows[0].id;
  await client.query(
    `SELECT core.write_identity_audit($1, 'authorization', 'core.role_grant.requested',
                                      'core.role_grant', $2, $3, 'bootstrap_runbook')`,
    [HQ_TENANT_ID, grantId, grant.personId],
  );
  await actAs(client, grant.operatorB);
  await client.query(
    `UPDATE core.role_grants SET status = 'approved', approved_by = $3, approved_at = now(),
                                 second_approver_id = $4
      WHERE tenant_id = $1 AND id = $2`,
    [HQ_TENANT_ID, grantId, grant.operatorB, grant.second],
  );
  await client.query(
    `SELECT core.write_identity_audit($1, 'authorization', 'core.role_grant.approved',
                                      'core.role_grant', $2, $3, 'bootstrap_runbook')`,
    [HQ_TENANT_ID, grantId, grant.personId],
  );
  return true;
}

/**
 * Runs the bootstrap runbook for every HQ bootstrap holder, in catalog order
 * (a second approver must already hold an HQ privileged grant).
 * @param {import('./context.js').SeedContext} ctx The seed context.
 * @returns {Promise<void>}
 */
export async function bootstrapHqGrants(ctx) {
  const operatorA = ctx.ids.operatorA;
  const operatorB = ctx.ids.operatorB;
  let written = 0;
  for (const holder of HQ_BOOTSTRAP) {
    // One transaction per holder (READ COMMITTED, as the runbook asks), so a
    // failure leaves the earlier holders' grants in place for the next run.
    written += await inTransaction(ctx.env, 'app_migrator', async (client) => {
      const personId = ctx.ids[holder.key];
      const membershipId = await hqMembership(client, personId, operatorA);
      let count = 0;
      for (const role of holder.roles) {
        const second = holder.second ? ctx.ids[holder.second] : null;
        const grant = { membershipId, personId, role, operatorA, operatorB, second };
        if (await bootstrapGrant(client, grant)) count += 1;
      }
      await client.query('RESET ROLE');
      return count;
    });
  }
  ctx.log(`HQ bootstrap grants: ${written} written (runbook)`);
}
