-- The security notice of a requested removal of an HQ privileged holder
-- (Milestone 1 task 4): every security auditor gets it, once per request.
-- Mandatory, so nobody can switch it off (topic account_security). The
-- content is reviewed code in
-- modules/notifications/templates/domain/email-templates.ts; this row pins
-- its SHA-256 (a test compares them).

INSERT INTO notifications.templates (id, code, channel, topic, mandatory)
VALUES ('81c4cf3d-83b1-41d9-8e6d-6037110bb966', 'identity.privileged_removal_requested', 'email',
        'account_security', true);
INSERT INTO notifications.template_versions (id, template_id, version_no, locale, body_sha256,
                                             status)
VALUES ('0541102f-0ef3-4df3-b1ec-c9db678387f8', '81c4cf3d-83b1-41d9-8e6d-6037110bb966', 1, 'en',
        '\xf658f9e7b48e61a57b0b073c4a8086844d17e89263a2e14c3b38c6c67bae8ba6'::bytea, 'active');
