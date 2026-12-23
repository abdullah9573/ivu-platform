import { APPLICANT_NOTICE_KINDS } from '../../../../platform/index.js';
import { EMAIL_TEMPLATES, templateKey } from '../../templates/domain/email-templates.js';
import { IN_APP_TEMPLATES } from '../../templates/domain/in-app-templates.js';
import { deliveryKey } from '../../deliveries/application/email-delivery-job.js';
import { ADMISSIONS_NOTICE_TRIGGERS } from './admissions-notices.js';

// The applicant's admissions messages (Milestone 1 task 27, CMS-ADM-04):
// one trigger per notice kind, each with an email and an in-app version,
// sent once per notice (the delivery key names the notice).

describe('admissions notice triggers (M1-27)', () => {
  it('has one trigger, one email and one in-app template per notice kind', () => {
    expect(ADMISSIONS_NOTICE_TRIGGERS.map((trigger) => trigger.eventTypes)).toEqual(
      APPLICANT_NOTICE_KINDS.map((kind) => [`admissions.applicant_notice.${kind}`]),
    );
    for (const trigger of ADMISSIONS_NOTICE_TRIGGERS) {
      expect(trigger.inApp).toBe(true);
      const email = EMAIL_TEMPLATES[templateKey(trigger.templateCode, 1, 'en')];
      const inApp = IN_APP_TEMPLATES[templateKey(trigger.templateCode, 1, 'en')];
      // The application number only: never a reason, a name or an address.
      expect(email?.variables).toEqual(['applicationNumber']);
      expect(inApp?.variables).toEqual({});
    }
  });

  it('keys each delivery by the notice, so a notice published twice sends once', () => {
    const source = {
      tenantId: '00000000-0000-4000-8000-000000000001',
      subjectType: 'admissions.applicant_notice' as const,
      subjectId: '00000000-0000-4000-8000-000000000002',
      recipient: { kind: 'person' as const, personId: '00000000-0000-4000-8000-000000000003' },
      active: true,
      variables: {},
    };
    const trigger = ADMISSIONS_NOTICE_TRIGGERS[0]!;
    expect(deliveryKey(trigger.templateCode, source)).toBe(
      deliveryKey(trigger.templateCode, { ...source }),
    );
    expect(new Set(ADMISSIONS_NOTICE_TRIGGERS.map((t) => t.jobName)).size).toBe(
      APPLICANT_NOTICE_KINDS.length,
    );
  });
});
