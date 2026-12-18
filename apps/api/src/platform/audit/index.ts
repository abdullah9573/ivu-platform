// Public entry point of platform/audit (database design D12, ADR-009): the
// writer every module and platform/authz use inside their transactions, and
// the sealer and verifier that the worker (task 10) schedules. Fakes (signer,
// key store, anchor) are exported only from ./testing/.
export {
  writeAuditEvent,
  auditEventRow,
  AuditEventError,
  AUDIT_EVENT_INSERT_COLUMNS,
} from './writer/audit-writer.js';
export type {
  AuditEventInput,
  AuditCategory,
  AuditDetails,
  AuditWriterOptions,
  AuditEventErrorCode,
} from './writer/audit-writer.js';
export {
  isEnvelope,
  CiphertextError,
  DETAILS_KEY_ID,
  CONTEXT_KEY_ID,
} from './encryption/envelope.js';
export type { Ciphertext, AuditKeyStore } from './encryption/envelope.js';
export { anchorHeadMessage } from './anchoring/audit-anchor.js';
export type { AuditAnchor, AnchoredHead } from './anchoring/audit-anchor.js';
export { AUDIT_DETAIL_SCHEMAS, DetailSchemaError } from './writer/detail-schemas.js';
export type {
  AuditDetailSchema,
  PlainDetails,
  DetailSchemaErrorCode,
} from './writer/detail-schemas.js';
export { AuditSealer, SEALER_LOCK, defaultAuditAlert } from './sealing/sealer.js';
export type { AuditSealerOptions, AuditAlert, SealRunResult } from './sealing/sealer.js';
export { AuditVerifier } from './sealing/verifier.js';
export type {
  AuditVerifierOptions,
  VerificationFinding,
  VerificationResult,
} from './sealing/verifier.js';
export type { AuditSigner, AuditSignatureVerifier } from './signing/audit-signer.js';
