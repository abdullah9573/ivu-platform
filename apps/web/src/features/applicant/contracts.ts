/**
 * The shapes of the applicant journey's API calls (milestone 1 task 40).
 *
 * The web app builds without the contracts package's output, so it keeps typed copies (as
 * `features/auth/identity.ts` does for `GET /v1/me`). Where a contract exists it is copied word for
 * word; the rest is shaped by `docs/architecture/03-data-model.md` section 2.6 (`admissions`) and
 * section 2.2 (`core.files`) until the backend task that owns it defines it.
 */

/**
 * Body of `POST /v1/registrations` (task 2, `packages/contracts/src/identity/self-service.ts`):
 * names only. The email comes only from the verified sign-in token, never from this body (IDN-3).
 */
export interface RegisterPersonRequest {
  givenName: string;
  familyName: string;
}

/** Response of `POST /v1/registrations`: a repeat by the same identity answers the same person. */
export interface RegisteredPerson {
  personId: string;
}

// Copied from the merged file contract of task 6 (`packages/contracts/src/files/files.ts`;
// `contracts.test.ts` keeps the copy in step), purpose `admissions.evidence`, which holds academic
// evidence only. The applicant self routes that carry it (with `kind` and `fileName`) are task 24's.

/** The types an applicant may upload; the server checks the real bytes against the declared one. */
export const DOCUMENT_TYPES = ['application/pdf', 'image/png', 'image/jpeg'] as const;
/** A declared file type. */
export type DocumentContentType = (typeof DOCUMENT_TYPES)[number];
/** Where a file is in its checks; only `available` files can be used. */
export type FileStatus = 'awaiting_upload' | 'uploaded' | 'available' | 'rejected';
/** The malware scan result; `pending` and `error` are never usable (fail closed). */
export type FileScanStatus = 'pending' | 'clean' | 'infected' | 'error';
/** Why a file was rejected. */
export type FileRejectionReason =
  | 'object_missing'
  | 'size_mismatch'
  | 'checksum_mismatch'
  | 'infected'
  | 'scan_failed'
  | 'type_mismatch';

/**
 * A presigned S3 POST: a `multipart/form-data` POST to `url` with every field of `fields` and then
 * the bytes as the last field, `file`. The signed policy fixes the bucket, key, type and length.
 */
export interface PresignedUpload {
  method: 'POST';
  url: string;
  fields: Record<string, string>;
  expiresAt: string;
}

// TODO(M1-40): switch to contract when task 24 lands. Shaped by data model 2.6 `applications` and
// `application_documents`, `privacy.consent_events`, and the task 24 row.

/** Status of an application (data model 2.6 `applications.status`). */
export type ApplicationStatus =
  | 'draft'
  | 'submitted'
  | 'under_review'
  | 'waitlisted'
  | 'offer_made'
  | 'accepted'
  /** The applicant declined the offer: final; a later intake needs a new application. */
  | 'declined'
  | 'rejected'
  | 'withdrawn';

/** What a document is (data model 2.6 `application_documents.kind`). */
export type DocumentKind = 'id' | 'transcript' | 'english_test' | 'other';

/** One uploaded document of an application, with its file's check state. No bytes, key or bucket. */
export interface ApplicationDocument {
  id: string;
  kind: DocumentKind;
  /**
   * The name the applicant chose, shown back only to them; on the real application read, which
   * keeps no file name, the label of the document's kind.
   */
  fileName: string;
  /** Where the answer carries it (the real application read does not). */
  contentType?: DocumentContentType;
  /** Where the answer carries it (the real application read does not). */
  sizeBytes?: number;
  status: FileStatus;
  scanStatus: FileScanStatus;
  rejectionReason: FileRejectionReason | null;
}

/** The accessible alternative to uploading (CMS-ADM-02; task 26): an officer checks by video or post. */
export type AlternativeVerification = 'video_call' | 'post';

/** The draft answers. Self scope may change only these and the intake (data model 2.6). */
export interface FormAnswers {
  /** ISO 3166-1 alpha-2 code of the country the applicant lives in. */
  countryOfResidence: string;
  /** `YYYY-MM-DD`. */
  birthDate: string;
  highestQualification: string;
  /** Set when the applicant cannot upload and asks for another way to verify. */
  alternativeVerification: AlternativeVerification | null;
}

/** The consent the applicant gave to one notice version (`privacy.consent_events`). */
export interface ApplicationConsent {
  noticeVersionId: string;
  givenAt: string;
}

/** Commands the server lets this applicant run on this application now. Screens never decide. */
export type ApplicationAction = 'edit' | 'submit' | 'reply_to_offer' | 'appeal';

/** A decision appeal (data model 2.6 `decision_appeals`). */
export interface DecisionAppeal {
  id: string;
  status: 'submitted' | 'under_review' | 'upheld' | 'rejected';
  submittedAt: string;
  /** The reason of the appeal outcome, in words for the applicant; null until decided (CMS-ADM-04). */
  outcomeReason: string | null;
}

/** The reason of a decision on an application, as the applicant may read it (CMS-ADM-04). */
export interface DecisionReason {
  /** A fixed reason code, for example `entry_requirements_not_met`. */
  reasonCode: string;
  /** The reason in words for the applicant. */
  reason: string;
}

/** One step of the application's history, as the applicant may see it. */
export interface ApplicationEvent {
  status: ApplicationStatus | 'appeal_submitted' | 'appeal_decided';
  at: string;
}

/** An application of the signed-in applicant. */
export interface Application {
  id: string;
  /** Made by the server at submission (task 24); null while a draft. */
  applicationNumber: string | null;
  /**
   * The public catalog entry the application was started from (task 39): it names the intake and
   * the market, so the server finds the handling franchise from it, never from the client, as
   * leads do (task 23). TODO(M1-24): confirm in the task 24 contract.
   */
  catalogEntryId: string;
  programmeId: string;
  programmeTitle: string;
  intakeId: string;
  /** The intake's name; empty once the catalog entry is no longer published. */
  intakeLabel: string;
  status: ApplicationStatus;
  formAnswers: FormAnswers;
  documents: ApplicationDocument[];
  consent: ApplicationConsent | null;
  /** Optimistic concurrency: a save with an older value answers 409. */
  rowVersion: number;
  submittedAt: string | null;
  history: ApplicationEvent[];
  /** The reason of a refusal or waitlisting; null while there is no such decision. */
  decision: DecisionReason | null;
  appeal: DecisionAppeal | null;
  allowedActions: ApplicationAction[];
}

/** Body of the draft save: only the self-scope fields (data model 2.6). */
export interface SaveDraftRequest {
  formAnswers: FormAnswers;
  rowVersion: number;
}

/** Body that asks for an upload of one document. */
export interface StartDocumentUploadRequest {
  kind: DocumentKind;
  /** Shown back only to the applicant; the stored object key never uses it. */
  fileName: string;
  contentType: DocumentContentType;
  sizeBytes: number;
  /** SHA-256 of the bytes, lower-case hex. */
  sha256: string;
}

/** Answer to an upload request: the document record and where to send the bytes. */
export interface DocumentUpload {
  document: ApplicationDocument;
  upload: PresignedUpload;
}

/** The privacy notice the applicant consents to (`privacy.notice_versions`). */
export interface ConsentNotice {
  noticeVersionId: string;
  title: string;
  /** Plain-language paragraphs of the notice version. */
  paragraphs: string[];
}

// TODO(M1-40): switch to contract when task 27 lands. Shaped by data model 2.6 `offers` and
// `offer_conditions` and the task 27 row: only staff waitlist, so the applicant can only accept or
// decline.

/** An offer's status (data model 2.6 `offers.status`). */
export type OfferStatus = 'issued' | 'accepted' | 'declined' | 'expired' | 'withdrawn';

/** One condition of a conditional offer. */
export interface OfferCondition {
  code: string;
  description: string;
  status: 'pending' | 'met' | 'waived' | 'failed';
}

/** An offer made to the signed-in applicant. */
export interface Offer {
  id: string;
  applicationId: string;
  applicationNumber: string;
  programmeTitle: string;
  /** The intake's name; empty once the catalog entry is no longer published. */
  intakeLabel: string;
  kind: 'conditional' | 'unconditional';
  status: OfferStatus;
  expiresAt: string;
  conditions: OfferCondition[];
  /** What the applicant may do now: never `waitlist` (Decisions 17). */
  allowedActions: ('accept' | 'decline')[];
}

/** Body of a decision appeal: the applicant's grounds. */
export interface AppealRequest {
  grounds: string;
}
