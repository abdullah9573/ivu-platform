/** Preview rows for the later screens. All names are clearly fake. */
import type { Row } from './portal-data';

/** Further list screens of the preview. */
export const moreResources: Record<string, Row[]> = {
  'brand-assets': [
    {
      id: 'ba1',
      name: 'Logo pack',
      kind: 'Logo',
      updated: '2026-09-01T09:00:00Z',
      status: 'Preparing',
    },
    {
      id: 'ba2',
      name: 'Open day poster',
      kind: 'Print',
      updated: '2026-11-12T09:00:00Z',
      status: 'Approved',
    },
    {
      id: 'ba3',
      name: 'Email footer',
      kind: 'Digital',
      updated: '2026-10-03T09:00:00Z',
      status: 'Approved',
    },
  ],
  safeguarding: [
    {
      id: 'sg1',
      subject: 'Visitor without a badge near the exam room',
      centre: 'IVU Dubai Centre',
      opened: '2026-12-11T12:00:00Z',
      status: 'In review',
    },
  ],
  discussions: [
    {
      id: 'ds1',
      topic: 'Why does chaining slow down?',
      course: 'CS201',
      replies: 4,
      updated: '2026-12-16T18:00:00Z',
      status: 'Open',
    },
    {
      id: 'ds2',
      topic: 'Third normal form example',
      course: 'CS210',
      replies: 2,
      updated: '2026-12-14T11:30:00Z',
      status: 'Resolved',
    },
  ],
  labs: [
    {
      id: 'lb1',
      lab: 'Hash table lab',
      course: 'CS201',
      due: '2026-12-22T17:00:00Z',
      status: 'Open',
    },
    {
      id: 'lb2',
      lab: 'Query tuning lab',
      course: 'CS210',
      due: '2027-01-12T17:00:00Z',
      status: 'Preparing',
    },
  ],
  library: [
    {
      id: 'li1',
      title: 'Introduction to data structures',
      type: 'Book',
      access: 'Read online',
      status: 'Ready',
    },
    {
      id: 'li2',
      title: 'Database design notes',
      type: 'Course notes',
      access: 'Download',
      status: 'Ready',
    },
    {
      id: 'li3',
      title: 'Discrete mathematics problem set',
      type: 'Worksheet',
      access: 'Download',
      status: 'Ready',
    },
  ],
};

/** Preview shape of an application or contract page. */
export interface Detail {
  heading: string;
  facts: { label: string; value: string }[];
  listTitle: string;
  /** A rate travels as basis points in `bp`; everything else is text in `value`. */
  list: { label: string; value: string; bp?: number; detail?: string }[];
  /** A franchise application's reference and the day it arrived (07-franchise-and-hq page 07). */
  reference?: string;
  appliedOn?: string;
}

/** Invented franchise applications. */
export const applicationDetails: Record<string, Detail> = {
  fa1: {
    heading: 'Example Education Ltd',
    reference: 'FA-2026-0011',
    appliedOn: '2026-11-20',
    facts: [
      { label: 'Country', value: 'Kenya' },
      { label: 'Model', value: 'Master franchise' },
      { label: 'Status', value: 'Ready for decision' },
    ],
    listTitle: 'Due diligence checks',
    list: [
      {
        label: 'Company and owners',
        value: 'Passed',
        detail: 'Registration and all owners over 10% verified',
      },
      { label: 'Money', value: 'Passed', detail: 'Proof of funds and business plan accepted' },
      { label: 'Legal', value: 'Passed', detail: 'No issues found by legal counsel' },
      { label: 'Academic readiness', value: 'Passed', detail: 'Video interview passed' },
      { label: 'Territory', value: 'Passed', detail: 'No overlap with another territory' },
    ],
  },
  fa2: {
    heading: 'Example Learning Group',
    reference: 'FA-2026-0031',
    appliedOn: '2026-12-02',
    facts: [
      { label: 'Country', value: 'Malaysia' },
      { label: 'Model', value: 'Franchise' },
      { label: 'Status', value: 'Ready for decision' },
    ],
    listTitle: 'Due diligence checks',
    list: [
      {
        label: 'Company and owners',
        value: 'Passed',
        detail: 'Registration and all owners over 10% verified',
      },
      { label: 'Money', value: 'Passed', detail: 'Proof of funds and business plan accepted' },
      { label: 'Legal', value: 'Passed', detail: 'No issues found by legal counsel' },
      {
        label: 'Academic readiness',
        value: 'In progress',
        detail: 'Video interview booked for 16 Dec',
      },
      {
        label: 'Territory',
        value: 'In progress',
        detail: 'Overlaps another centre area (not exclusive). Franchise director to confirm',
      },
    ],
  },
  fa3: {
    heading: 'Example Academy',
    reference: 'FA-2026-0034',
    appliedOn: '2026-12-08',
    facts: [
      { label: 'Country', value: 'Egypt' },
      { label: 'Model', value: 'Franchise' },
      { label: 'Status', value: 'Due diligence' },
    ],
    listTitle: 'Due diligence checks',
    list: [
      { label: 'Company and owners', value: 'Passed', detail: 'Registration verified' },
      { label: 'Money', value: 'In progress', detail: 'Proof of funds under review' },
      { label: 'Legal', value: 'Not started', detail: 'Waiting for documents' },
      { label: 'Academic readiness', value: 'Not started', detail: 'Not started' },
      { label: 'Territory', value: 'Not started', detail: 'Country not open yet' },
    ],
  },
};

/** Invented franchise contracts. */
export const contractDetails: Record<string, Detail> = {
  ctr1: {
    heading: 'IVU Dubai Franchise',
    facts: [
      { label: 'Status', value: 'Active' },
      { label: 'Signed', value: '2025-03-01' },
      { label: 'Renews', value: '2028-03-01' },
    ],
    listTitle: 'Terms',
    list: [
      { label: 'Royalty on fees collected', value: '', bp: 1500 },
      { label: 'Territory', value: 'United Arab Emirates' },
      {
        label: 'If the contract ends',
        value: 'Students keep their records and finish their studies',
      },
    ],
  },
  ctr2: {
    heading: 'IVU Lahore Franchise',
    facts: [
      { label: 'Status', value: 'Renewal due' },
      { label: 'Signed', value: '2025-09-15' },
      { label: 'Renews', value: '2026-12-31' },
    ],
    listTitle: 'Terms',
    list: [
      { label: 'Royalty on fees collected', value: '', bp: 1400 },
      { label: 'Territory', value: 'Pakistan' },
      {
        label: 'If the contract ends',
        value: 'Students keep their records and finish their studies',
      },
    ],
  },
};
