import type { MeResponse, TenantLabel } from '@/features/auth/identity';
import { APPLY_PERMISSION, permissionsFor } from '@/features/auth/permissions';

// Mock data shaped like the SRS endpoints. Replace by the real API when the backend is ready.
/** Preview shape of a student profile. */
export interface Student {
  id: string;
  name: string;
  initials: string;
  programme: string;
  cohort: string;
  /** Grade point average times 100: 342 is 3.42. */
  cgpaX100: number;
  /** Change since the previous term, times 100. */
  cgpaChangeX100: number;
}
/** Preview shape of a course. */
export interface Course {
  id: string;
  code: string;
  title: string;
  professor: string;
  progress: number;
  credits: number;
  nextClass?: string;
}
/** Preview shape of a released grade. */
export interface Grade {
  courseId: string;
  course: string;
  assessment: string;
  score: number;
  outOf: number;
  releasedAt: string;
  checkedBy: string;
  aiMarked: boolean;
}
/** Preview shape of an invoice; money is a decimal string of minor units. */
export interface Invoice {
  id: string;
  description: string;
  amountMinor: string;
  currency: string;
  dueAt: string;
  status: 'paid' | 'due-soon' | 'overdue';
}
/** Preview shape of the next step. */
export interface UpNext {
  title: string;
  meta: string;
  actionLabel: string;
  href: string;
}
/** Preview shape of a public programme. */
export interface Programme {
  id: string;
  title: string;
  level: string;
  duration: string;
  feeMinor: string;
  currency: string;
  deadline: string;
  outcomes: string[];
  mode: string;
  /**
   * The open intake an application goes to (data model 2.7 `intakes`). TODO(M1-39): take it from
   * the catalog contract once task 39 builds the catalog pages.
   */
  intakeId?: string;
}

/** Invented student for the preview. */
export const student: Student = {
  id: 'S-1042',
  name: 'Example Student',
  initials: 'ES',
  programme: 'BSc Computer Science',
  cohort: 'Fall 2026',
  cgpaX100: 342,
  cgpaChangeX100: 10,
};

/** Invented courses for the preview. */
export const courses: Course[] = [
  {
    id: 'cs201',
    code: 'CS201',
    title: 'Data Structures',
    professor: 'AI Prof. Aria',
    progress: 64,
    credits: 3,
    nextClass: '2026-12-18T10:00:00Z',
  },
  {
    id: 'cs210',
    code: 'CS210',
    title: 'Databases',
    professor: 'AI Prof. Nova',
    progress: 38,
    credits: 3,
    nextClass: '2026-12-22T09:00:00Z',
  },
  {
    id: 'ma110',
    code: 'MA110',
    title: 'Discrete Mathematics',
    professor: 'AI Prof. Euler',
    progress: 81,
    credits: 3,
  },
];

/** Invented grades for the preview. */
export const grades: Grade[] = [
  {
    courseId: 'cs201',
    course: 'Data Structures',
    assessment: 'Hash table lab',
    score: 17,
    outOf: 20,
    releasedAt: '2026-12-10T08:00:00Z',
    checkedBy: 'Dr. Example Marker',
    aiMarked: true,
  },
  {
    courseId: 'cs210',
    course: 'Databases',
    assessment: 'Quiz 3',
    score: 8,
    outOf: 10,
    releasedAt: '2026-12-05T08:00:00Z',
    checkedBy: 'Dr. Example Marker',
    aiMarked: true,
  },
  {
    courseId: 'ma110',
    course: 'Discrete Mathematics',
    assessment: 'Midterm',
    score: 74,
    outOf: 100,
    releasedAt: '2026-11-28T08:00:00Z',
    checkedBy: 'Dr. Example Second',
    aiMarked: false,
  },
];

/** Invented invoices for the preview. */
export const invoices: Invoice[] = [
  {
    id: 'INV-2201',
    description: 'Tuition, instalment 2 of 4',
    amountMinor: '8500000',
    currency: 'PKR',
    dueAt: '2026-12-22T00:00:00Z',
    status: 'due-soon',
  },
  {
    id: 'INV-2102',
    description: 'Tuition, instalment 1 of 4',
    amountMinor: '8500000',
    currency: 'PKR',
    dueAt: '2026-09-22T00:00:00Z',
    status: 'paid',
  },
  {
    id: 'INV-2050',
    description: 'Registration fee',
    amountMinor: '1200000',
    currency: 'PKR',
    dueAt: '2026-08-30T00:00:00Z',
    status: 'paid',
  },
];

/** Invented next step for the preview. */
export const upNext: UpNext = {
  title: 'Data Structures class starts in 25 minutes',
  meta: 'Fri 18 Dec, 10:00 (your time) · AI Prof. Aria',
  actionLabel: 'Join class',
  href: '/live/cs201',
};

/** Invented programmes for the preview. */
export const programmes: Programme[] = [
  {
    id: 'bsc-cs',
    intakeId: 'in-bsc-cs-2027',
    title: 'BSc Computer Science',
    level: 'Undergraduate',
    duration: '4 years',
    feeMinor: '34000000',
    currency: 'PKR',
    deadline: '2027-01-31T00:00:00Z',
    mode: 'Online',
    outcomes: [
      'Design and analyse algorithms',
      'Build and test software systems',
      'Work with data and databases',
    ],
  },
  {
    id: 'msc-ds',
    intakeId: 'in-msc-ds-2027',
    title: 'MSc Data Science',
    level: 'Postgraduate',
    duration: '2 years',
    feeMinor: '52000000',
    currency: 'PKR',
    deadline: '2027-02-15T00:00:00Z',
    mode: 'Online',
    outcomes: [
      'Apply statistical learning',
      'Manage data pipelines',
      'Communicate findings clearly',
    ],
  },
  {
    id: 'cert-ai',
    intakeId: 'in-cert-ai-2027',
    title: 'Certificate in Applied AI',
    level: 'Microcredential',
    duration: '12 weeks',
    feeMinor: '6000000',
    currency: 'PKR',
    deadline: '2027-01-10T00:00:00Z',
    mode: 'Online',
    outcomes: ['Use AI tools responsibly', 'Evaluate model output', 'Ship a small AI project'],
  },
];

/** Preview shape of a lesson. */
export interface Lesson {
  id: string;
  week: number;
  title: string;
  kind: 'Video' | 'Reading' | 'Lab' | 'Quiz';
  minutes: number;
  status: 'done' | 'resume' | 'todo';
}
/** Preview shape of an assignment. */
export interface Assignment {
  id: string;
  title: string;
  dueAt: string;
  status: 'submitted' | 'due-soon' | 'todo';
  weight: string;
}
/** Preview shape of a download. */
export interface Material {
  id: string;
  name: string;
  type: string;
  size: string;
}
/** Preview shape of a course with its content. */
export interface CourseDetail extends Course {
  summary: string;
  lessons: Lesson[];
  assignments: Assignment[];
  materials: Material[];
  resumeAt?: string;
}
/** Invented course content for the preview. */
export const courseDetails: Record<string, Omit<CourseDetail, keyof Course>> = {
  cs201: {
    summary: 'Arrays, lists, trees and hash tables, with the cost of each operation.',
    resumeAt: 'Week 6: Hash tables, collisions',
    lessons: [
      {
        id: 'l1',
        week: 5,
        title: 'Binary search trees',
        kind: 'Video',
        minutes: 24,
        status: 'done',
      },
      {
        id: 'l2',
        week: 5,
        title: 'Tree traversal practice',
        kind: 'Quiz',
        minutes: 15,
        status: 'done',
      },
      {
        id: 'l3',
        week: 6,
        title: 'Hash tables, collisions',
        kind: 'Video',
        minutes: 28,
        status: 'resume',
      },
      {
        id: 'l4',
        week: 6,
        title: 'Chapter 6 reading',
        kind: 'Reading',
        minutes: 20,
        status: 'todo',
      },
      { id: 'l5', week: 6, title: 'Hash table lab', kind: 'Lab', minutes: 45, status: 'todo' },
    ],
    assignments: [
      {
        id: 'a1',
        title: 'Hash table lab report',
        dueAt: '2026-12-22T17:00:00Z',
        status: 'due-soon',
        weight: '10%',
      },
      {
        id: 'a2',
        title: 'Tree traversal worksheet',
        dueAt: '2026-12-08T17:00:00Z',
        status: 'submitted',
        weight: '5%',
      },
    ],
    materials: [
      { id: 'm1', name: 'Week 6 slides', type: 'PDF', size: '1.2 MB' },
      { id: 'm2', name: 'Lecture transcript, week 6', type: 'Text', size: '84 KB' },
    ],
  },
};
const generic = (c: Course): Omit<CourseDetail, keyof Course> => ({
  summary: `Core topics of ${c.title}, taught step by step.`,
  lessons: [
    { id: 'g1', week: 1, title: 'Introduction', kind: 'Video', minutes: 20, status: 'done' },
    { id: 'g2', week: 2, title: 'Core ideas', kind: 'Reading', minutes: 25, status: 'todo' },
  ],
  assignments: [],
  materials: [],
});
/** Finds preview course content. */
export const courseDetail = (id: string): CourseDetail | undefined => {
  const c = courses.find((x) => x.id === id);
  return c ? { ...c, ...(courseDetails[id] ?? generic(c)) } : undefined;
};

/** Preview shape of a question in a live class. */
export interface QueueItem {
  id: string;
  who: string;
  text: string;
  state: 'answered' | 'now' | 'waiting';
}
/** One line of live captions. */
export interface Caption {
  at: number;
  text: string;
}
/** Preview shape of a live class. */
export interface LiveClass {
  id: string;
  courseId: string;
  title: string;
  professor: string;
  topic: string;
  captions: Caption[];
  board: { kind: 'input' | 'process' | 'result'; label: string; sub: string }[];
  boardNote: string;
  queue: QueueItem[];
}
/** Preview shape of an exam question. */
export interface ExamQuestion {
  id: string;
  text: string;
  options: { value: string; label: string }[];
}
/** Preview shape of an exam. */
export interface Exam {
  id: string;
  title: string;
  minutes: number;
  questions: ExamQuestion[];
}

/** Invented live class for the preview. */
export const liveClass: LiveClass = {
  id: 'live-cs201',
  courseId: 'cs201',
  title: 'Data Structures',
  professor: 'AI Prof. Aria',
  topic: 'Hash tables and collisions',
  board: [
    { kind: 'input', label: 'Key', sub: "'example'" },
    { kind: 'process', label: 'Function', sub: 'hash(key) mod 8' },
    { kind: 'result', label: 'Index', sub: 'slot 3' },
  ],
  boardNote: 'Two keys can land in slot 3. We call that a collision.',
  captions: [
    { at: 0, text: 'A hash table turns a key into a slot number.' },
    { at: 1, text: 'Two different keys can land in the same slot. This is a collision.' },
    { at: 2, text: 'The simplest fix is chaining: each slot holds a short list.' },
  ],
  queue: [
    { id: 'q1', who: 'Student A', text: 'Why not just make the table bigger?', state: 'answered' },
    { id: 'q2', who: 'Student B', text: 'Is chaining slower than open addressing?', state: 'now' },
    { id: 'q3', who: 'You', text: 'What happens when the list gets very long?', state: 'waiting' },
  ],
};

/** Invented exam for the preview. */
export const exam: Exam = {
  id: 'cs210-quiz4',
  title: 'Databases, quiz 4',
  minutes: 45,
  questions: [
    {
      id: 'e1',
      text: 'Which key uniquely identifies a row in a table?',
      options: [
        { value: 'a', label: 'Primary key' },
        { value: 'b', label: 'Foreign key' },
        { value: 'c', label: 'Index' },
        { value: 'd', label: 'View' },
      ],
    },
    {
      id: 'e2',
      text: 'Which statement removes all rows but keeps the table?',
      options: [
        { value: 'a', label: 'DROP TABLE' },
        { value: 'b', label: 'TRUNCATE TABLE' },
        { value: 'c', label: 'ALTER TABLE' },
        { value: 'd', label: 'RENAME TABLE' },
      ],
    },
    {
      id: 'e3',
      text: 'What does a JOIN do?',
      options: [
        { value: 'a', label: 'Combines rows from two tables' },
        { value: 'b', label: 'Deletes duplicate rows' },
        { value: 'c', label: 'Sorts a table' },
        { value: 'd', label: 'Backs up a table' },
      ],
    },
  ],
};

/** A preview account: how it signs in and what GET /v1/me would answer. */
export interface Account {
  email: string;
  /** Needs a second sign-in step. */
  mfa: boolean;
  /** The fake GET /v1/me answer, in the contract's shape (`packages/contracts`). */
  me: MeResponse;
}

/** The preview tenants, as GET /v1/tenants/{id} would name them. Clearly fake. */
export const previewTenants: Record<string, TenantLabel> = {
  't-hq': { name: 'IVU Headquarters', type: 'hq' },
  't-franchise': { name: 'IVU Dubai Franchise', type: 'franchise' },
};

const account = (
  email: string,
  mfa: boolean,
  displayName: string,
  personId: string,
  tenantId: string,
  permissions: string[],
): Account => ({
  email,
  mfa,
  me: {
    personId,
    displayName,
    memberships: [],
    access: [{ tenantId, appliesTo: 'tenant', object: null, permissions: [...permissions].sort() }],
  },
});

// Preview accounts for mock mode only, one per role the screens are built for. The real backend
// decides who exists and what they may do.
/** Preview accounts; the real sign-in is Keycloak. */
export const accounts: Account[] = [
  account('student@example.com', false, 'Example Student', 'p-student', 't-hq', [
    ...permissionsFor('student'),
    APPLY_PERMISSION,
  ]),
  account('applicant@example.com', false, 'Example Applicant', 'p-applicant', 't-hq', [
    APPLY_PERMISSION,
  ]),
  // Signed up with Keycloak but has not told IVU their name yet (task 2): the journey starts with
  // the register page.
  account('newcomer@example.com', false, 'Example Newcomer', 'p-newcomer', 't-hq', [
    APPLY_PERMISSION,
  ]),
  account(
    'staff@example.com',
    true,
    'Example Registrar',
    'p-staff',
    't-hq',
    permissionsFor('staff'),
  ),
  account(
    'franchise@example.com',
    true,
    'Example Owner',
    'p-franchise',
    't-franchise',
    permissionsFor('franchise'),
  ),
  account('hq@example.com', true, 'Example Director', 'p-hq', 't-hq', permissionsFor('hq')),
  account('finance@example.com', true, 'Example Finance', 'p-finance', 't-hq', [
    'finance.refund.request',
    'finance.refund.approve',
  ]),
];

/** Why the AI sent an item to a person. */
export type FlagReason = 'Low confidence' | 'High stakes' | 'Student appeal' | 'Unusual pattern';
/** Where a moderation item is. */
export type ModStatus = 'waiting' | 'in-review' | 'held' | 'ready' | 'released';
/** One rubric criterion with the AI score and evidence. */
export interface Criterion {
  id: string;
  name: string;
  max: number;
  aiScore: number;
  evidence: string;
  feedback: string;
}
/** Preview shape of a moderation item. */
export interface ModItem {
  id: string;
  ref: string;
  course: string;
  assessment: string;
  highStakes: boolean;
  confidence: number;
  flag: FlagReason;
  status: ModStatus;
  markedAt: string;
  modelVersion: string;
  rubricVersion: string;
  excerpt: string;
  criteria: Criterion[];
  decision?: {
    kind: 'confirm' | 'adjust' | 'hold';
    reason?: string;
    by: string;
    /** Two-person checks compare ids, never names. */
    byPersonId: string;
    at: string;
    scores: Record<string, number>;
    /** The final mark, worked out by the server, times 100. */
    totalX100: number;
    maxX100: number;
  };
  releasedBy?: string;
}

/** Invented moderation items for the preview. */
export const modItems: ModItem[] = [
  {
    id: 'm1',
    ref: 'Submission 4821',
    course: 'Data Structures',
    assessment: 'Hash table lab report',
    highStakes: false,
    confidence: 0.58,
    flag: 'Low confidence',
    status: 'waiting',
    markedAt: '2026-12-16T09:12:00Z',
    modelVersion: 'grader-v3.2',
    rubricVersion: 'CS201 rubric v5',
    excerpt:
      'I used chaining. Each bucket holds a linked list. When two keys hash to the same slot, the new key is added to the front of that list. Lookup walks the list until it finds the key. With a load factor above 0.75 I resize the table and rehash every key.',
    criteria: [
      {
        id: 'c1',
        name: 'Explains collision handling',
        max: 6,
        aiScore: 5,
        evidence:
          '"When two keys hash to the same slot, the new key is added to the front of that list."',
        feedback: 'Clear explanation of chaining. Mention the cost of a long list.',
      },
      {
        id: 'c2',
        name: 'Analyses time cost',
        max: 6,
        aiScore: 2,
        evidence: 'No statement about lookup time was found.',
        feedback: 'Add the average and worst-case cost of lookup.',
      },
      {
        id: 'c3',
        name: 'Handles resizing',
        max: 4,
        aiScore: 4,
        evidence: '"With a load factor above 0.75 I resize the table and rehash every key."',
        feedback: 'Correct and complete.',
      },
      {
        id: 'c4',
        name: 'Code quality',
        max: 4,
        aiScore: 3,
        evidence: 'Functions are short and named well; two lack comments.',
        feedback: 'Add short comments to the two longer functions.',
      },
    ],
  },
  {
    id: 'm2',
    ref: 'Submission 4790',
    course: 'Databases',
    assessment: 'Midterm essay',
    highStakes: true,
    confidence: 0.91,
    flag: 'High stakes',
    status: 'waiting',
    markedAt: '2026-12-15T14:40:00Z',
    modelVersion: 'grader-v3.2',
    rubricVersion: 'CS210 rubric v3',
    excerpt:
      'Normalisation reduces repeated data. In third normal form every non-key column depends on the key, the whole key and nothing but the key. Over-normalising can slow reads, so some teams keep a few repeated columns on purpose.',
    criteria: [
      {
        id: 'c1',
        name: 'Defines normal forms',
        max: 10,
        aiScore: 9,
        evidence:
          '"every non-key column depends on the key, the whole key and nothing but the key."',
        feedback: 'Accurate. Name the first and second forms too.',
      },
      {
        id: 'c2',
        name: 'Discusses trade-offs',
        max: 10,
        aiScore: 8,
        evidence: '"Over-normalising can slow reads."',
        feedback: 'Good point. Give one example.',
      },
    ],
  },
  {
    id: 'm3',
    ref: 'Submission 4755',
    course: 'Discrete Mathematics',
    assessment: 'Proof worksheet',
    highStakes: false,
    confidence: 0.77,
    flag: 'Student appeal',
    status: 'in-review',
    markedAt: '2026-12-12T11:00:00Z',
    modelVersion: 'grader-v3.1',
    rubricVersion: 'MA110 rubric v2',
    excerpt:
      'By induction on n. Base case n = 1 holds. Assume it holds for k, then for k + 1 we add (k + 1) to both sides…',
    criteria: [
      {
        id: 'c1',
        name: 'Correct base case',
        max: 4,
        aiScore: 4,
        evidence: '"Base case n = 1 holds."',
        feedback: 'Correct.',
      },
      {
        id: 'c2',
        name: 'Valid inductive step',
        max: 8,
        aiScore: 4,
        evidence: 'The step adds (k + 1) but does not show the simplified result.',
        feedback: 'Show the algebra that reaches the target form.',
      },
    ],
  },
  {
    id: 'm5',
    ref: 'Submission 4688',
    course: 'Databases',
    assessment: 'Quiz 2',
    highStakes: false,
    confidence: 0.88,
    flag: 'High stakes',
    status: 'ready',
    markedAt: '2026-12-09T10:00:00Z',
    modelVersion: 'grader-v3.1',
    rubricVersion: 'CS210 rubric v3',
    excerpt: 'SELECT name FROM students WHERE gpa > 3 ORDER BY name;',
    criteria: [
      {
        id: 'c1',
        name: 'Correct query',
        max: 6,
        aiScore: 6,
        evidence: 'The query returns the right rows.',
        feedback: 'Correct.',
      },
      {
        id: 'c2',
        name: 'Readable style',
        max: 4,
        aiScore: 3,
        evidence: 'Keywords are upper case; no alias used.',
        feedback: 'Add an alias for clarity.',
      },
    ],
    decision: {
      kind: 'confirm',
      by: 'Example Reviewer',
      byPersonId: 'p-reviewer',
      at: '2026-12-16T15:00:00Z',
      scores: { c1: 6, c2: 3 },
      totalX100: 900,
      maxX100: 1000,
    },
  },
  {
    id: 'm4',
    ref: 'Submission 4702',
    course: 'Data Structures',
    assessment: 'Quiz 3',
    highStakes: false,
    confidence: 0.64,
    flag: 'Unusual pattern',
    status: 'waiting',
    markedAt: '2026-12-10T16:25:00Z',
    modelVersion: 'grader-v3.1',
    rubricVersion: 'CS201 rubric v5',
    excerpt: 'Answers match the model answer word for word in three places.',
    criteria: [
      {
        id: 'c1',
        name: 'Short answers',
        max: 10,
        aiScore: 10,
        evidence: 'All five answers match the key.',
        feedback: 'Full marks.',
      },
    ],
  },
];

/** Preview shape of a lesson transcript. */
export interface LessonContent {
  durationSec: number;
  resumeSec: number;
  transcript: { t: number; text: string }[];
}
/** Invented transcripts for the preview. */
export const lessonContent: Record<string, LessonContent> = {
  l3: {
    durationSec: 1680,
    resumeSec: 760,
    transcript: [
      { t: 0, text: 'Today we look at hash tables. A hash table stores values by key.' },
      { t: 95, text: 'A hash function turns the key into a number, and that number picks a slot.' },
      { t: 410, text: 'Two keys can pick the same slot. We call this a collision.' },
      {
        t: 760,
        text: 'The simplest fix is chaining. Each slot holds a short list of the keys that landed there.',
      },
      {
        t: 1120,
        text: 'If the lists grow long, lookups slow down. So we resize the table and spread the keys out again.',
      },
    ],
  },
};
/** Finds a preview transcript. */
export const lessonContentFor = (id: string): LessonContent =>
  lessonContent[id] ?? {
    durationSec: 1200,
    resumeSec: 0,
    transcript: [{ t: 0, text: 'The transcript for this lesson is being prepared.' }],
  };

/** Preview shape of a notification. */
export interface AppNotification {
  id: string;
  title: string;
  text: string;
  at: string;
  unread: boolean;
  href: string;
}
/** Invented notifications for the preview. */
export const notifications: AppNotification[] = [
  {
    id: 'n1',
    title: 'Class starts in 25 minutes',
    text: 'Data Structures with AI Prof. Aria.',
    at: '2026-12-18T09:35:00Z',
    unread: true,
    href: '/live/cs201',
  },
  {
    id: 'n2',
    title: 'Grade released',
    text: 'Hash table lab: 17 / 20, checked by Dr. Example Marker.',
    at: '2026-12-10T08:00:00Z',
    unread: true,
    href: '/app/grades',
  },
  {
    id: 'n3',
    title: 'Payment received',
    text: 'PKR 85,000 for tuition, instalment 1. Your receipt is in Fees and payments.',
    at: '2026-09-22T11:20:00Z',
    unread: false,
    href: '/app/fees',
  },
];

/** Preview shape of a calendar entry. */
export interface CalEvent {
  id: string;
  at: string;
  title: string;
  kind: 'Class' | 'Due' | 'Exam';
  href: string;
}
/** Invented calendar entries for the preview. */
export const events: CalEvent[] = [
  {
    id: 'ev1',
    at: '2026-12-18T10:00:00Z',
    title: 'Data Structures, live class',
    kind: 'Class',
    href: '/live/cs201',
  },
  {
    id: 'ev2',
    at: '2026-12-22T09:00:00Z',
    title: 'Databases, live class',
    kind: 'Class',
    href: '/app/courses/cs210',
  },
  {
    id: 'ev3',
    at: '2026-12-22T17:00:00Z',
    title: 'Hash table lab report is due',
    kind: 'Due',
    href: '/app/courses/cs201',
  },
  {
    id: 'ev4',
    at: '2026-12-23T10:00:00Z',
    title: 'Databases quiz 4 (45 minutes)',
    kind: 'Exam',
    href: '/exam/cs210-quiz4',
  },
  {
    id: 'ev5',
    at: '2026-12-29T10:00:00Z',
    title: 'Discrete Mathematics, live class',
    kind: 'Class',
    href: '/app/courses/ma110',
  },
];
