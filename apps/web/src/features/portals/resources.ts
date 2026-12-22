import type { ResourceSpec } from './ResourcePage';

const count = (field: string, value: string) => (rows: { [k: string]: unknown }[]) =>
  String(rows.filter((r) => r[field] === value).length);

/**
 * One entry per list screen. Keys are the page paths; `resource` is the API path. Pages laid out
 * by the owner's screen designs (finance, franchise applications, country launch, royalty
 * settlements) have their own components (task 43).
 */
export const PAGES: Record<string, ResourceSpec> = {
  '/staff/appeals': {
    resource: 'appeals',
    title: 'Appeals',
    intro: 'Students can appeal a grade. A person who did not mark the work decides each appeal.',
    filterField: 'status',
    stats: [
      { label: 'New', value: count('status', 'New'), trend: 'warn' },
      { label: 'In review', value: count('status', 'In review') },
      { label: 'Decided', value: count('status', 'Decided'), trend: 'good' },
    ],
    columns: [
      { key: 'student', label: 'Student', href: '/staff/appeals/{id}' },
      { key: 'course', label: 'Course' },
      { key: 'reason', label: 'Reason' },
      { key: 'due', label: 'Decide by', kind: 'date' },
      { key: 'status', label: 'Status', kind: 'status' },
    ],
    emptyTitle: 'No appeals in this view',
    emptyText: 'New appeals appear here.',
  },
  '/staff/support': {
    resource: 'support/tickets',
    title: 'Support desk',
    intro: 'Questions from students and franchise staff.',
    filterField: 'status',
    stats: [
      { label: 'Open', value: count('status', 'Open'), trend: 'warn' },
      { label: 'Waiting for student', value: count('status', 'Waiting for student') },
      { label: 'Resolved', value: count('status', 'Resolved'), trend: 'good' },
    ],
    columns: [
      { key: 'subject', label: 'Subject' },
      { key: 'from', label: 'From' },
      { key: 'opened', label: 'Opened', kind: 'date' },
      { key: 'owner', label: 'Owner' },
      { key: 'status', label: 'Status', kind: 'status' },
    ],
    actions: [
      {
        id: 'resolve',
        label: 'Mark resolved',
        done: 'Ticket marked resolved.',
        title: 'Mark this ticket resolved',
        text: 'The person is told it is resolved and can reply to reopen it.',
        primary: true,
      },
    ],
    emptyTitle: 'No tickets in this view',
    emptyText: 'New questions appear here.',
  },
  '/staff/records': {
    resource: 'records',
    title: 'Student records',
    intro: 'Records you may see. Grade changes and awards need the registrar and a second person.',
    filterField: 'standing',
    columns: [
      { key: 'student', label: 'Student', href: '/staff/records/{id}' },
      { key: 'programme', label: 'Programme' },
      { key: 'year', label: 'Year' },
      { key: 'centre', label: 'Centre' },
      { key: 'standing', label: 'Standing', kind: 'status' },
    ],
    emptyTitle: 'No records in this view',
    emptyText: 'Try another filter.',
  },
  '/franchise/settlements': {
    resource: 'franchise/settlements',
    title: 'Fees and royalties',
    intro: 'Each month, what was collected and the royalty owed to headquarters.',
    filterField: 'status',
    columns: [
      { key: 'period', label: 'Period' },
      { key: 'collectedMinor', label: 'Collected', kind: 'money' },
      { key: 'royaltyMinor', label: 'Royalty', kind: 'money' },
      { key: 'status', label: 'Status', kind: 'status' },
    ],
    emptyTitle: 'No statements yet',
    emptyText: 'Statements appear after each month closes.',
  },
  '/hq/contracts': {
    resource: 'hq/contracts',
    title: 'Contracts',
    intro: 'Franchise agreements and when they renew.',
    columns: [
      { key: 'franchise', label: 'Franchise', href: '/hq/contracts/{id}' },
      { key: 'signed', label: 'Signed' },
      { key: 'renews', label: 'Renews' },
      { key: 'royaltyBp', label: 'Royalty', kind: 'percent' },
      { key: 'status', label: 'Status', kind: 'status' },
    ],
    emptyTitle: 'No contracts',
    emptyText: 'Contracts appear after approval.',
  },
  '/hq/quality': {
    resource: 'hq/audit-findings',
    title: 'Quality and audits',
    intro: 'Audit findings across the network.',
    actions: [
      {
        id: 'close',
        label: 'Close finding',
        done: 'Finding closed.',
        title: 'Close this finding',
        text: 'Do this after you have checked the fix. The finding stays in the history.',
      },
    ],
    filterField: 'status',
    stats: [
      { label: 'Open', value: count('status', 'Open') },
      { label: 'Overdue', value: count('status', 'Overdue'), trend: 'bad' },
    ],
    columns: [
      { key: 'finding', label: 'Finding' },
      { key: 'centre', label: 'Centre' },
      { key: 'due', label: 'Fix by', kind: 'date' },
      { key: 'status', label: 'Status', kind: 'status' },
    ],
    emptyTitle: 'No findings',
    emptyText: 'Nothing needs attention.',
  },
  '/franchise/transfers': {
    resource: 'franchise/transfers',
    title: 'Student transfers',
    intro:
      'Moving a student to another centre changes who can see their record. The record itself is not copied.',
    rule: 'The receiving centre accepts, then headquarters gives the final approval. You cannot accept a transfer you requested.',
    filterField: 'status',
    columns: [
      { key: 'student', label: 'Student' },
      { key: 'from', label: 'From' },
      { key: 'to', label: 'To' },
      { key: 'requested', label: 'Requested', kind: 'date' },
      { key: 'status', label: 'Status', kind: 'status' },
    ],
    actions: [
      {
        id: 'accept',
        label: 'Accept transfer',
        done: 'Transfer accepted.',
        title: 'Accept this transfer',
        text: 'Headquarters gives the final approval. The student is told and keeps access to their records.',
        primary: true,
      },
    ],
    emptyTitle: 'No transfers',
    emptyText: 'Requested transfers appear here.',
  },
  '/franchise/centres/brand-assets': {
    resource: 'franchise/brand-assets',
    title: 'Brand assets',
    intro: 'Approved material for your centres. Use only the items marked approved.',
    columns: [
      { key: 'name', label: 'Item' },
      { key: 'kind', label: 'Type' },
      { key: 'updated', label: 'Last change', kind: 'date' },
      { key: 'status', label: 'Status', kind: 'status' },
    ],
    emptyTitle: 'No brand assets yet',
    emptyText: 'Headquarters publishes them here.',
  },
  '/franchise/quality/safeguarding': {
    resource: 'franchise/safeguarding',
    title: 'Safeguarding concerns',
    intro:
      'Report anything that puts a student or a child at risk. In an emergency, call local emergency services first.',
    create: {
      needs: 'franchise.audit.respond',
      button: 'Report a concern',
      title: 'Report a safeguarding concern',
      submit: 'Send report',
      fields: [
        { key: 'subject', label: 'What happened', type: 'area' },
        {
          key: 'centre',
          label: 'Centre',
          type: 'select',
          optionsFrom: 'franchise/centre-names',
        },
      ],
    },
    columns: [
      { key: 'subject', label: 'Concern' },
      { key: 'centre', label: 'Centre' },
      { key: 'opened', label: 'Reported', kind: 'date' },
      { key: 'status', label: 'Status', kind: 'status' },
    ],
    emptyTitle: 'No concerns reported',
    emptyText: 'Reports appear here.',
  },
  '/app/courses/discussions': {
    resource: 'discussions',
    title: 'Course discussions',
    intro: 'Ask your class. Tutors and teachers can reply too.',
    create: {
      needs: 'classroom.discussion.post_own',
      button: 'Start a discussion',
      title: 'Start a discussion',
      submit: 'Post my question',
      fields: [
        { key: 'course', label: 'Course', type: 'select', optionsFrom: 'me/course-codes' },
        { key: 'topic', label: 'Question', type: 'area' },
      ],
    },
    columns: [
      { key: 'topic', label: 'Topic' },
      { key: 'course', label: 'Course' },
      { key: 'replies', label: 'Replies', align: 'right' },
      { key: 'updated', label: 'Last reply', kind: 'date' },
      { key: 'status', label: 'Status', kind: 'status' },
    ],
    emptyTitle: 'No discussions yet',
    emptyText: 'Start the first one.',
  },
  '/app/courses/labs': {
    resource: 'labs',
    title: 'Virtual labs',
    intro: 'Practice labs for your courses. A lab opens when your course reaches it.',
    columns: [
      { key: 'lab', label: 'Lab' },
      { key: 'course', label: 'Course' },
      { key: 'due', label: 'Due', kind: 'date' },
      { key: 'status', label: 'Status', kind: 'status' },
    ],
    emptyTitle: 'No labs yet',
    emptyText: 'Labs appear here when a course has one.',
  },
  '/app/courses/library': {
    resource: 'library',
    title: 'Library',
    intro: 'Books and notes for your courses.',
    columns: [
      { key: 'title', label: 'Title' },
      { key: 'type', label: 'Type' },
      { key: 'access', label: 'How to use it' },
    ],
    emptyTitle: 'Nothing in the library yet',
    emptyText: 'Course material appears here.',
  },
};
