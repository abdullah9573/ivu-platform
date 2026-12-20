import * as z from 'zod';

// Self-service identity routes (Milestone 1 task 2; threat model IDN-3,
// IDN-12; decision log 2026-12-19 and 2026-12-20). Two routes a person
// calls for themselves:
//
// - POST /v1/registrations: a person signed in through the applicant client
//   (`ivu-applicant`) creates their own person record. The email comes only
//   from the access token's verified claims, never from this body: the
//   schema is strict, so a body with an `email` (or any other extra field) is
//   refused with 400 and can never reach the record.
// - POST /v1/invitations/accept: the signed-in person accepts a staff
//   invitation. The one-time token travels only in this body, never in a URL
//   (IDN-12). An invalid, expired or used token and a token held by another
//   person get the same answer: 404 `identity.invitation_invalid`.

/**
 * A person's name part: 1 to 100 characters without control or invisible
 * format characters (Unicode Cc and Cf), except the zero-width non-joiner and
 * joiner that Persian, Urdu and Indic spellings need (as tenant names, task
 * 14 review N2).
 */
const PERSON_NAME = z
  .string()
  .min(1)
  .max(100)
  .regex(/^(?:[^\p{Cc}\p{Cf}]|[\u200C\u200D])+$/u);

/** Body of POST /v1/registrations: names only, never an email (IDN-3). */
export const RegisterPersonRequestSchema = z.strictObject({
  givenName: PERSON_NAME,
  familyName: PERSON_NAME,
});

/**
 * Response of POST /v1/registrations (201). A repeated call by the same
 * signed-in identity answers with the same person and creates nothing; it
 * never changes the names stored by the first call.
 */
export const RegisteredPersonSchema = z.strictObject({
  personId: z.uuid(),
});

/**
 * Body of POST /v1/invitations/accept. The token's exact form is checked by
 * the server, so a malformed token gets the same 404 as any invalid one.
 */
export const AcceptInvitationRequestSchema = z.strictObject({
  token: z.string().min(1).max(200),
});

/** Response of POST /v1/invitations/accept (201): the new staff membership. */
export const AcceptedInvitationSchema = z.strictObject({
  membershipId: z.uuid(),
  tenantId: z.uuid(),
});

/** Body of POST /v1/registrations. */
export type RegisterPersonRequest = z.infer<typeof RegisterPersonRequestSchema>;
/** Response of POST /v1/registrations. */
export type RegisteredPerson = z.infer<typeof RegisteredPersonSchema>;
/** Body of POST /v1/invitations/accept. */
export type AcceptInvitationRequest = z.infer<typeof AcceptInvitationRequestSchema>;
/** Response of POST /v1/invitations/accept. */
export type AcceptedInvitation = z.infer<typeof AcceptedInvitationSchema>;
