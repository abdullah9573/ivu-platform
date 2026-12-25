// Injection tokens of the video routes (Milestone 2 task 26).

/** The configured VideoProvider, or null when `VIDEO_PROVIDER=none`. */
export const VIDEO_PROVIDER = Symbol('VIDEO_PROVIDER');
/** How long a signed playback URL lives, in seconds. */
export const VIDEO_PLAYBACK_TTL_SECONDS = Symbol('VIDEO_PLAYBACK_TTL_SECONDS');
/** The clock of the video routes (tests set it). */
export const VIDEO_CLOCK = Symbol('VIDEO_CLOCK');
