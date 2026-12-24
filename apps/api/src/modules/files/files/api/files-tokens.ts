/** Injection token of the files module's ObjectStorage (S3, or a test's storage). */
export const FILE_OBJECT_STORAGE = Symbol('FILE_OBJECT_STORAGE');

/** Injection token of the client IDs applicants sign in through (Decisions 13; task 19). */
export const FILE_APPLICANT_CLIENT_IDS = Symbol('FILE_APPLICANT_CLIENT_IDS');

/**
 * Injection token of whether this process takes sensitive uploads (the
 * applicant's identity document, Milestone 1 task 24): development and test
 * only until the sensitive KMS key is signed into the upload policy
 * (TODO(M1-14)).
 */
export const FILE_SENSITIVE_UPLOADS = Symbol('FILE_SENSITIVE_UPLOADS');
