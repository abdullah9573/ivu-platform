import type { CreateStaffRequest, Membership } from '@ivu/contracts';
import type {
  Database,
  PersonalDataKeyStore,
  IdempotentOutcome,
} from '../../../../platform/index.js';
import { readMembership } from '../../memberships/application/staff-memberships.js';
import {
  resourceIdOf,
  staffWrite,
  type StaffWriteRequest,
} from '../../staff-admin/application/staff-access.js';
import { createStaffPerson } from './persons.js';

// POST /v1/tenants/{tenantId}/staff (Milestone 1 task 3; data model 2.19.3;
// decision log 2026-12-19, task 12 review Q3, S3). One step creates a
// brand-new person, their encrypted personal data and their `new_person`
// membership (core.create_staff_person, `core.membership.manage` checked in
// the database): no existing person can be attached, and the administrator-
// typed email stays unverified. The membership trigger writes
// `core.membership.created` in the same transaction; the worker's
// provisioning job starts from it and creates the Keycloak user for exactly
// this person id (never matched by email), then emails the setup link.

/** Creates a staff person with their membership; answers the membership. */
export async function createStaff(
  db: Database,
  keyStore: PersonalDataKeyStore,
  request: StaffWriteRequest,
  body: CreateStaffRequest,
): Promise<{ readonly outcome: IdempotentOutcome<unknown>; readonly membership: Membership }> {
  const outcome = await staffWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'core.membership' },
    async (tx) => {
      const created = await createStaffPerson(tx, keyStore, {
        tenantId: request.tenantId,
        kind: body.kind,
        givenName: body.givenName,
        familyName: body.familyName,
        email: body.email,
        ...(body.title === undefined ? {} : { title: body.title }),
        ...(body.phone === undefined ? {} : { phone: body.phone }),
        ...(body.validTo === undefined ? {} : { validTo: new Date(body.validTo) }),
      });
      return { id: created.membershipId, value: undefined };
    },
  );
  const membership = await readMembership(
    db,
    keyStore,
    request.caller,
    request.tenantId,
    resourceIdOf(outcome),
  );
  return { outcome, membership };
}
