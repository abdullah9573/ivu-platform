-- Videos on demand of a section (Milestone 2 task 26; SRS LMS-CLASS-02,
-- LMS-COURSE-06; data model 2.8; database design D2, D4; decision log
-- 2026-12-25, task 26).
--
-- The video file itself lives with the video provider (Mux in wave 7; the
-- local fake until then) behind the VideoProvider port; IVU keeps only the
-- provider's reference, never a playable URL. Playback is always a signed,
-- short-lived URL the API asks the provider for, per viewer.
--
-- - classroom.videos (kind C, the section wall of task 13): a recording or
--   a lesson video of one section, its provider reference and readiness,
--   and whether it is restricted (recordings always are).
-- - classroom.video_captions (kind C): caption tracks of a video, one per
--   language, also by provider reference.
-- Reads (app_api): the members and staff of the section now
-- (app.scope_sections), so a non-member finds nothing (404). Nobody writes
-- through app_api yet: recordings are released by task 31 and lesson videos
-- placed by the content tasks, each with its own definer.
--
-- migration-safety: allow GRANT -- reason: exact grants of the RLS manifest entries; app_api reads in the section scope, app_api_hq with all-tenant scope

CREATE TABLE classroom.videos (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  section_id uuid NOT NULL,
  kind text NOT NULL CONSTRAINT videos_kind_known CHECK (kind IN ('recording', 'lesson')),
  title text NOT NULL CONSTRAINT videos_title_length
    CHECK (pg_catalog.length(title) BETWEEN 1 AND 200),
  restricted boolean NOT NULL DEFAULT true,
  -- The provider that holds the file and its reference there.
  provider text NOT NULL CONSTRAINT videos_provider_known CHECK (provider IN ('local-fake', 'mux')),
  provider_ref text NOT NULL CONSTRAINT videos_provider_ref_format
    CHECK (provider_ref ~ '^[A-Za-z0-9_-]{1,128}$'),
  status text NOT NULL DEFAULT 'processing'
    CONSTRAINT videos_status_known CHECK (status IN ('processing', 'ready', 'failed')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT videos_recording_restricted CHECK (kind <> 'recording' OR restricted),
  CONSTRAINT videos_provider_ref_unique UNIQUE (provider, provider_ref)
);
COMMENT ON TABLE classroom.videos IS
  'Videos on demand of a section: recordings and lesson videos, by provider reference (task M2-26).';
COMMENT ON COLUMN classroom.videos.id IS 'class=internal';
COMMENT ON COLUMN classroom.videos.section_id IS 'class=internal';
COMMENT ON COLUMN classroom.videos.kind IS 'class=internal';
COMMENT ON COLUMN classroom.videos.title IS 'class=internal';
COMMENT ON COLUMN classroom.videos.restricted IS 'class=internal';
COMMENT ON COLUMN classroom.videos.provider IS 'class=internal';
COMMENT ON COLUMN classroom.videos.provider_ref IS 'class=confidential';
COMMENT ON COLUMN classroom.videos.status IS 'class=internal';
COMMENT ON COLUMN classroom.videos.created_at IS 'class=internal';
CREATE INDEX videos_section_idx ON classroom.videos (section_id, created_at, id);

CREATE TABLE classroom.video_captions (
  video_id uuid NOT NULL REFERENCES classroom.videos (id),
  -- The video's section, repeated for the section wall (set from the video).
  section_id uuid NOT NULL,
  language text NOT NULL CONSTRAINT video_captions_language_format
    CHECK (language ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  label text NOT NULL CONSTRAINT video_captions_label_length
    CHECK (pg_catalog.length(label) BETWEEN 1 AND 80),
  provider_ref text NOT NULL CONSTRAINT video_captions_provider_ref_format
    CHECK (provider_ref ~ '^[A-Za-z0-9_-]{1,128}$'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (video_id, language)
);
COMMENT ON TABLE classroom.video_captions IS
  'Caption tracks of a section video, one per language, by provider reference (task M2-26).';
COMMENT ON COLUMN classroom.video_captions.video_id IS 'class=internal';
COMMENT ON COLUMN classroom.video_captions.section_id IS 'class=internal';
COMMENT ON COLUMN classroom.video_captions.language IS 'class=internal';
COMMENT ON COLUMN classroom.video_captions.label IS 'class=internal';
COMMENT ON COLUMN classroom.video_captions.provider_ref IS 'class=confidential';
COMMENT ON COLUMN classroom.video_captions.created_at IS 'class=internal';
CREATE INDEX video_captions_section_idx ON classroom.video_captions (section_id, video_id);

-- A caption track belongs to its video's section.
CREATE FUNCTION classroom.guard_video_caption() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  SELECT v.section_id INTO NEW.section_id FROM classroom.videos v WHERE v.id = NEW.video_id;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION classroom.guard_video_caption() IS
  'Sets a caption track''s section from its video (task M2-26).';
REVOKE ALL ON FUNCTION classroom.guard_video_caption() FROM PUBLIC;
CREATE TRIGGER guard_section BEFORE INSERT ON classroom.video_captions
  FOR EACH ROW EXECUTE FUNCTION classroom.guard_video_caption();

ALTER TABLE classroom.videos ENABLE ROW LEVEL SECURITY;
ALTER TABLE classroom.videos FORCE ROW LEVEL SECURITY;
CREATE POLICY section_select ON classroom.videos FOR SELECT TO app_api
  USING (section_id = ANY ((SELECT pg_catalog.array_agg(s.section_id)
                              FROM app.scope_sections s)::uuid[]));
CREATE POLICY hq_select ON classroom.videos FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
ALTER TABLE classroom.video_captions ENABLE ROW LEVEL SECURITY;
ALTER TABLE classroom.video_captions FORCE ROW LEVEL SECURITY;
CREATE POLICY section_select ON classroom.video_captions FOR SELECT TO app_api
  USING (section_id = ANY ((SELECT pg_catalog.array_agg(s.section_id)
                              FROM app.scope_sections s)::uuid[]));
CREATE POLICY hq_select ON classroom.video_captions FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));

GRANT SELECT ON classroom.videos, classroom.video_captions TO app_api, app_api_hq;
