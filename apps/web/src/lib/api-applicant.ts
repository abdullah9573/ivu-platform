/**
 * The applicant's own applications and offers on the real self routes (screen plan FE-3; CMS-ADM-02
 * to CMS-ADM-04). The person comes from the token and no tenant travels (Decisions 17). Answers are
 * typed by `@ivu/contracts` and mapped onto the pages' views in `features/applicant/adapters.ts`.
 */
import type {
  Application,
  ApplicantOffersView,
  ApplicationPage,
  ApplicationPrivacyNotice,
  FileRecord,
  FileUpload,
  PublicCatalogEntryDetail,
  PublicPrivacyNotice,
} from '@ivu/contracts';
import { applicationOf, offerOf } from '@/features/applicant/adapters';
import type * as ap from '@/features/applicant/contracts';
import type { PilotHttpHelpers } from './api-pilot';
import { ApiError } from './errors';

interface ApplicantHelpers extends Pick<PilotHttpHelpers, 'http' | 'post' | 'patch' | 'recordId'> {
  /** A catalog entry from the public catalog, or null when it is no longer published. */
  catalogEntry: (id: string) => Promise<PublicCatalogEntryDetail | null>;
  /** A DELETE with an idempotency key. */
  del: <T>(path: string, key: string) => Promise<T>;
  /** A published privacy notice version with its text (public, no sign-in). */
  publicNotice: (noticeVersionId: string) => Promise<PublicPrivacyNotice>;
  /** Sends a file's bytes to storage with its presigned POST. */
  sendToStorage: (upload: FileUpload['upload'], file: Blob) => Promise<void>;
}

/** One document to attach: what it is, and its bytes with their checksum. */
export interface DocumentToAttach {
  kind: ap.DocumentKind;
  file: Blob;
  contentType: ap.DocumentContentType;
  sha256: string;
}

/** Creates the applicant's application and offer calls. */
export function createApplicantApi(helpers: ApplicantHelpers) {
  const { http, post, recordId, catalogEntry } = helpers;
  const base = (id: string) => `/me/applications/${recordId(id)}`;
  /** The offers view exists once the application is sent (it has a number). */
  const offersOf = (app: Application) =>
    app.applicationNumber === null
      ? Promise.resolve(null)
      : http<ApplicantOffersView>(`${base(app.id)}/offers`);
  const viewOf = async (id: string): Promise<ap.Application> => {
    const app = await http<Application>(base(id));
    const [entry, offers] = await Promise.all([catalogEntry(app.catalogEntryId), offersOf(app)]);
    return applicationOf(app, entry, offers);
  };
  /** A changed application as the pages show it (its entry and offers read again). */
  const shown = async (app: Application): Promise<ap.Application> => {
    const [entry, offers] = await Promise.all([catalogEntry(app.catalogEntryId), offersOf(app)]);
    return applicationOf(app, entry, offers);
  };
  return {
    ...createDraftCalls(helpers, base, shown),
    /** The signed-in applicant's own applications (the first page of 100), each in full. */
    myApplications: async (): Promise<ap.Application[]> => {
      const page = await http<ApplicationPage>('/me/applications?limit=100');
      return Promise.all(page.items.map((item) => viewOf(item.id)));
    },
    /** One of the signed-in applicant's applications. */
    myApplication: viewOf,
    /** The offer on one of the applicant's applications (404 when none was made). */
    offer: async (applicationId: string): Promise<ap.Offer> => {
      const app = await http<Application>(base(applicationId));
      const [entry, view] = await Promise.all([
        catalogEntry(app.catalogEntryId),
        http<ApplicantOffersView>(`${base(applicationId)}/offers`),
      ]);
      const offer = offerOf(view, entry);
      if (!offer) throw new ApiError(404, 'We could not find this.');
      return offer;
    },
    /** Accepts or declines an offer; staff alone manage the waiting list (CMS-ADM-04). */
    replyToOffer: async (
      applicationId: string,
      offerId: string,
      reply: 'accept' | 'decline',
      key: string,
    ): Promise<ap.Offer> => {
      const view = await post<ApplicantOffersView>(
        `${base(applicationId)}/offers/${recordId(offerId)}/response`,
        key,
        { response: reply },
      );
      const app = await http<Application>(base(applicationId));
      const offer = offerOf(view, await catalogEntry(app.catalogEntryId));
      if (!offer) throw new ApiError(404, 'We could not find this.');
      return offer;
    },
  };
}

/** The draft's own commands: start, save, documents, the privacy notice and submitting. */
function createDraftCalls(
  { http, post, patch, recordId, del, sendToStorage, publicNotice }: ApplicantHelpers,
  base: (id: string) => string,
  shown: (app: Application) => Promise<ap.Application>,
) {
  return {
    /** Starts a draft from a public catalog entry; the server takes the intake and franchise. */
    startDraft: async (catalogEntryId: string, key: string) =>
      shown(await post<Application>('/me/applications', key, { catalogEntryId })),
    /** Saves the draft's own answers; an older `rowVersion` answers 409. */
    saveDraft: async (id: string, body: ap.SaveDraftRequest, key: string) =>
      shown(await patch<Application>(base(id), key, body)),
    /**
     * Uploads one document and attaches it (task 6 and task 24): the caller's own upload of
     * purpose `admissions.evidence` (`POST /v1/me/files`), the bytes straight to storage, the
     * upload completed, then the file attached to the draft. Each write has its own key, so a
     * retry of the same round replays it.
     */
    attachDocument: async (id: string, doc: DocumentToAttach, key: string) => {
      // An identity document needs the sensitive purpose (D15), which applicant uploads do not
      // have yet: refused before any byte leaves the browser, never stored as evidence (task 6 (e)).
      if (doc.kind === 'id')
        throw new ApiError(
          403,
          'Do not upload an identity document here.',
          'files.purpose_not_allowed',
        );
      const started = await post<FileUpload>('/me/files', `${key}:file`, {
        purpose: 'admissions.evidence',
        contentType: doc.contentType,
        sizeBytes: doc.file.size,
        sha256: doc.sha256,
      });
      await sendToStorage(started.upload, doc.file);
      const file = await post<FileRecord>(
        `/me/files/${recordId(started.file.id)}/complete`,
        `${key}:complete`,
      );
      return shown(
        await post<Application>(`${base(id)}/documents`, `${key}:attach`, {
          kind: doc.kind,
          fileId: file.id,
        }),
      );
    },
    /** Takes a document off the draft. */
    removeDocument: async (id: string, documentId: string, key: string) =>
      shown(await del<Application>(`${base(id)}/documents/${recordId(documentId)}`, key)),
    /** The privacy notice version this application asks the applicant to accept. */
    consentNotice: async (id: string): Promise<ap.ConsentNotice> => {
      const n = await http<ApplicationPrivacyNotice>(`${base(id)}/privacy-notice`);
      // The text of exactly that version, from the public notice route (GDPR Art. 13): without
      // it the applicant cannot accept, so a failed read fails the whole notice.
      const published = await publicNotice(n.noticeVersionId);
      return {
        noticeVersionId: n.noticeVersionId,
        title: n.title,
        versionNo: n.versionNo,
        text: published.text,
      };
    },
    /** Records on the application the notice version the applicant read (task 24; no consent event). */
    giveConsent: async (id: string, noticeVersionId: string, rowVersion: number, key: string) =>
      shown(
        await post<Application>(`${base(id)}/privacy-notice`, key, { noticeVersionId, rowVersion }),
      ),
    /** Submits the draft. The server checks it is complete and the intake is open (CMS-ADM-02). */
    submitApplication: async (id: string, key: string) =>
      shown(await post<Application>(`${base(id)}/submit`, key)),
  };
}
