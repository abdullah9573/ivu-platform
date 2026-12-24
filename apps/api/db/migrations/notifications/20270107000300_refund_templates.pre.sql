-- A refund succeeded (Milestone 2 task 6; SRS CMS-FIN-03, CMS-AWARD-05;
-- decision log 2026-12-24, task 54 open question 2). The student gets one
-- email and one in-app notice per succeeded refund. Mandatory (topic
-- payments): a refund of their money is never switched off. The content is
-- reviewed code in modules/notifications/templates/domain/email-templates.ts
-- and in-app-templates.ts; these rows pin its SHA-256 (tests compare them).
-- The message names no amount, payment method or reason (D12).

INSERT INTO notifications.templates (id, code, channel, topic, mandatory)
VALUES ('b0ca9f69-0491-46ca-bff6-d034c9c5d91d', 'finance.refund_succeeded', 'email', 'payments',
        true);
INSERT INTO notifications.template_versions (id, template_id, version_no, locale, body_sha256,
                                             status)
VALUES ('c2f2489a-0b59-48e6-bab9-4dc73efcf2b2', 'b0ca9f69-0491-46ca-bff6-d034c9c5d91d', 1, 'en',
        '\x29283aab94fcb1cc72ae38a4fb8159b3f5637d9fc7f617dd8377ce617760d58e'::bytea, 'active');
INSERT INTO notifications.in_app_template_versions (id, template_id, version_no, locale,
                                                    body_sha256, status)
VALUES ('e81ba0ed-8888-4999-a08f-0e698d100911', 'b0ca9f69-0491-46ca-bff6-d034c9c5d91d', 1, 'en',
        '\xe8d4dcf92397293ecfbb3f3066c068131ba8038750c4d0fe1dde47c96ebe2ae0'::bytea, 'active');
