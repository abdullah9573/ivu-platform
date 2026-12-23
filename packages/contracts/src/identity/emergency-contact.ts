import * as z from 'zod';

// The person's own emergency contact (Milestone 1 task 28; CMS-SIS-01
// "emergency contact with scoped access"; D14). It lives on the person's own
// record, encrypted under their key, and only the person reads and writes
// it here. It is the only profile field a person sets themself: the email
// comes from the identity provider and is never updated here (IDN-12), and
// the strict request schema refuses any other field.

/**
 * Text a person types: no control or format characters (a right-to-left
 * override could disguise the value), except the joiners some scripts need,
 * as for names at registration.
 */
function plainText(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .regex(/^(?:[^\p{Cc}\p{Cf}]|[\u200C\u200D])+$/u);
}

/** One person to call in an emergency. A third party's personal data (class `pii`). */
export const EmergencyContactSchema = z.strictObject({
  name: plainText(200),
  /** How they relate to the person, for example `parent` or `partner`. */
  relationship: plainText(60),
  /** A phone number as written: digits, spaces, `+`, `-`, `(`, `)`. */
  phone: z.string().regex(/^\+?[0-9][0-9 ()-]{5,31}$/),
});

/** The response of GET and PUT /v1/me/emergency-contact. */
export const OwnEmergencyContactSchema = z.strictObject({
  /** Null when none is kept. */
  emergencyContact: EmergencyContactSchema.nullable(),
  /** The row version to send with the next change (optimistic locking, D8). */
  rowVersion: z.number().int().min(1),
});

/** Body of PUT /v1/me/emergency-contact: set it, or clear it with null. */
export const SetEmergencyContactRequestSchema = z.strictObject({
  emergencyContact: EmergencyContactSchema.nullable(),
  rowVersion: z.number().int().min(1).max(2147483647),
});

export type EmergencyContact = z.infer<typeof EmergencyContactSchema>;
export type OwnEmergencyContact = z.infer<typeof OwnEmergencyContactSchema>;
export type SetEmergencyContactRequest = z.infer<typeof SetEmergencyContactRequestSchema>;
