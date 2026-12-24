// Public entry point of the compliance module (Milestone 1 task 16): the
// enrollment gate that every sale and enrollment path calls (REG-01,
// REG-02, HEF-01). Other code imports it only through this file (ADR-009).
export {
  assertContinuingStudy,
  assertEnrollmentAllowed,
  checkEnrollmentGate,
  previewEnrollmentGate,
  readAuthorizationRecognition,
} from './enrollment-gate/application/enrollment-gate.js';
export type {
  AuthorizationRecognition,
  ContinuingStudyRequest,
  EnrollmentGateCaller,
  EnrollmentGateOptions,
} from './enrollment-gate/application/enrollment-gate.js';
export {
  DELIVERY_MODES,
  ENROLLMENT_REFUSAL_CODES,
  EnrollmentRefusedError,
  LOCATION_TYPES,
  isWellFormedRequest,
} from './enrollment-gate/domain/enrollment-gate.js';
export type {
  DeliveryMode,
  EnrollmentActivity,
  EnrollmentGateDecision,
  EnrollmentGateRequest,
  EnrollmentRefusalCode,
  LocationType,
} from './enrollment-gate/domain/enrollment-gate.js';
