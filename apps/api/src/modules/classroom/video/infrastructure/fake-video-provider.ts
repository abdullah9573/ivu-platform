import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { SignedPlaybackRequest, VideoProvider } from '../domain/video-provider.js';

// The local video provider (Milestone 2 task 26): development and test only
// (config refuses `local-fake` in production). It serves local files through
// URLs signed with HMAC-SHA256 over the media kind, reference, viewer and
// expiry, as Mux signs its playback tokens; verify() is what the local file
// server (and the tests) use to refuse an expired or altered URL.

/** Where the fake's signed URLs point (the local video file server). */
export const FAKE_VIDEO_BASE_URL = 'http://localhost:4100/fake-video';

/** Why the fake refuses a URL, or `valid`. */
export type FakePlaybackCheck = 'valid' | 'expired' | 'invalid';

/** The fake provider: signs and checks local playback URLs. */
export class FakeVideoProvider implements VideoProvider {
  readonly name = 'local-fake' as const;

  private readonly secret: string;

  constructor(options: { readonly nodeEnv: string; readonly secret: string }) {
    // Refused outside development and test here too, as the config does.
    if (options.nodeEnv !== 'development' && options.nodeEnv !== 'test') {
      throw new Error('the fake video provider runs in development and test only');
    }
    this.secret = options.secret;
  }

  ingest(): Promise<string> {
    return Promise.resolve(`fake_${randomUUID().replaceAll('-', '')}`);
  }

  signPlayback(request: SignedPlaybackRequest): Promise<string> {
    const exp = Math.floor(request.expiresAt.getTime() / 1000);
    const sig = this.signature(request.kind, request.providerRef, request.viewerId, exp);
    const url = new URL(`${FAKE_VIDEO_BASE_URL}/${request.kind}/${request.providerRef}`);
    url.searchParams.set('viewer', request.viewerId);
    url.searchParams.set('exp', String(exp));
    url.searchParams.set('sig', sig);
    return Promise.resolve(url.toString());
  }

  /** Checks a signed URL at `now`: its signature first, then its expiry. */
  verify(signed: string, now: Date): FakePlaybackCheck {
    let url: URL;
    try {
      url = new URL(signed);
    } catch {
      return 'invalid';
    }
    const match = /^\/fake-video\/(video|caption)\/([A-Za-z0-9_-]{1,128})$/.exec(url.pathname);
    const viewer = url.searchParams.get('viewer');
    const exp = Number(url.searchParams.get('exp'));
    const sig = url.searchParams.get('sig') ?? '';
    if (match === null || viewer === null || !Number.isInteger(exp)) return 'invalid';
    const expected = Buffer.from(this.signature(match[1]!, match[2]!, viewer, exp), 'hex');
    const given = Buffer.from(sig, 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'invalid';
    return now.getTime() >= exp * 1000 ? 'expired' : 'valid';
  }

  private signature(kind: string, ref: string, viewer: string, exp: number): string {
    return createHmac('sha256', this.secret)
      .update(`${kind}\n${ref}\n${viewer}\n${exp}`)
      .digest('hex');
  }
}
