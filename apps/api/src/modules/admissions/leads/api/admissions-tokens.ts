/** Injection token of the admissions module's personal-data key store (the app's). */
export const ADMISSIONS_KEY_STORE = Symbol('ADMISSIONS_KEY_STORE');
/** Injection token of the admissions module's alert sink (create-then-check, PG-12). */
export const ADMISSIONS_ALERT_SINK = Symbol('ADMISSIONS_ALERT_SINK');
/** Injection token of the client IDs applicants sign in through (Decisions 13; task 24). */
export const ADMISSIONS_APPLICANT_CLIENT_IDS = Symbol('ADMISSIONS_APPLICANT_CLIENT_IDS');
/** Injection token of the file storage the staff document downloads presign from (task 26). */
export const ADMISSIONS_FILE_STORAGE = Symbol('ADMISSIONS_FILE_STORAGE');
/** Whether staff document downloads are served (TODO(M1-12): nosniff first). */
export const ADMISSIONS_STAFF_DOWNLOADS = Symbol('ADMISSIONS_STAFF_DOWNLOADS');
/** Whether the public website inquiry route is open (PUBLIC_INQUIRIES_ENABLED; TODO(M1-12)). */
export const ADMISSIONS_PUBLIC_INQUIRIES = Symbol('ADMISSIONS_PUBLIC_INQUIRIES');
