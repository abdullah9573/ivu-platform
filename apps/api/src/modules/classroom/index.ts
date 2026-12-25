// Public entry point of the classroom module (Milestone 2 task 16; data
// model 2.8): the worker's job set that keeps the classroom projections of
// the campus record (offerings, section rosters) in line with the SRS §19
// events, and the video-on-demand port with its fake and the signing step
// that later tasks call after their own access decision (task 26). Other
// code imports it only through this file (ADR-009).
export { signVideoPlayback } from './video/application/signed-playback.js';
export type { PlayableVideo, SignedVideoPlayback } from './video/application/signed-playback.js';
export type {
  IngestedVideo,
  SignedPlaybackRequest,
  VideoProvider,
} from './video/domain/video-provider.js';
export { FakeVideoProvider } from './video/infrastructure/fake-video-provider.js';
export { createVideoProvider } from './video/infrastructure/video-provider-factory.js';
export { classroomJobSet, classroomSubscriptions, CLASSROOM_QUEUE } from './classroom-jobs.js';
export {
  applyOfferingState,
  applyRosterState,
  OFFERING_SYNC_JOB,
  ROSTER_SYNC_JOB,
} from './rosters/application/roster-jobs.js';
export type { ProjectionOutcome } from './rosters/application/roster-jobs.js';
