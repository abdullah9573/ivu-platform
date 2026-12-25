import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { VideoPlayback } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { withTransactionContext, type Database } from '../../../../platform/index.js';
import type { VideoProvider } from '../domain/video-provider.js';

// Signed playback of a section video (Milestone 2 task 26; SRS
// LMS-CLASS-02). The read runs in the caller's own context, so the section
// wall of classroom.videos (app.scope_sections: the members and staff of
// the section now) decides who sees the video: anyone else gets 404, never
// a URL. Every URL, the video's and each caption track's, is signed for
// this caller alone and expires after the configured time (a few minutes);
// nothing playable is stored. Holds and arrears never block it (FINF-07):
// only section membership counts.

/** Who asks and when. */
export interface PlaybackViewer {
  readonly personId: string;
  readonly now: Date;
}

interface VideoRow extends Record<string, unknown> {
  id: string;
  kind: VideoPlayback['kind'];
  title: string;
  provider: string;
  provider_ref: string;
  status: string;
}

interface CaptionRow extends Record<string, unknown> {
  language: string;
  label: string;
  provider_ref: string;
}

async function readVideo(
  db: Database,
  personId: string,
  videoId: string,
): Promise<{ video: VideoRow; captions: CaptionRow[] } | undefined> {
  return withTransactionContext(db, { tenantIds: [], personId, scopeAll: false }, async (tx) => {
    const video = await tx.execute<VideoRow>(
      sql`SELECT v.id::text, v.kind, v.title, v.provider, v.provider_ref, v.status
            FROM classroom.videos v WHERE v.id = ${videoId}::uuid`,
    );
    const row = video.rows[0];
    if (row === undefined) return undefined;
    const captions = await tx.execute<CaptionRow>(
      sql`SELECT c.language, c.label, c.provider_ref FROM classroom.video_captions c
           WHERE c.video_id = ${videoId}::uuid ORDER BY c.language`,
    );
    return { video: row, captions: captions.rows };
  });
}

/**
 * Signed playback of one video for a member or staff member of its section:
 * 404 for anyone else or an unknown video, 409 while the video is not ready,
 * 503 without a configured provider (or one that does not hold the video).
 */
export async function issueVideoPlayback(
  db: Database,
  provider: VideoProvider | null,
  ttlSeconds: number,
  viewer: PlaybackViewer,
  videoId: string,
): Promise<VideoPlayback> {
  const found = await readVideo(db, viewer.personId, videoId);
  if (found === undefined) throw new NotFoundException();
  const { video, captions } = found;
  if (provider === null || provider.name !== video.provider) {
    throw new ServiceUnavailableException({ code: 'classroom.video_provider_unavailable' });
  }
  if (video.status !== 'ready') {
    throw new ConflictException({ code: 'classroom.video_not_ready' });
  }
  const expiresAt = new Date(viewer.now.getTime() + ttlSeconds * 1000);
  const sign = (kind: 'video' | 'caption', providerRef: string) =>
    provider.signPlayback({ kind, providerRef, viewerId: viewer.personId, expiresAt });
  return {
    videoId: video.id,
    kind: video.kind,
    title: video.title,
    url: await sign('video', video.provider_ref),
    expiresAt: expiresAt.toISOString(),
    captions: await Promise.all(
      captions.map(async (caption) => ({
        language: caption.language,
        label: caption.label,
        url: await sign('caption', caption.provider_ref),
      })),
    ),
  };
}
