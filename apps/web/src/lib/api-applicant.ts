/**
 * The applicant's own applications and offers on the real self routes (screen plan FE-3; CMS-ADM-02
 * to CMS-ADM-04). The person comes from the token and no tenant travels (Decisions 17). Answers are
 * typed by `@ivu/contracts` and mapped onto the pages' views in `features/applicant/adapters.ts`.
 */
import type {
  Application,
  ApplicantOffersView,
  ApplicationPage,
  PublicCatalogEntryDetail,
} from '@ivu/contracts';
import { applicationOf, offerOf } from '@/features/applicant/adapters';
import type * as ap from '@/features/applicant/contracts';
import type { PilotHttpHelpers } from './api-pilot';
import { ApiError } from './errors';

interface ApplicantHelpers extends Pick<PilotHttpHelpers, 'http' | 'post' | 'recordId'> {
  /** A catalog entry from the public catalog, or null when it is no longer published. */
  catalogEntry: (id: string) => Promise<PublicCatalogEntryDetail | null>;
}

/** Creates the applicant's application and offer calls. */
export function createApplicantApi({ http, post, recordId, catalogEntry }: ApplicantHelpers) {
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
  return {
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
