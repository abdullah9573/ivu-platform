-- The security notices of HQ emergency access review and bulk exports
-- (Milestone 1 task 57; SRS TEN-05; threat model Q-6): every security
-- auditor who may review an ended break-glass grant, and every security
-- auditor except the requester of a bulk export, gets one email and one
-- in-app notice per alert. Mandatory, so nobody can switch them off (topic
-- account_security). The content is reviewed code in
-- modules/notifications/templates/domain/email-templates.ts and
-- in-app-templates.ts; these rows pin its SHA-256 (tests compare them).

INSERT INTO notifications.templates (id, code, channel, topic, mandatory)
VALUES ('4bbb14b7-1415-4b2f-9ee9-b9c2d3b5f520', 'identity.break_glass_review_due', 'email',
        'account_security', true),
       ('a431b110-f18b-4c49-b6ae-86b597945ea6', 'identity.bulk_export_requested', 'email',
        'account_security', true);
INSERT INTO notifications.template_versions (id, template_id, version_no, locale, body_sha256,
                                             status)
VALUES ('a500fc08-dbb8-456c-93e2-498820477d59', '4bbb14b7-1415-4b2f-9ee9-b9c2d3b5f520', 1, 'en',
        '\xddd471b539d88d4edeb7397327ea01c2e10e31eb5a700f53c7e94aec130cb6d2'::bytea, 'active'),
       ('0f07678d-f02e-4ed7-9a18-f25765034989', 'a431b110-f18b-4c49-b6ae-86b597945ea6', 1, 'en',
        '\x447411cb6434a660e7988b76433467c7e1640dbf05571ed3825456189bddda31'::bytea, 'active');
INSERT INTO notifications.in_app_template_versions (id, template_id, version_no, locale,
                                                    body_sha256, status)
VALUES ('800a08c5-3114-4255-9554-4c5eb752470e', '4bbb14b7-1415-4b2f-9ee9-b9c2d3b5f520', 1, 'en',
        '\xf920fd1cb6fda365cafac975cffd2501fa88c20b4ca00b9be2b4ebb53032472b'::bytea, 'active'),
       ('98e07c95-aed6-43bd-819a-8fe294abb5e1', 'a431b110-f18b-4c49-b6ae-86b597945ea6', 1, 'en',
        '\x699ad2e3fd8d43e0bc8639842c001aabc0f95f8b899754f8c22405ae58715a28'::bytea, 'active');
