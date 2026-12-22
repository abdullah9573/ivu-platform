/**
 * The admissions enquiry of the public site (task 39 screen; the route is task 33's
 * `POST /v1/inquiries`). The route only creates an inquiry lead, caps field lengths and the number
 * of fields, records consent and takes the handling tenant from the server-side catalog entry,
 * never from this body (task 33; Decisions 17).
 *
 * TODO(M1-33): replace these proposed shapes with the task 33 contract from `@ivu/contracts`
 * (expected to add the consent notice version and the CAPTCHA token of task 12).
 */

/** Longest name the form sends, as the lead contract's name limit (task 23). */
export const INQUIRY_NAME_MAX = 100;
/** Longest question the form sends. */
export const INQUIRY_MESSAGE_MAX = 1000;

/** Body of the proposed `POST /v1/inquiries`. */
export interface InquiryRequest {
  /** The catalog entry the question is about; the server finds the handling tenant from it. */
  catalogEntryId: string;
  givenName: string;
  familyName: string;
  email: string;
  /** E.164, for example `+10000000000`; left out when not given. */
  phone?: string;
  message: string;
  /** The person agreed to be contacted about this programme. */
  consentGiven: boolean;
}

/** Answer of the proposed `POST /v1/inquiries`: a reference to quote, nothing else. */
export interface InquiryReceipt {
  reference: string;
}
