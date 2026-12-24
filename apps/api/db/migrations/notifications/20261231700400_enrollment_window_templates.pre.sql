-- A held accepted applicant's intake closes soon (Milestone 1 task 28c;
-- owner decision 2026-12-24 on duplicates): HQ's admissions officers get
-- one email and one in-app notice per application, naming the application
-- number and the days left, never why it is held. Mandatory (topic
-- admissions). The content is reviewed code in
-- modules/notifications/templates/domain/email-templates.ts and
-- in-app-templates.ts; these rows pin its SHA-256 (tests compare them).

INSERT INTO notifications.templates (id, code, channel, topic, mandatory)
VALUES ('afafa6b4-078b-4f10-909c-a61e184c5226', 'sis.enrollment_window_closing_hq', 'email',
        'admissions', true);
INSERT INTO notifications.template_versions (id, template_id, version_no, locale, body_sha256,
                                             status)
VALUES ('8599091a-277d-486c-8e97-eab911323c7c', 'afafa6b4-078b-4f10-909c-a61e184c5226', 1, 'en',
        '\xf8effc654992fade85b45b9a74029e0bd2978f2508c3b4ffac2d7c92f1bf2be7'::bytea, 'active');
INSERT INTO notifications.in_app_template_versions (id, template_id, version_no, locale,
                                                    body_sha256, status)
VALUES ('222f55e6-271c-4e8f-be05-95a4fa0f241d', 'afafa6b4-078b-4f10-909c-a61e184c5226', 1, 'en',
        '\x3aa0521cd00b52c567730a95bcef8ed5210d5e2e5f7cafaf0fea854e1ea2e9c2'::bytea, 'active');
