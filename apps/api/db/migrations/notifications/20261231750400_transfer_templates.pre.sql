-- A student's transfer between franchises is complete (Milestone 1 task
-- 30; SRS OPS-06; the row: "the student is notified"). The student gets one
-- email and one in-app notice per completed transfer. Mandatory (topic
-- academic_record): a change of who serves the student's study cannot be
-- switched off. The content is reviewed code in
-- modules/notifications/templates/domain/email-templates.ts and
-- in-app-templates.ts; these rows pin its SHA-256 (tests compare them). The
-- message names no franchise, course or grade.

INSERT INTO notifications.templates (id, code, channel, topic, mandatory)
VALUES ('04363b3d-f6dd-43d7-9571-78f5d720c0c5', 'sis.transfer_completed', 'email',
        'academic_record', true);
INSERT INTO notifications.template_versions (id, template_id, version_no, locale, body_sha256,
                                             status)
VALUES ('3faaad43-e32f-4ccf-91a9-9f117cf9d631', '04363b3d-f6dd-43d7-9571-78f5d720c0c5', 1, 'en',
        '\xe1743a2e73a715c2ca2045672ef3520276e2ce2ea74aa3f505c8847e5ebaa5ef'::bytea, 'active');
INSERT INTO notifications.in_app_template_versions (id, template_id, version_no, locale,
                                                    body_sha256, status)
VALUES ('802847e3-2aeb-4c95-b875-c873bb7732c5', '04363b3d-f6dd-43d7-9571-78f5d720c0c5', 1, 'en',
        '\xf4d5d63244568a788fad8cda3b5eac6d5a0191b4a59cf41c5a54deae28d4030e'::bytea, 'active');
