import type { ContextTransaction, OutboxEnvelope } from '../../../../platform/index.js';
import { readRoleGrantNotice } from '../../../identity/index.js';
import type {
  NotificationSource,
  NotificationTrigger,
} from '../../deliveries/domain/notification-trigger.js';

// The first email trigger (Milestone 1 task 7): when a role grant is
// approved (`core.role_grant.approved`, written by the identity trigger in
// the approval's transaction), the grantee gets an account-security notice
// naming the role. The job re-reads the grant in the event's tenant: a grant
// that is not visible there refuses the job, and a grant revoked or expired
// before the job ran sends nothing.

/** The role-granted notice's source: the grant. */
export interface RoleGrantedSource extends NotificationSource {
  readonly subjectType: 'core.role_grant';
}

/** `core.role_grant.approved` -> template `identity.role_granted` to the grantee. */
export const ROLE_GRANTED_TRIGGER: NotificationTrigger<RoleGrantedSource> = {
  jobName: 'notifications.role-granted',
  eventTypes: ['core.role_grant.approved'],
  sourceId: (event: OutboxEnvelope) => event.aggregateId,
  templateCode: 'identity.role_granted',
  // Also in the grantee's in-app list (Milestone 1 task 59).
  inApp: true,
  async load(tx: ContextTransaction, grantId: string): Promise<RoleGrantedSource | null> {
    const grant = await readRoleGrantNotice(tx, grantId);
    if (grant === undefined) return null;
    return {
      tenantId: grant.tenantId,
      subjectType: 'core.role_grant',
      subjectId: grant.grantId,
      recipient: { kind: 'person', personId: grant.personId },
      active: grant.current,
      variables: { roleName: grant.roleName },
    };
  },
};
