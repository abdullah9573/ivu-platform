-- The staff invitation email (Milestone 2 task 3; SRS OPS-05,
-- CMS-AWARD-05). The invitee gets one email per invitation with the
-- one-time code to type in. Mandatory (topic account_security): the invitee
-- is not a person yet, so there are no preferences to switch it off. Email
-- only, no in-app notice. The content is reviewed code in
-- modules/notifications/templates/domain/invitation-email-template.ts; this
-- row pins its SHA-256 (tests compare them). The message names no tenant,
-- person or role, and the code is filled in at send time, never stored.

INSERT INTO notifications.templates (id, code, channel, topic, mandatory)
VALUES ('3baa811e-42d1-4436-9104-7539dd2ffab1', 'identity.invitation', 'email',
        'account_security', true);
INSERT INTO notifications.template_versions (id, template_id, version_no, locale, body_sha256,
                                             status)
VALUES ('95162bee-ddea-4305-8cb9-31f370ef227f', '3baa811e-42d1-4436-9104-7539dd2ffab1', 1, 'en',
        '\x48552226996e22161f30c0416ae8030ec42dbdfade2927454c8ed9e723186569'::bytea, 'active');
