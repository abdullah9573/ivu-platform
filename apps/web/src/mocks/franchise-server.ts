/**
 * The preview backend of the franchise portal. Like the real API it takes the tenant only from the
 * caller's session, answers 404 for another tenant's record, checks the permission of every call
 * and decides the next status and the allowed commands, so screens never decide them.
 * Never part of a production build.
 */
import type { CreatedInvitation, Membership as StaffMembership } from '@ivu/contracts';
import type { Lead, LeadCommand } from '@/features/franchise/model';
import type { Api, Viewer } from '@/lib/api';
import { ApiError, FRIENDLY } from '@/lib/errors';
import * as data from './franchise-data';

const delay = <T>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms));

const LEADS = 'admissions.lead.manage';
const MEMBERS = 'core.membership.manage';
const DASHBOARD = 'franchise.dashboard.read';
const FRANCHISE_CODES = [
  DASHBOARD,
  'franchise.room.manage',
  'franchise.audit.respond',
  'finance.settlement.read',
  MEMBERS,
];

const forbidden = () => new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
const notFound = () => new ApiError(404, 'We could not find this.');
const conflict = () => new ApiError(409, FRIENDLY[409] ?? 'This changed. Try again.');
const invalid = (message: string) => new ApiError(422, message);

/**
 * The real API answers 404, not 403, for a tenant outside the caller's scope (task 3 contract), so
 * a stranger learns nothing. A missing permission inside the caller's own tenant is a 403.
 */
const allow = (viewer: Viewer, permission: string) => {
  if (!viewer.tenantId) throw notFound();
  if (!viewer.permissions.includes(permission)) throw forbidden();
};

let leads = structuredClone(data.leads);
let memberships = structuredClone(data.memberships);
const invitationKeys = new Map<string, string>();
/** Invitations created in this preview session, by id (task 3 contract shape). */
const invitations = new Map<string, Omit<CreatedInvitation, 'token'>>();

/** The invitation of a tenant, or undefined: the revoke route reads it (screen plan CEN-05). */
export const invitationOf = (tenantId: string, id: string) => {
  const found = invitations.get(id);
  return found && found.tenantId === tenantId ? found : undefined;
};

/** The current membership of a tenant, or undefined (staff checks need an active one). */
export const currentMembershipOf = (tenantId: string, id: string) => {
  const m = memberships.find((x) => x.id === id && x.tenantId === tenantId);
  const now = Date.now();
  const live =
    m &&
    m.status === 'active' &&
    Date.parse(m.validFrom) <= now &&
    (m.validTo === null || Date.parse(m.validTo) > now);
  return live ? m : undefined;
};

/** Tests call this so one test's changes do not leak into the next. */
export const resetFranchiseStore = () => {
  leads = structuredClone(data.leads);
  memberships = structuredClone(data.memberships);
  invitationKeys.clear();
  invitations.clear();
  done.clear();
};

// ---------------------------------------------------------------------------
// Leads (OPS-02)
// ---------------------------------------------------------------------------

const LEAD_COMMANDS: Record<LeadCommand, { from: Lead['status'][]; to?: Lead['status'] }> = {
  contacted: { from: ['new'], to: 'contacted' },
  qualified: { from: ['contacted'], to: 'qualified' },
  lost: { from: ['new', 'contacted', 'qualified'], to: 'lost' },
  'check-duplicate': { from: ['contacted', 'qualified'] },
};

const leadView = (stored: data.StoredLead, viewer: Viewer): Lead => {
  // Only the fields of the API answer: never the tenant, the match flag or the check count.
  const visible: Omit<Lead, 'allowedActions'> = {
    id: stored.id,
    displayName: stored.displayName,
    catalogEntryId: stored.catalogEntryId,
    campaignSource: stored.campaignSource,
    assignedMembershipId: stored.assignedMembershipId,
    status: stored.status,
    consent: stored.consent,
    duplicateCheck: stored.duplicateCheck,
    disputeId: stored.disputeId,
    phoneMasked: stored.phoneMasked,
    firstContactAt: stored.firstContactAt,
    firstContactMethod: stored.firstContactMethod,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  };
  return {
    ...visible,
    allowedActions: viewer.permissions.includes(LEADS)
      ? (Object.keys(LEAD_COMMANDS) as LeadCommand[]).filter((c) =>
          LEAD_COMMANDS[c].from.includes(stored.status),
        )
      : [],
  };
};

const ownLead = (viewer: Viewer, id: string) => {
  const found = leads.find((l) => l.id === id && l.tenantId === viewer.tenantId);
  if (!found) throw notFound();
  return found;
};

/** Results of finished commands by idempotency key, so a retried click changes nothing twice. */
const done = new Map<string, string>();

// ---------------------------------------------------------------------------
// The calls
// ---------------------------------------------------------------------------

type FranchiseCalls = Pick<
  Api,
  | 'franchiseDashboard'
  | 'franchiseSampleData'
  | 'leads'
  | 'leadForm'
  | 'createLead'
  | 'leadCommand'
  | 'staffMemberships'
  | 'inviteStaff'
  | 'endMembership'
>;

const now = () => new Date().toISOString();

/** The franchise part of the preview backend. */
export const franchiseMockApi: FranchiseCalls = {
  franchiseDashboard: async (viewer) => {
    await delay(null);
    allow(viewer, DASHBOARD);
    const found = data.dashboards[viewer.tenantId ?? ''];
    if (!found) throw notFound();
    return structuredClone(found);
  },
  franchiseSampleData: async (viewer) => {
    await delay(null);
    // Any franchise page code: each screen shows only the parts its own code opens.
    if (!viewer.tenantId) throw notFound();
    if (!viewer.permissions.some((c) => FRANCHISE_CODES.includes(c))) throw forbidden();
    return structuredClone(data.sampleData);
  },

  leadForm: async (viewer) => {
    await delay(null);
    allow(viewer, LEADS);
    return {
      catalogEntries: structuredClone(data.catalogEntries[viewer.tenantId ?? ''] ?? []),
      notice: { ...data.leadNotice },
    };
  },
  leads: async (viewer) => {
    await delay(null);
    allow(viewer, LEADS);
    return {
      items: leads.filter((l) => l.tenantId === viewer.tenantId).map((l) => leadView(l, viewer)),
      nextCursor: null,
    };
  },
  createLead: async (viewer, body, key) => {
    await delay(null, 150);
    allow(viewer, LEADS);
    const replay = leads.find((l) => l.key === key && l.tenantId === viewer.tenantId);
    if (replay) return leadView(replay, viewer);
    const notice = data.leadNotice;
    if (
      body.consent?.noticeVersionId !== notice.noticeVersionId ||
      !['web', 'paper', 'api', 'recorded_verbal'].includes(body.consent.method)
    )
      throw invalid("A lead needs the person's consent to be contacted. Ask them first.");
    const entry = (data.catalogEntries[viewer.tenantId ?? ''] ?? []).find(
      (c) => c.id === body.catalogEntryId,
    );
    if (!entry) throw invalid('Choose a programme your franchise offers.');
    if (!/^\S+@\S+\.\S+$/.test(body.email))
      throw invalid('Enter an email address, like name@example.com.');
    const created: data.StoredLead = {
      id: `ld-${leads.length + 1}`,
      tenantId: viewer.tenantId ?? '',
      displayName: `${body.givenName.trim()} ${body.familyName.trim()}`,
      catalogEntryId: entry.id,
      campaignSource: body.campaignSource,
      assignedMembershipId: null,
      status: 'new',
      consent: 'given',
      duplicateCheck: 'not_checked',
      disputeId: null,
      phoneMasked: body.phone ?? null,
      firstContactAt: null,
      firstContactMethod: null,
      createdAt: now(),
      updatedAt: now(),
      matchesElsewhere: data.EMAILS_HELD_ELSEWHERE.includes(body.email.trim().toLowerCase()),
      checksToday: 0,
      key,
    };
    leads.push(created);
    return leadView(created, viewer);
  },
  leadCommand: async (viewer, id, command, key, contact) => {
    await delay(null, 150);
    allow(viewer, LEADS);
    const lead = ownLead(viewer, id);
    if (done.has(key)) return leadView(lead, viewer);
    const rule = LEAD_COMMANDS[command];
    if (!rule) throw forbidden();
    if (!rule.from.includes(lead.status)) throw conflict();
    if (command === 'contacted') {
      if (!contact || !['phone', 'email', 'in_person', 'message'].includes(contact.method))
        throw invalid('Choose how you first contacted this person.');
      lead.firstContactMethod = contact.method;
      lead.firstContactAt = contact.contactedAt;
      lead.status = 'contacted';
    } else if (command === 'check-duplicate') {
      // 3 checks per lead per day (data model 2.6 `duplicate_checks`); the answer is a yes or no
      // and a dispute id, never the other tenant's name or record (OPS-02).
      if (lead.checksToday >= 3) {
        throw new ApiError(429, 'This lead was checked 3 times today. Try again tomorrow.');
      }
      lead.checksToday += 1;
      if (lead.matchesElsewhere) {
        lead.duplicateCheck = 'duplicate';
        lead.disputeId = `dsp-${id}`;
      } else {
        lead.duplicateCheck = 'none';
      }
    } else if (rule.to) {
      lead.status = rule.to;
    }
    lead.updatedAt = now();
    done.set(key, id);
    return leadView(lead, viewer);
  },

  staffMemberships: async (viewer) => {
    await delay(null);
    allow(viewer, MEMBERS);
    return {
      items: structuredClone(memberships.filter((m) => m.tenantId === viewer.tenantId)),
      nextCursor: null,
    };
  },
  inviteStaff: async (viewer, body, key) => {
    await delay(null, 150);
    allow(viewer, MEMBERS);
    if (!/^\S+@\S+\.\S+$/.test(body.email))
      throw invalid('Enter an email address, like name@example.com.');
    // Keys are scoped by tenant, as the real API scopes them.
    const scoped = `${viewer.tenantId ?? ''}:${key}`;
    const replay = invitationKeys.get(scoped);
    const id =
      replay ?? `00000000-0000-4000-9000-${String(invitationKeys.size + 1).padStart(12, '0')}`;
    invitationKeys.set(scoped, id);
    const invitation = invitations.get(id) ?? {
      id,
      tenantId: viewer.tenantId ?? '',
      kind: body.kind,
      title: body.title ?? null,
      status: 'pending' as const,
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      createdAt: now(),
    };
    invitations.set(id, invitation);
    // Since Milestone 2 task 3 the invitation is emailed with its code: the token is always null.
    return { ...structuredClone(invitation), token: null };
  },
  endMembership: async (viewer, membershipId, reasonCode, key) => {
    await delay(null, 150);
    allow(viewer, MEMBERS);
    const m = memberships.find((x) => x.id === membershipId && x.tenantId === viewer.tenantId);
    if (!m) throw notFound();
    if (done.has(key)) return structuredClone(m);
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(reasonCode)) throw invalid('Choose a reason.');
    if (m.personId === viewer.personId)
      throw new ApiError(403, 'You cannot end your own access. Ask another administrator.');
    if (m.status === 'ended') throw conflict();
    const ended: StaffMembership = {
      ...m,
      status: 'ended',
      endedReason: reasonCode,
      validTo: now(),
    };
    Object.assign(m, ended);
    done.set(key, membershipId);
    return structuredClone(m);
  },
};
