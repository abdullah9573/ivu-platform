// Public entry point of the classroom module (Milestone 2 task 16; data
// model 2.8): the worker's job set that keeps the classroom projections of
// the campus record (offerings, section rosters) in line with the SRS §19
// events, and the video-on-demand routes with their provider port (task
// 26). Other code imports it only through this file (ADR-009).
export { ClassroomModule } from './classroom.module.js';
export type { ClassroomModuleOptions } from './classroom.module.js';
export { issueVideoPlayback } from './video/application/playback.js';
export type { PlaybackViewer } from './video/application/playback.js';
export type { VideoProvider, SignedPlaybackRequest } from './video/domain/video-provider.js';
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
