import * as z from 'zod';

// Video on demand (Milestone 2 task 26; SRS LMS-CLASS-02). A member or staff
// member of the video's section asks for playback and gets signed URLs made
// for them alone that stop working at `expiresAt` (a few minutes); the
// video and every caption track are signed separately. A non-member gets
// 404, never a URL.

const UUID = z.uuid();

/** Path of GET /v1/videos/{videoId}/playback. */
export const VideoParamsSchema = z.strictObject({ videoId: UUID });

/** Signed, short-lived playback of one video with its caption tracks. */
export const VideoPlaybackSchema = z.strictObject({
  videoId: UUID,
  kind: z.enum(['recording', 'lesson']),
  title: z.string(),
  url: z.url(),
  expiresAt: z.iso.datetime(),
  captions: z.array(
    z.strictObject({
      language: z.string(),
      label: z.string(),
      url: z.url(),
    }),
  ),
});

/** Path of GET /v1/videos/{videoId}/playback. */
export type VideoParams = z.infer<typeof VideoParamsSchema>;
/** Signed, short-lived playback of one video. */
export type VideoPlayback = z.infer<typeof VideoPlaybackSchema>;
