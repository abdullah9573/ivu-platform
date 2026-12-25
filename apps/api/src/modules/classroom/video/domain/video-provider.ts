// The video-on-demand port (Milestone 2 task 26; SRS LMS-CLASS-02; AGENTS.md
// section 4 "every outside company sits behind one interface"; milestone 2
// stack table: Mux, approved, with a local fake until the cloud work).
//
// A provider holds two references per video (security review of task 26):
// the asset reference, which manages the file (confidential: never shown,
// never put in a URL), and the playback reference, which only plays it once
// signed. Callers keep both (the recording and content tables of tasks 25
// and 31) and give the provider only the playback reference to sign. Every
// playback is a signed, short-lived URL made for one allowed viewer; anyone
// holding it can play it until it expires, so the caller's access decision
// and the short lifetime are the control; nothing playable is stored.

/** What a signed URL points at: a video or one of its caption tracks. */
export type VideoMediaKind = 'video' | 'caption';

/** A request for one signed, short-lived playback URL. */
export interface SignedPlaybackRequest {
  readonly kind: VideoMediaKind;
  /** The provider's playback reference of the video or caption track. */
  readonly playbackRef: string;
  /** The person the URL is made for (signed, for tracing; not an access check). */
  readonly viewerId: string;
  /** When the URL stops working. */
  readonly expiresAt: Date;
}

/** The provider's references of an ingested video. */
export interface IngestedVideo {
  /** Manages the file at the provider; confidential, never in a URL. */
  readonly assetRef: string;
  /** Plays the file once signed; safe to sign for a viewer. */
  readonly playbackRef: string;
}

/** A video-on-demand provider (Mux in wave 7; the local fake until then). */
export interface VideoProvider {
  /** The provider's name, as the callers store it with the references. */
  readonly name: 'local-fake' | 'mux';
  /**
   * Registers an uploaded source file with the provider; the video is
   * processed asynchronously (tasks 25 and 31 call it).
   */
  ingest(input: { readonly sourceKey: string; readonly title: string }): Promise<IngestedVideo>;
  /** A signed URL for one viewer that the provider refuses after `expiresAt`. */
  signPlayback(request: SignedPlaybackRequest): Promise<string>;
}
