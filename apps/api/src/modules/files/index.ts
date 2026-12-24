// Public entry point of the files module (data model 2.2 `files`;
// Milestone 1 task 6): uploads through presigned S3 POSTs, the worker's
// checks (size, SHA-256, malware scan through the MalwareScanner port,
// magic bytes) and checked downloads. Other code imports it only through
// this file (ADR-009).
export { FilesModule } from './files.module.js';
export type { FilesModuleOptions } from './files.module.js';
export {
  FILE_JOB_ATTEMPTS,
  FILES_QUEUE,
  fileJobSet,
  fileSubscriptions,
  workerFileJobs,
} from './file-jobs.js';
export type { FileJobOptions } from './file-jobs.js';
export {
  S3ObjectStorage,
  createFilesS3Client,
} from './storage/infrastructure/s3-object-storage.js';
export type { S3ObjectStorageOptions } from './storage/infrastructure/s3-object-storage.js';
export type { ObjectStorage, ObjectWriter } from './storage/domain/object-storage.js';
// Files the server generates itself (Milestone 1 task 58).
export { storeGeneratedFile } from './files/application/generated-files.js';
export type { GeneratedFileInput } from './files/application/generated-files.js';
export type { MalwareScanner, ScanVerdict } from './scanning/domain/malware-scanner.js';
export {
  FILE_VERIFICATION_JOB,
  FileVerificationJob,
} from './files/application/file-verification-job.js';
export { fileObjectKey } from './files/domain/object-key.js';
export {
  EICAR_TEST_STRING,
  LocalFakeMalwareScanner,
} from './scanning/infrastructure/local-fake-malware-scanner.js';
export {
  SELF_UPLOADS_PER_30_DAYS,
  SELF_UPLOADS_PER_DAY,
  completeSelfUpload,
  createSelfUpload,
} from './files/application/self-file-uploads.js';
export {
  readFileFacts,
  // Checked bytes of an available file for its module (Milestone 1 task 32).
  FileContentError,
  readAvailableFileContent,
} from './files/application/file-content.js';
export {
  // Uploads of a module's own purpose through the module's routes (task 32).
  completeUpload,
  createUpload,
  readFileRecord,
} from './files/application/file-uploads.js';
// The reviewer read rule: an approver downloads a case's evidence (task 6b).
export {
  REVIEWER_DOWNLOAD_ACTION,
  REVIEW_CASE_TYPES,
  issueReviewerDownload,
} from './files/application/reviewer-reads.js';
export type { ReviewCase, ReviewCaseType } from './files/application/reviewer-reads.js';
export type {
  CompletedUpload,
  CreatedUpload,
  FileCaller,
} from './files/application/file-access.js';
export type {
  AvailableFileContent,
  FileContentRefusal,
  FileFacts,
} from './files/application/file-content.js';
export type { SelfFileCaller } from './files/application/self-file-uploads.js';
