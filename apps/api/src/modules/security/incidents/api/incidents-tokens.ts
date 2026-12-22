// Injection tokens of the incident routes (Milestone 1 task 48).

/** The app_audit_reader clients (DatabaseClients), or null without the login. */
export const AUDIT_READER_DATABASE = Symbol('AUDIT_READER_DATABASE');

/** The clock of the incident routes: `() => Date`. */
export const SECURITY_CLOCK = Symbol('SECURITY_CLOCK');
