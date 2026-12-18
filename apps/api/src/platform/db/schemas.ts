// Database schemas (database design D9). One schema per module; `app` (context
// functions and views) and `ref` (global reference data) are shared and owned
// by platform/ (ADR-009).

/** Module schemas and the module that owns each one. */
export const MODULE_OF_SCHEMA: Readonly<Record<string, string>> = {
  core: 'core',
  privacy: 'privacy',
  franchise: 'franchise',
  curriculum: 'curriculum',
  admissions: 'admissions',
  sis: 'sis',
  classroom: 'classroom',
  assessment: 'assessment',
  assessment_secure: 'assessment',
  ai: 'ai',
  finance: 'finance',
  credentials: 'credentials',
  compliance: 'compliance',
  services: 'services',
  notifications: 'notifications',
  integrations: 'integrations',
  audit: 'audit',
  // Each `sensitive` table belongs to one module (D15). Until a table-level
  // map exists, the schema counts as its own module, which is the strict choice.
  sensitive: 'sensitive',
};

/** Shared schemas any module may read: no module boundary applies. */
export const SHARED_SCHEMAS: readonly string[] = ['app', 'ref'];

/** Schemas whose tables, views and functions the database checks cover. */
export const MANAGED_SCHEMAS: readonly string[] = [
  ...Object.keys(MODULE_OF_SCHEMA),
  ...SHARED_SCHEMAS,
];
