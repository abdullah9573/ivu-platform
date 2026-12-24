-- The franchise renewal messages (Milestone 1 task 50, go-live gate (e);
-- SRS FMS-10 "notify owners before expiry, track remediation and renewal").
-- Franchise owners and HQ renewal managers get one email and one in-app
-- notice per renewal reminder; HQ gets one when an agreement lapses without
-- a renewal, and HQ and the item's owner one when a remediation item is
-- overdue. Mandatory (topic franchise): a contract deadline cannot be
-- switched off. The content is reviewed code in
-- modules/notifications/templates/domain/email-templates.ts and
-- in-app-templates.ts; these rows pin its SHA-256 (tests compare them). The
-- messages name ids and a day count only.

INSERT INTO notifications.templates (id, code, channel, topic, mandatory)
VALUES ('4585114a-db2c-4f9c-8627-d1bc397029f4', 'franchise.renewal_reminder', 'email',
        'franchise', true),
       ('df5d3365-315a-4673-a2b5-fc91c7b3c2a8', 'franchise.agreement_lapsed', 'email',
        'franchise', true),
       ('12aa9c66-2972-4d82-a1a7-79eaca56ed84', 'franchise.remediation_overdue', 'email',
        'franchise', true);
INSERT INTO notifications.template_versions (id, template_id, version_no, locale, body_sha256,
                                             status)
VALUES ('f06ea635-f658-45d0-9543-2097a2df2ffe', '4585114a-db2c-4f9c-8627-d1bc397029f4', 1, 'en',
        '\x14b8d42a500cd03bd53ffd045e14b7390037c3b72cdf29a2e5d1bea7158f9775'::bytea, 'active'),
       ('7ee211f1-2508-4089-852a-4377ee1c105c', 'df5d3365-315a-4673-a2b5-fc91c7b3c2a8', 1, 'en',
        '\xd999d0c428c406356d83deefcf9531129107b4a1b3c111c2d0280a3072435077'::bytea, 'active'),
       ('0e7d7d4f-a73e-4d41-8afe-0cd5ebfb0d11', '12aa9c66-2972-4d82-a1a7-79eaca56ed84', 1, 'en',
        '\xcb9066373644705ddd2517ed43812984ec42f8e810c740aba018af65fa0cc27e'::bytea, 'active');
INSERT INTO notifications.in_app_template_versions (id, template_id, version_no, locale,
                                                    body_sha256, status)
VALUES ('62d03565-47d9-489e-8f6c-380a5cc1d7bf', '4585114a-db2c-4f9c-8627-d1bc397029f4', 1, 'en',
        '\xd6c5f2b2208148adc5d8a2e4c94e795a121e2fac81826c0ac0b2ccb2307b4a0b'::bytea, 'active'),
       ('ecacdc27-c908-44f3-a889-b5f5c5d0fdba', 'df5d3365-315a-4673-a2b5-fc91c7b3c2a8', 1, 'en',
        '\x9bf614024357c0cd3cd2e273b712452dd2f375fd322b48f926e93d632f3f2c56'::bytea, 'active'),
       ('7c6ea9bf-0231-48bf-b6c5-653d2f63410c', '12aa9c66-2972-4d82-a1a7-79eaca56ed84', 1, 'en',
        '\xba8c7db983ef8a41c1a1cb6303039e14cfc4c31d38856a112e53eb8b5ca386e8'::bytea, 'active');
