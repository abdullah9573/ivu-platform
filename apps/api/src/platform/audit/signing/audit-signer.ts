// The signing port for audit seals (database design D12, threat model AUD-3).
// In AWS the signer is an asymmetric KMS key in the security/log account that
// database administrators cannot use (decision log 2026-12-17, Q-5; Milestone
// 1, task 15). Until then a local fake signs (local-fake-signer.ts). The
// sealer only ever sees this interface.

export interface AuditSigner {
  /** Stored on each seal (`seals.kms_key_id`); the verifier looks the key up by it. */
  readonly keyId: string;
  /** Stored on each seal (`seals.signature_algorithm`). */
  readonly algorithm: string;
  /** Signs the 32-byte seal hash. */
  sign(message: Uint8Array): Promise<Uint8Array>;
}

export interface AuditSignatureVerifier {
  /** False for an unknown key, a wrong algorithm or a bad signature; never throws for those. */
  verify(keyId: string, message: Uint8Array, signature: Uint8Array): Promise<boolean>;
}
