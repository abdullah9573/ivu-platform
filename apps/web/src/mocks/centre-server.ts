/**
 * The preview backend of the centre portal operations (screen plan FE-5): transfers, staff
 * checks, revoking an invitation and the safeguarding receipt. Like the real API it takes the
 * tenant only from the session, answers 404 for another tenant's record, checks every code and
 * decides the next status, so screens never decide them. Never part of a production build.
 */
import type { StaffCheck } from '@ivu/contracts';
import type { Api, Viewer } from '@/lib/api';
import { ApiError, FRIENDLY } from '@/lib/errors';
import * as data from './centre-data';
import { isCheckedFile } from './files-server';
import { currentMembershipOf, invitationOf } from './franchise-server';
import { ownSafeguardingReceipt } from './hq-services-server';

const delay = <T>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms));

const TRANSFERS = 'sis.transfer.accept';
const MEMBERS = 'core.membership.manage';
const REPORTS = 'safeguarding.report.create';

const notFound = () => new ApiError(404, 'We could not find this.');
const conflict = () => new ApiError(409, FRIENDLY[409] ?? 'This changed. Try again.');
const invalid = (message: string) => new ApiError(422, message);

/** A tenant outside the session answers 404; a missing code inside it answers 403. */
const allow = (viewer: Viewer, code: string): string => {
  if (!viewer.tenantId) throw notFound();
  if (!viewer.permissions.includes(code))
    throw new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
  return viewer.tenantId;
};

let transfers = structuredClone(data.transfers);
let checks = structuredClone(data.staffChecks);
const revoked = new Set<string>();
const done = new Map<string, unknown>();

/** Tests call this so one test's changes do not leak into the next. */
export const resetCentreStore = () => {
  transfers = structuredClone(data.transfers);
  checks = structuredClone(data.staffChecks);
  revoked.clear();
  done.clear();
};

/** One write per idempotency key: a replay answers the first result. */
const once = async <T>(viewer: Viewer, key: string, work: () => T): Promise<T> => {
  await delay(null, 150);
  const scoped = `${viewer.tenantId ?? ''}:${key}`;
  if (done.has(scoped)) return structuredClone(done.get(scoped) as T);
  const result = work();
  done.set(scoped, result);
  return structuredClone(result);
};

/** The contract shape: the tenant and the actors stay on the server. */
const strip = ({
  tenantId: _t,
  requestedBy: _r,
  acceptedBy: _a,
  senderCommentedBy: _c,
  ...rest
}: data.StoredTransfer) => {
  void [_t, _r, _a, _c];
  return rest;
};

const refusedActor = () =>
  new ApiError(403, 'Someone else must do this: you already took part in this transfer.');

const findTransfer = (tenantId: string, id: string) => {
  const found = transfers.find((t) => t.id === id && t.tenantId === tenantId);
  if (!found) throw notFound();
  return found;
};

/**
 * The incoming transfer still waiting for this franchise, or a refusal. As sis.answer_transfer:
 * never answered by the person who asked for it or who commented on it, nor by the student.
 */
const openIncoming = (viewer: Viewer, tenantId: string, id: string) => {
  const found = findTransfer(tenantId, id);
  if (found.direction !== 'incoming' || found.status !== 'requested') throw conflict();
  const actors = [found.requestedBy, found.senderCommentedBy, found.studentId];
  if (actors.includes(viewer.personId)) throw refusedActor();
  return found;
};

const listChecks = (tenantId: string) => ({
  items: checks
    .filter((c) => c.tenantId === tenantId)
    .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))
    .map(({ tenantId: _t, ...rest }) => {
      void _t;
      return rest;
    }),
});

/** The same rules as the API's staffCheckProblem (task 21). */
const checkProblem = (body: Parameters<Api['recordStaffCheck']>[1]): string | null => {
  if (body.outcome === 'not_applicable' && body.kind !== 'background_check')
    return 'Only a background check can be not applicable.';
  if (body.outcome === 'not_applicable' && !body.reasonCode) return 'Give the reason.';
  if (body.kind === 'background_check' && body.evidenceFileId)
    return 'Background check documents are never uploaded.';
  if (body.kind !== 'background_check' && body.outcome === 'passed' && !body.evidenceFileId)
    return 'A passed training or certification needs its evidence.';
  if (body.expiresOn && body.expiresOn <= body.checkedOn)
    return 'The expiry date comes after the check date.';
  return null;
};

type CentreCalls = Pick<
  Api,
  | 'tenantTransfers'
  | 'acceptTransfer'
  | 'declineTransfer'
  | 'commentOnTransfer'
  | 'staffChecks'
  | 'recordStaffCheck'
  | 'revokeInvitation'
  | 'safeguardingReport'
>;

/** The centre operations part of the preview backend. */
export const centreMockApi: CentreCalls = {
  tenantTransfers: async (viewer) => {
    await delay(null);
    const tenantId = allow(viewer, TRANSFERS);
    return { items: transfers.filter((t) => t.tenantId === tenantId).map(strip) };
  },
  acceptTransfer: (viewer, id, key) =>
    once(viewer, key, () => {
      const found = openIncoming(viewer, allow(viewer, TRANSFERS), id);
      Object.assign(found, {
        status: 'accepted',
        acceptedBy: viewer.personId,
        rowVersion: found.rowVersion + 1,
      });
      return strip(found);
    }),
  declineTransfer: (viewer, id, body, key) =>
    once(viewer, key, () => {
      const found = openIncoming(viewer, allow(viewer, TRANSFERS), id);
      if (!body.reasonCode) throw invalid('Choose a reason.');
      Object.assign(found, { status: 'declined', rowVersion: found.rowVersion + 1 });
      return strip(found);
    }),
  commentOnTransfer: (viewer, id, body, key) =>
    once(viewer, key, () => {
      const found = findTransfer(allow(viewer, TRANSFERS), id);
      // As sis.comment_on_transfer: requested or accepted, once, before the deadline, never by
      // the person who asked for it, who accepted it, or the student.
      const open = found.status === 'requested' || found.status === 'accepted';
      if (found.direction !== 'outgoing' || !open) throw conflict();
      if (found.senderCommentCode !== null) throw conflict();
      if (Date.now() >= Date.parse(found.commentDeadline)) throw conflict();
      if ([found.requestedBy, found.acceptedBy, found.studentId].includes(viewer.personId))
        throw refusedActor();
      Object.assign(found, {
        senderCommentCode: body.commentCode,
        senderCommentedBy: viewer.personId,
        rowVersion: found.rowVersion + 1,
      });
      return strip(found);
    }),
  staffChecks: async (viewer) => {
    await delay(null);
    return listChecks(allow(viewer, MEMBERS));
  },
  recordStaffCheck: (viewer, body, key) =>
    once(viewer, key, () => {
      const tenantId = allow(viewer, MEMBERS);
      const problem = checkProblem(body);
      if (problem) throw invalid(problem);
      // As the API: a current membership of the tenant, never the caller's own (four eyes).
      const member = currentMembershipOf(tenantId, body.membershipId);
      if (!member) throw invalid('Choose a current member of your staff.');
      if (member.personId === viewer.personId)
        throw new ApiError(403, 'Another administrator records your own checks.');
      if (
        body.evidenceFileId &&
        !isCheckedFile(tenantId, body.evidenceFileId, 'franchise.staff_check', viewer.personId)
      )
        throw new ApiError(
          422,
          FRIENDLY[422] ?? 'Check the form.',
          'franchise.evidence_not_checked',
        );
      const recorded: data.StoredStaffCheck = {
        id: crypto.randomUUID(),
        tenantId,
        membershipId: body.membershipId,
        kind: body.kind,
        outcome: body.outcome,
        checkedOn: body.checkedOn,
        expiresOn: body.expiresOn ?? null,
        evidenceFileId: body.evidenceFileId ?? null,
        reasonCode: body.reasonCode ?? null,
        recordedBy: viewer.personId,
        recordedAt: new Date().toISOString(),
        current: true,
      };
      // A later check of the same kind replaces an earlier one.
      checks = checks.map((c: StaffCheck & { tenantId: string }) =>
        c.tenantId === tenantId && c.membershipId === body.membershipId && c.kind === body.kind
          ? { ...c, current: false }
          : c,
      );
      checks.push(recorded);
      return listChecks(tenantId);
    }),
  revokeInvitation: (viewer, invitationId, key) =>
    once(viewer, key, () => {
      const invitation = invitationOf(allow(viewer, MEMBERS), invitationId);
      if (!invitation) throw notFound();
      if (invitation.status !== 'pending' || revoked.has(invitationId)) throw conflict();
      revoked.add(invitationId);
      invitation.status = 'revoked';
      return structuredClone(invitation);
    }),
  safeguardingReport: async (viewer, reportId) => {
    await delay(null);
    const receipt = ownSafeguardingReceipt(viewer.personId, allow(viewer, REPORTS), reportId);
    if (!receipt) throw notFound();
    return receipt;
  },
};
