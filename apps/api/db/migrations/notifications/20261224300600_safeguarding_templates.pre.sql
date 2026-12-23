-- The safeguarding case alert (Milestone 1 task 45, go-live gate (b); SRS
-- OPS-09; decision log 2026-12-20: "the alert email says only 'new case,
-- sign in' with the case ID, no names or content"). The officer a case is
-- routed or assigned to gets one email and one in-app notice per case.
-- Mandatory, so it cannot be switched off (topic safeguarding). The content
-- is reviewed code in modules/notifications/templates/domain/
-- email-templates.ts and in-app-templates.ts; these rows pin its SHA-256
-- (tests compare them).

INSERT INTO notifications.templates (id, code, channel, topic, mandatory)
VALUES ('84a462bc-7e81-4cde-944e-b002b3e79210', 'services.safeguarding_case_assigned', 'email',
        'safeguarding', true);
INSERT INTO notifications.template_versions (id, template_id, version_no, locale, body_sha256,
                                             status)
VALUES ('15127844-3f61-46eb-9fe6-29290ee7522d', '84a462bc-7e81-4cde-944e-b002b3e79210', 1, 'en',
        '\x0dfc3bedd2395b6283be511f15b519d2104c5ab49ecd78e4642172637a21db92'::bytea, 'active');
INSERT INTO notifications.in_app_template_versions (id, template_id, version_no, locale,
                                                    body_sha256, status)
VALUES ('eb17df29-7d98-409f-a709-dd35ce51f28d', '84a462bc-7e81-4cde-944e-b002b3e79210', 1, 'en',
        '\x80e82a42ae99e84c11f30adb1c7fab06444d8efae670f874c5cf70516ac47bbc'::bytea, 'active');
