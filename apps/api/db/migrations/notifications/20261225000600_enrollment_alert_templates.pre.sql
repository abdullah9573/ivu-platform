-- An accepted applicant could not be enrolled yet (Milestone 1 task 28;
-- owner decision 2026-12-24): the handling franchise's counsellors and HQ's
-- admissions officers each get one in-app notice (and, as every task 59
-- notification, its email) per application, naming the application number
-- only, never why. Mandatory (topic admissions). The content is reviewed
-- code in modules/notifications/templates/domain/email-templates.ts and
-- in-app-templates.ts; these rows pin its SHA-256 (tests compare them).

INSERT INTO notifications.templates (id, code, channel, topic, mandatory)
VALUES ('8de6659b-eccc-4952-88b3-4b4438e8e821', 'sis.enrollment_on_hold_franchise', 'email',
        'admissions', true),
       ('04325182-9af2-45f6-ab0d-1e74f429d0be', 'sis.enrollment_on_hold_hq', 'email',
        'admissions', true);
INSERT INTO notifications.template_versions (id, template_id, version_no, locale, body_sha256,
                                             status)
VALUES ('b958b847-3572-40ea-ac6d-8c113da885ad', '8de6659b-eccc-4952-88b3-4b4438e8e821', 1, 'en',
        '\x75c44035cceaf5dbd50ee81c9119dc4e46496ffc12fd32eb16e652cf6cdbf001'::bytea, 'active'),
       ('e10372c0-53df-4644-a12c-681befab7a2d', '04325182-9af2-45f6-ab0d-1e74f429d0be', 1, 'en',
        '\xfc9460c90cb7d412755963fdd7c5a7569c907e10f45213106d09ce08d52dcb92'::bytea, 'active');
INSERT INTO notifications.in_app_template_versions (id, template_id, version_no, locale,
                                                    body_sha256, status)
VALUES ('396438bd-363e-441e-a901-b17498316e8f', '8de6659b-eccc-4952-88b3-4b4438e8e821', 1, 'en',
        '\xb55c95253dd23105ed471c5536fd02a6a60c42db2e76bdeca988f23727d3f2ef'::bytea, 'active'),
       ('b53cccea-5a35-44ce-8871-4939187a3961', '04325182-9af2-45f6-ab0d-1e74f429d0be', 1, 'en',
        '\x0dc204b7e61708c30e3ef5b0d4861325b5b1559e45f41ab8820d65e9084892f3'::bytea, 'active');
