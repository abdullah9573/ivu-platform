// The video-on-demand port (Milestone 2 task 26; SRS LMS-CLASS-02; AGENTS.md
// section 4 "every outside company sits behind one interface"; milestone 2
// stack table: Mux, approved, with a local fake until the cloud work). IVU
// keeps only the provider's references; every playback is a signed,
// short-lived URL made for one viewer, so a URL leaks nothing past its
// expiry and is never stored.

/** What a signed URL points at: a video or one of its caption tracks. */
export type VideoMediaKind = 'video' | 'caption';

/** A request for one signed, short-lived playback URL. */
export interface SignedPlaybackRequest {
  readonly kind: VideoMediaKind;
  /** The provider's reference of the video or caption track. */
  readonly providerRef: string;
  /** The person the URL is made for (bound into the signature). */
  readonly viewerId: string;
  /** When the URL stops working. */
  readonly expiresAt: Date;
}

/** A video-on-demand provider (Mux in wave 7; the local fake until then). */
export interface VideoProvider {
  /** The provider's name, as stored on classroom.videos.provider. */
  readonly name: 'local-fake' | 'mux';
  /**
   * Registers an uploaded source file with the provider and returns the
   * provider's reference; the video is processed asynchronously (task 31
   * and the content tasks call it).
   */
  ingest(input: { readonly sourceKey: string; readonly title: string }): Promise<string>;
  /** A signed URL for one viewer that the provider refuses after `expiresAt`. */
  signPlayback(request: SignedPlaybackRequest): Promise<string>;
}

/** The provider is not configured (`VIDEO_PROVIDER=none`): playback answers 503. */
export class VideoProviderUnavailableError extends Error {
  override readonly name = 'VideoProviderUnavailableError';

  constructor() {
    super('classroom.video_provider_unavailable');
  }
}
