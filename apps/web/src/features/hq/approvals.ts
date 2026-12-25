import type { Permission } from '@/features/auth/permissions';

/** The parts of a request the two-person rule looks at. */
export interface RequestFacts {
  /** The person who asked. */
  requestedBy: string;
  /**
   * The person the request is about (a grantee or a removal target); `null` when the request is
   * about nobody, `undefined` while it is not known. Unknown denies: the screen never offers a
   * decision it cannot prove is not the person's own (fail closed, ASVS V4.1.5).
   */
  aboutPersonId: string | readonly string[] | null | undefined;
  /**
   * People who already approved a request that needs two approvers (a break-glass grant, data
   * model 2.19.8): they cannot give the second approval.
   */
  approvedBy?: readonly string[];
  /** True while the request still waits for a decision. */
  pending: boolean;
}

/** Who is looking, as the screens know it from `GET /v1/me`. */
export interface Decider {
  personId: string;
  permissions: readonly string[];
}

/**
 * True when the screen may offer the decision buttons: the request is pending, the person holds
 * the permission, and they are neither the requester nor the person the request is about (two
 * persons; SEC-02, CMS-FIN-03, TEN-05, task 3 and task 4), nor a first approver of a request that
 * needs two. A requester never sees an approve button for their own request. This only hides
 * buttons: the API refuses the same cases.
 */
export function mayDecide(request: RequestFacts, viewer: Decider, permission: Permission): boolean {
  if (!request.pending || !viewer.personId) return false;
  if (!viewer.permissions.includes(permission)) return false;
  if (request.requestedBy === viewer.personId) return false;
  if (request.aboutPersonId === undefined) return false;
  const about =
    typeof request.aboutPersonId === 'string' ? [request.aboutPersonId] : request.aboutPersonId;
  if (about?.includes(viewer.personId)) return false;
  if (request.approvedBy?.includes(viewer.personId)) return false;
  return true;
}

/**
 * How a person is named on a request. Requests carry IDs only (no names or emails of other staff,
 * data model 2.2 and Decisions 14), so another person shows as a short reference.
 */
export function personLabel(personId: string, viewerId: string, noun = 'staff member'): string {
  if (personId === viewerId) return 'you';
  // A flag the system raised, such as the duplicate check at submission (task 25).
  if (personId === 'system') return 'the automatic check';
  const short = personId.replace(/-/g, '').slice(-8).toUpperCase();
  return `${noun} ${short}`;
}

/**
 * How a staff member is named in a staff list: "you", the display name the membership reads return
 * (decrypted on the server for the tenant's own staff administrators, Milestone 2 task 4), or the
 * short reference when the API gives no name.
 */
export function memberLabel(
  member: { readonly personId: string; readonly displayName?: string | null },
  viewerId: string,
): string {
  if (member.personId === viewerId) return 'you';
  return member.displayName?.trim() || personLabel(member.personId, viewerId);
}
