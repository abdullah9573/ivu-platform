/**
 * Everything the public home page says and shows, in one place, so the text and the AI professor
 * avatars can change without touching the screen code. How to change an avatar:
 * apps/web/README.md, "The AI avatars on the home page".
 *
 * Public page rules: no sample records (decision log 2026-12-20, safety conditions of owner
 * decision 9); the example lesson (its captions, the tutor question and answer), in the hero
 * scene and in the "How learning works" pictures, is labelled "Example lesson" (owner decisions
 * 2026-12-21); no invented numbers, dates or
 * testimonials; and no claim about the awarding body or recognition: each programme's
 * authorization decides those (HEF-03) and the wording waits for M1 Q-14. Live classes and the
 * tutor are described as how IVU teaches; the scene's "Live" pill belongs to that labelled example
 * (approved by the owner, decision log 2026-12-21), not a claim that a class is running now.
 */

/**
 * A file under `apps/web/public/media/home/`. Images are served from our own site, never a
 * vendor's address, so no visitor's IP address or page goes to an outside company (AGENTS.md
 * section 4).
 */
export type HomeMediaPath = `/media/home/${string}`;

/**
 * A photo on the home page. Photos of real people show studying only, never the AI professor or
 * an AI student;
 * each one is listed with its source and licence in `apps/web/public/media/home/CREDITS.md`
 * (owner decision 2026-12-21). Width and height are the file's own, so the browser keeps the
 * space before the image arrives (no layout shift).
 */
export interface HomeImage {
  src: HomeMediaPath;
  /** The same image at other widths, for `srcset`. Every path is under `/media/home/`. */
  srcSet: string;
  width: number;
  height: number;
  /** Says what the photo shows, never who the person is or that they study at IVU. */
  alt: string;
}

/** The small photo in the "Choose your path" collage: a real student, never labelled AI. */
export const LEARN_IMAGE: HomeImage = {
  src: '/media/home/study-desk-960.webp',
  srcSet: '/media/home/study-desk-480.webp 480w, /media/home/study-desk-960.webp 960w',
  width: 960,
  height: 1200,
  alt: 'A student types on a laptop at a library desk, with books beside the laptop.',
};

/** The closing band at the foot of the page. */
export const CLOSING = {
  title: 'Find the programme that fits you',
  text: 'See each programme’s fee and length, then apply online. Questions first? Our team will help.',
};

/**
 * An AI-generated likeness on the home page: an AI professor, the AI lecturer or an AI student,
 * in the hero scene, the "How learning works" pictures, the "Learn" card or the "What the AI
 * does" panel; each place also says on screen that the face is AI-generated. Never a
 * real person's photo (owner decisions 2026-12-21); every file is listed in `CREDITS.md` with its
 * page, the "AI generated" mark on that page and the licence.
 */
export interface AvatarMedia {
  /** WebP, the fallback. */
  src: HomeMediaPath;
  /** WebP at other widths, for `srcset`. Paths under `/media/home/`. */
  srcSet?: string;
  /** The same image as AVIF, for `<source type="image/avif">`. Paths under `/media/home/`. */
  avifSrcSet?: string;
  width: number;
  height: number;
  /** Alt text: it always says the likeness is AI-generated, so nobody takes it for a person. */
  alt: string;
}

/** The AI professor in the classroom scene: an AI-generated likeness (Pixabay, CREDITS.md). */
export const HOME_PORTRAIT: AvatarMedia = {
  src: '/media/home/ai-professor-640.webp',
  srcSet: '/media/home/ai-professor-400.webp 400w, /media/home/ai-professor-640.webp 640w',
  avifSrcSet: '/media/home/ai-professor-400.avif 400w, /media/home/ai-professor-640.avif 640w',
  width: 640,
  height: 800,
  alt: 'AI professor (an AI-generated likeness)',
};

/** Classmates in the scene's participant row: AI-generated likenesses, no names. */
export const CLASSMATES: readonly AvatarMedia[] = [1, 2, 3, 4].map((n) => ({
  src: `/media/home/ai-student-${n}.webp` as HomeMediaPath,
  avifSrcSet: `/media/home/ai-student-${n}.avif`,
  width: 192,
  height: 192,
  alt: 'A student (an AI-generated likeness)',
}));

/** A second AI professor, small, for the "What the AI does" panel. AI-generated (CREDITS.md). */
export const AI_PROFESSOR_2: AvatarMedia = {
  src: '/media/home/ai-professor-2.webp',
  avifSrcSet: '/media/home/ai-professor-2.avif',
  width: 192,
  height: 192,
  alt: 'AI professor (an AI-generated likeness)',
};

/** The image on the "Learn" card: an AI lecturer, AI-generated (CREDITS.md). */
export const LEARN_CARD_IMAGE: AvatarMedia = {
  src: '/media/home/ai-lecturer-800.webp',
  srcSet: '/media/home/ai-lecturer-480.webp 480w, /media/home/ai-lecturer-800.webp 800w',
  avifSrcSet: '/media/home/ai-lecturer-480.avif 480w, /media/home/ai-lecturer-800.avif 800w',
  width: 800,
  height: 500,
  alt: 'An AI lecturer in front of a world map (an AI-generated likeness)',
};

/** The parts of studying the "Study and records" card lists: labels only, no records. */
export const RECORD_STEPS: readonly string[] = ['Application', 'Enrolment', 'Fees', 'Certificate'];

/**
 * The example lesson the classroom scene plays: one line of captions per whiteboard step, then a
 * question to the AI tutor and its answer. Labelled "Example lesson" on screen; not a record.
 */
export const EXAMPLE_LESSON = {
  title: 'Data structures: hash tables',
  captions: [
    'Today: how a computer finds things fast.',
    'First, the key goes into a hash function.',
    'The function turns the key into a number.',
    'That number is the place to look: place 3.',
  ],
  question: 'Why does "apple" always land in place 3?',
  answer: 'The hash function gives the same number for the same key, so it is always found there.',
  /** An earlier exchange with the tutor, shown from the start so the chat is never empty. */
  earlier: {
    question: 'What is a hash table for?',
    answer: 'It stores items so you can find one fast by its key.',
  },
  /** Suggested questions the tutor offers in a quiet moment. */
  suggestions: ['Show me an example', 'What if two keys clash?'],
} as const;

/**
 * The hero sentence (at most 25 words). Results: academics oversee them and authorize their
 * release (AI-ASSESS-07, LMS-EXAM-06), not approve each one.
 */
export const HERO_TEXT =
  'Live classes with AI professors, an AI tutor any time, online or at a learning centre where available. Real academics oversee results and decide awards.';

/** One block of the whiteboard: blue = input, amber = process, green = result. */
export interface BoardStep {
  kind: 'input' | 'process' | 'result';
  text: string;
  sub?: string;
}

/** The whiteboard of the example lesson, in the order the professor draws it. */
export const EXAMPLE_BOARD: readonly BoardStep[] = [
  { kind: 'input', text: 'Key', sub: '"apple"' },
  { kind: 'process', text: 'Hash function', sub: 'h("apple")' },
  { kind: 'result', text: 'Place 3' },
];

/** The professor's handwritten note on the whiteboard. */
export const EXAMPLE_BOARD_NOTE = 'same key, same place';

/**
 * A short line above the hero title: what kind of place IVU is, in plain words. It says IVU is
 * open only where approved, never "worldwide": enrolment is blocked in any unapproved country
 * (REG-01, REG-02).
 */
export const HERO_EYEBROW = 'One online university, open in approved countries';

/** Three proof points under the hero buttons: how IVU works, not numbers (none are verified). */
export const HERO_POINTS: readonly string[] = [
  'Live classes with captions',
  'An AI tutor at any hour',
  'Results released by IVU academics',
];

/**
 * "One university, three parts": the Learning, Campus and Franchise sides of IVU, one line each,
 * with a link to read more.
 */
export const PARTS: readonly {
  icon: 'book' | 'card' | 'home';
  title: string;
  text: string;
  href: string;
  action: string;
}[] = [
  {
    icon: 'book',
    title: 'Learn',
    text: 'Live classes with AI professors, an AI tutor, exams and virtual labs.',
    href: '/programmes',
    action: 'See the programmes',
  },
  {
    icon: 'card',
    title: 'Study and records',
    text: 'Apply, enrol, pay fees, and keep your records and certificates in one place.',
    href: '/application-status',
    action: 'Follow an application',
  },
  {
    icon: 'home',
    title: 'Learning centres',
    text: 'Study online or, where available, at an IVU-approved learning centre, held to one standard.',
    href: '/centres',
    action: 'Find a learning centre',
  },
];

/** The three steps of "How learning works". */
export const HOW_LEARNING_WORKS: readonly { title: string; text: string }[] = [
  {
    title: 'Join a live class with your AI professor',
    text: 'The AI professor explains, draws on the whiteboard and answers your questions, with captions on from the start.',
  },
  {
    title: 'Practise any time with your AI tutor',
    text: 'Ask about the lesson at any hour. The tutor helps you learn and cannot see your exam questions.',
  },
  {
    title: 'Real academics oversee your marks',
    text: 'IVU academics oversee marking, approve the release of results, hear appeals and decide awards.',
  },
];

/** "People stay in charge" (SRS §2 and AI-ASSESS-07: AI proposes, people decide). */
export const IN_CHARGE =
  'AI teaches and helps. People decide high-stakes grades, appeals and awards, and every AI answer is labelled as AI.';

/** What the AI does at IVU. It proposes marks; it never releases them (AI-ASSESS-07). */
export const AI_DOES: readonly string[] = [
  'Teaches live classes and draws on the whiteboard',
  'Answers your questions any time as your tutor',
  'Suggests marks for routine work and shows its reasons',
];

/** What people at IVU decide (LMS-EXAM-05, LMS-EXAM-06, AI-ASSESS-07, HEF-04). */
export const PEOPLE_DECIDE: readonly string[] = [
  'Set the curriculum and the marking rules',
  'Moderate marks and approve the release of results',
  'Hear appeals and decide high-stakes grades and awards',
];

/** The two ways into IVU: as a student or as a learning-centre partner. */
export const PATHS: readonly {
  id: string;
  title: string;
  text: string;
  href: string;
  action: string;
  image: HomeImage;
}[] = [
  {
    id: 'path-students',
    title: 'For students',
    text: 'See each programme’s fee and length, then apply online in a few short steps.',
    href: '/programmes',
    action: 'Find a programme',
    image: {
      src: '/media/home/path-student-1200.webp',
      srcSet: '/media/home/path-student-600.webp 600w, /media/home/path-student-1200.webp 1200w',
      width: 1200,
      height: 800,
      alt: 'A student studies on a laptop, sitting on outdoor steps.',
    },
  },
  {
    id: 'path-partners',
    title: 'For learning-centre partners',
    text: 'Run an IVU learning centre in your city or country. IVU HQ provides the programmes and the AI classroom.',
    href: '/franchise-opportunities',
    action: 'See how partnership works',
    image: {
      src: '/media/home/path-centre-1200.webp',
      srcSet: '/media/home/path-centre-600.webp 600w, /media/home/path-centre-1200.webp 1200w',
      width: 1200,
      height: 800,
      alt: 'Students work on laptops at tables in a bright study room.',
    },
  },
];

/**
 * The trust strip: how IVU is designed, not a claim that every feature runs today, and nothing
 * about the awarding body or recognition.
 */
export const TRUST: readonly { icon: 'check' | 'info' | 'help'; title: string; text: string }[] = [
  {
    icon: 'check',
    title: 'Your record stays with IVU',
    text: 'IVU HQ keeps your academic record. A local learning centre cannot change your marks or your award.',
  },
  {
    icon: 'info',
    title: 'Ask before you pay',
    text: 'Ask us which body awards a programme and whether its recognition has limits. We never claim recognition that is not confirmed.',
  },
  {
    icon: 'help',
    title: 'Accessible by design',
    text: 'Classes are designed with captions on by default and a text-only mode for weak internet. Every page has a text size control.',
  },
];
