import type { CollectionConfig, Field } from 'payload';
import { contentCollection, slugField } from './content-collection';

// The public website's content (Milestone 1 task 33): pages, news and
// policies, and the public franchise portal of FMS-04 (approved
// opportunities, FAQs and eligibility criteria). The franchise application
// form itself is task 19's, linked from an opportunity; the verified centre
// directory comes with centres (OPS-04, Decisions 21). Every text is plain
// rich text: no embedded media in the pilot.

const body: Field = { name: 'body', type: 'richText', required: true, localized: true };

const summary: Field = {
  name: 'summary',
  type: 'textarea',
  maxLength: 500,
  localized: true,
};

/** Website pages (about, contact, admissions information). */
export const Pages: CollectionConfig = contentCollection(
  'pages',
  { singular: 'Page', plural: 'Pages' },
  [slugField, summary, body],
);

/** News items. */
export const News: CollectionConfig = contentCollection(
  'news',
  { singular: 'News item', plural: 'News' },
  [slugField, summary, { name: 'publishedOn', type: 'date', required: true }, body],
);

/**
 * Policies (privacy, refunds, academic integrity): every version is kept
 * (0 = no pruning) and a policy is never deleted, only unpublished, so the
 * text that applied when a student enrolled can always be shown (AGENTS.md:
 * history that matters is append-only).
 */
export const Policies: CollectionConfig = contentCollection(
  'policies',
  { singular: 'Policy', plural: 'Policies' },
  [slugField, { name: 'effectiveFrom', type: 'date', required: true }, body],
  0,
  false,
);

/** Approved franchise opportunities (FMS-04); the public site links each to the one task 19 application form. */
export const FranchiseOpportunities: CollectionConfig = contentCollection(
  'franchise-opportunities',
  { singular: 'Franchise opportunity', plural: 'Franchise opportunities' },
  [
    slugField,
    summary,
    { name: 'region', type: 'text', required: true, maxLength: 120, localized: true },
    body,
  ],
);

/** Frequently asked questions of the franchise portal (FMS-04). */
export const FranchiseFaqs: CollectionConfig = contentCollection(
  'franchise-faqs',
  { singular: 'Franchise FAQ', plural: 'Franchise FAQs' },
  [{ name: 'order', type: 'number', min: 0, max: 1000, defaultValue: 0 }, body],
);

/** The eligibility criteria a franchise applicant must meet (FMS-04). */
export const FranchiseEligibility: CollectionConfig = contentCollection(
  'franchise-eligibility',
  { singular: 'Eligibility criterion', plural: 'Eligibility criteria' },
  [{ name: 'order', type: 'number', min: 0, max: 1000, defaultValue: 0 }, body],
);

/** Every public content collection. */
export const PUBLIC_CONTENT: readonly CollectionConfig[] = [
  Pages,
  News,
  Policies,
  FranchiseOpportunities,
  FranchiseFaqs,
  FranchiseEligibility,
];
