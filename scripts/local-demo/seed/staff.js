// Phase 3 of the demo seed: staff through the real admin routes. An HQ
// staff admin creates each person (POST /v1/tenants/{t}/staff; the worker's
// provisioning job creates their Keycloak user) and requests their role; the
// grant is approved by the same admin for an ordinary role, or by a second
// HQ staff admin for a privileged one (the database refuses a privileged
// grant approved by its requester). Locally the seed then sets the demo
// password instead of the emailed setup link, and the demo one-time code
// once the enrolment job is done.
import { findUser } from '../keycloak-admin.js';
import { HQ_TENANT_ID } from './bootstrap.js';
import { readyToSignIn, waitForPermission } from './context.js';
import { preparePassword, provisionedUser } from './keycloak-users.js';
import { PEOPLE, PROVISIONED_STAFF } from './people.js';
import { DEMO_IDS } from './world-reference.js';

/** Roles whose grant a second person must approve (catalog: privileged). */
const PRIVILEGED = new Set(['franchise_admin', 'finance_approver']);

/** The permission each role's holder shows once the grant reached OpenFGA. */
const PROBE = {
  admissions_officer: 'admissions.identity.confirm',
  hq_finance_officer: 'finance.invoice.issue',
  franchise_admin: 'admissions.catalog_entry.publish',
  counsellor: 'admissions.lead.manage',
  finance_officer: 'finance.invoice.issue',
  centre_manager: undefined,
};

/**
 * The tenant id of a demo tenant key.
 * @param {string} key hq, north, south or centre.
 * @returns {string} The id.
 */
export function tenantOf(key) {
  return key === 'hq' ? HQ_TENANT_ID : DEMO_IDS[/** @type {'north'} */ (key)];
}

/**
 * The person's live membership in the tenant, creating the staff person when
 * Keycloak does not know them yet.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {(typeof PROVISIONED_STAFF)[number]} member The staff member.
 * @returns {Promise<{ personId: string, membershipId: string }>} Their ids.
 */
async function staffMembership(ctx, member) {
  const tenantId = tenantOf(member.tenant);
  const user = await findUser(ctx.admin, member.email);
  const personId = user?.attributes?.ivu_person_id?.[0];
  if (personId) {
    const page = await ctx.api.get(PEOPLE.hqAdmin, `/v1/tenants/${tenantId}/memberships?limit=100`);
    const live = page.items.find(
      (/** @type {any} */ m) => m.personId === personId && m.status === 'active',
    );
    if (live) return { personId, membershipId: live.id };
  }
  const created = await ctx.api.post(PEOPLE.hqAdmin, `/v1/tenants/${tenantId}/staff`, {
    kind: 'staff',
    title: member.familyName,
    givenName: member.givenName,
    familyName: member.familyName,
    email: member.email,
  });
  return { personId: created.personId, membershipId: created.id };
}

/**
 * Requests and approves the member's role unless it is held or pending.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {(typeof PROVISIONED_STAFF)[number]} member The staff member.
 * @param {string} membershipId Their membership.
 * @returns {Promise<void>}
 */
async function grantRole(ctx, member, membershipId) {
  const tenantId = tenantOf(member.tenant);
  const base = `/v1/tenants/${tenantId}/role-grants`;
  const page = await ctx.api.get(PEOPLE.hqAdmin, `${base}?limit=100`);
  const existing = page.items.find(
    (/** @type {any} */ g) =>
      g.membershipId === membershipId &&
      g.roleCode === member.role &&
      ['approved', 'requested'].includes(g.status),
  );
  if (existing?.status === 'approved') return;
  const grant =
    existing ??
    (await ctx.api.post(PEOPLE.hqAdmin, base, {
      membershipId,
      roleCode: member.role,
      reason: 'Local demo staff',
    }));
  const approver = PRIVILEGED.has(member.role) ? PEOPLE.hqAdmin2 : PEOPLE.hqAdmin;
  await ctx.api.post(approver, `${base}/${grant.id}/approve`);
}

/**
 * Creates every demo staff member with their role, then makes each ready
 * to sign in with the demo password and one-time code.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {(member: (typeof PROVISIONED_STAFF)[number]) => boolean} which The members of this step.
 * @returns {Promise<void>}
 */
export async function provisionStaff(ctx, which) {
  const members = PROVISIONED_STAFF.filter(which);
  for (const member of members) {
    const { personId, membershipId } = await staffMembership(ctx, member);
    ctx.ids[member.key] = personId;
    ctx.ids[`${member.key}Membership`] = membershipId;
    await grantRole(ctx, member, membershipId);
    await preparePassword(ctx.admin, await provisionedUser(ctx.admin, personId));
  }
  for (const member of members) {
    await readyToSignIn(ctx, member);
    const probe = PROBE[/** @type {keyof typeof PROBE} */ (member.role)];
    if (probe) await waitForPermission(ctx, member, tenantOf(member.tenant), probe);
  }
  ctx.log(`staff ready: ${members.map((m) => m.email).join(', ')}`);
}
