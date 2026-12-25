// Phase 4 of the demo seed: the franchise lifecycle through HQ's routes
// (FMS-07, FMS-08): director A contracts, starts onboarding and requests
// activation; director B, who prepared none of it, approves the activation
// (two-person rule). Each step runs only from the status it needs, so a
// second run does nothing.
import { PEOPLE } from './people.js';

const STEP = { reasonCode: 'setup_step', reason: 'Local demo franchise setup' };

/**
 * The franchise's current status, as HQ's readiness view reads it.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {string} tenantId The franchise.
 * @returns {Promise<string>} The status.
 */
async function statusOf(ctx, tenantId) {
  const readiness = await ctx.api.get(
    PEOPLE.directorA,
    `/v1/franchises/${tenantId}/activation-readiness`,
  );
  return readiness.tenantStatus;
}

/**
 * Moves the franchise from `approved` to `active`.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {string} tenantId The franchise.
 * @returns {Promise<void>}
 */
export async function activateFranchise(ctx, tenantId) {
  const base = `/v1/franchises/${tenantId}`;
  if ((await statusOf(ctx, tenantId)) === 'approved') {
    await ctx.api.post(PEOPLE.directorA, `${base}/contract`, STEP);
  }
  if ((await statusOf(ctx, tenantId)) === 'contracted') {
    await ctx.api.post(PEOPLE.directorA, `${base}/start-onboarding`, STEP);
  }
  if ((await statusOf(ctx, tenantId)) === 'onboarding') {
    const change = await ctx.api.post(PEOPLE.directorA, `${base}/activate`, STEP);
    await ctx.api.post(PEOPLE.directorB, `${base}/activate/${change.id}/approve`);
  }
  const status = await statusOf(ctx, tenantId);
  if (status !== 'active') throw new Error(`franchise ${tenantId} is ${status}, not active`);
}
