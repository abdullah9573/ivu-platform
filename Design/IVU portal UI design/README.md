# IVU portal UI design: screen designs

The owner's screen designs for every IVU portal, one JPEG per PDF page. The owner made the Design folder the source of truth on 2026-12-21 (`docs/00-decision-log.md`).

## The rule

- **These screens are the source of truth for layout:** what is on each screen, where it sits, the order of sections, the menu, the words, and the phone layout.
- **`Design/IVU design system/` is the source of truth for tokens and components:** colour, type, spacing, radius, and the components and their usage rules.
- Where `apps/web` differs from either, the Design folder wins. Where the two Design sources seem to disagree, ask the owner.
- The people, numbers and centres in the designs are sample data. Never copy them into code as real data; mock data lives in `apps/web/src/mocks/`.

## Deviations from the designs

Follow these rules where they differ from the images. The images stay unchanged.

- **AI persona names (owner decision 2026-12-21):** AI professor and agent personas use invented names that do not refer to real people. The names Codd, Knuth and Ada in the screen designs (for example pages 07-03, 08-02 and 08-05) are placeholders. Use Prof. Aria, Prof. Nova and Prof. Orin instead: Ada → Aria, Codd → Nova, Knuth → Orin. The same rename is applied in `Design/IVU design system/components/Avatar/preview.html` (Ada → Aria) and in the `apps/web` mock data and tests.

## About the files

- Rendered from the owner's eight PDFs (`IVU portal UI design - N. <name>.pdf`) with `pdftoppm -jpeg -r 110`, then saved by `sips` at JPEG quality 80, at most 1600 px wide. Pages smaller than 1600 px at 110 dpi (the A4 pages and the phone screens) keep their rendered width.
- **The original PDFs are not in git.** Together they are about 56 MB, over the 25 MB limit set for this folder. The owner keeps them; ask the owner for the PDF when you need to zoom or copy text.
- Some A4 pages in 01 and 02 are a continuation of the page before (a long page split across PDF pages).
- Page 02-11 and 02-12 show the public home page in Arabic, right to left. That text lives only in the image; any Arabic strings for the app go in `locales/`, never in code or docs.

## Page index

"Route in apps/web" is the best match on the day these images were added (2026-12-21). "Not built yet" means there is no matching route; "nearest" names the closest existing screen.

### 01-overview-and-personas

| Page | Title | Route in apps/web |
|---|---|---|
| [01](01-overview-and-personas/page-01.jpg) | A portal people can use without asking for help: design foundation, the seven screen rules, personas | Reference for every screen |
| [02](01-overview-and-personas/page-02.jpg) | Personas (continued), colour, type and controls | Reference; tokens are in `Design/IVU design system/` |
| [03](01-overview-and-personas/page-03.jpg) | Student portal side menu | Portal layout, `src/app/(portals)` (menu in `src/features/auth/portals.ts`) |
| [04](01-overview-and-personas/page-04.jpg) | Clickable prototype: demo guide by person | Reference |
| [05](01-overview-and-personas/page-05.jpg) | Demo guide (continued) and links for developers | Reference |
| [06](01-overview-and-personas/page-06.jpg) | Design review log (11 December 2026) | Reference |
| [07](01-overview-and-personas/page-07.jpg) | Screen states: empty, no results, loading, error, offline, AI not available | Every screen (shared empty, loading and error components) |
| [08](01-overview-and-personas/page-08.jpg) | SRS coverage, requirement by requirement (checked 20 December 2026) | Reference |
| [09](01-overview-and-personas/page-09.jpg) | SRS coverage (continued): online classroom, exams | Reference |
| [10](01-overview-and-personas/page-10.jpg) | SRS coverage (continued): exams, labs | Reference |
| [11](01-overview-and-personas/page-11.jpg) | SRS coverage (continued): security, quality targets | Reference |
| [12](01-overview-and-personas/page-12.jpg) | SRS coverage (continued): operations, franchise finance | Reference |
| [13](01-overview-and-personas/page-13.jpg) | SRS coverage (continued): higher-education framework | Reference |

### 02-public-site-and-sign-in

| Page | Title | Route in apps/web |
|---|---|---|
| [01](02-public-site-and-sign-in/page-01.jpg) | Public home: "A university that comes to you." | `/` |
| [02](02-public-site-and-sign-in/page-02.jpg) | Public home (continued): the four things everyone asks us first | `/` |
| [03](02-public-site-and-sign-in/page-03.jpg) | Public home (continued): online everywhere, a centre near you | `/` |
| [04](02-public-site-and-sign-in/page-04.jpg) | Programmes | `/programmes` |
| [05](02-public-site-and-sign-in/page-05.jpg) | Programme page: BSc (Hons) Computer Science | `/programmes/[id]` |
| [06](02-public-site-and-sign-in/page-06.jpg) | Programme page (continued): fees and funding, how to apply | `/programmes/[id]` |
| [07](02-public-site-and-sign-in/page-07.jpg) | Study centres | `/centres` |
| [08](02-public-site-and-sign-in/page-08.jpg) | Public site footer | Public layout, `src/app/(public)` |
| [09](02-public-site-and-sign-in/page-09.jpg) | How learning works: "AI teaches. People decide." | Not built yet |
| [10](02-public-site-and-sign-in/page-10.jpg) | How learning works (continued): who does what | Not built yet |
| [11](02-public-site-and-sign-in/page-11.jpg) | Public home in Arabic, right to left | Not built yet (`/` with an Arabic locale) |
| [12](02-public-site-and-sign-in/page-12.jpg) | Public home in Arabic (continued) | Not built yet (`/` with an Arabic locale) |
| [13](02-public-site-and-sign-in/page-13.jpg) | Public home on a phone | `/` (phone width) |
| [14](02-public-site-and-sign-in/page-14.jpg) | Sign in: "Welcome back" | `/login` (and `/reset-password`) |
| [15](02-public-site-and-sign-in/page-15.jpg) | Apply to open an IVU study centre | Nearest: `/franchise-opportunities`; the step form is not built yet |
| [16](02-public-site-and-sign-in/page-16.jpg) | Check an IVU certificate | `/verify` |
| [17](02-public-site-and-sign-in/page-17.jpg) | Application, step 4: documents and identity | `/apply/[id]` |
| [18](02-public-site-and-sign-in/page-18.jpg) | Conditional offer and application progress | `/offer/[ref]` and `/application-status` |

### 03-student-portal

| Page | Title | Route in apps/web |
|---|---|---|
| [01](03-student-portal/page-01.jpg) | Student home: "Good morning, Sara" | `/app` |
| [02](03-student-portal/page-02.jpg) | Live AI class: Lesson 7, hash tables | `/live/[id]` (recorded lesson: `/app/courses/[id]/lessons/[lessonId]`) |
| [03](03-student-portal/page-03.jpg) | Assignments and exams | Not built yet (nearest: the Assignments tab of `/app/courses/[id]`) |
| [04](03-student-portal/page-04.jpg) | Grades and feedback | `/app/grades` |
| [05](03-student-portal/page-05.jpg) | Fees and payments | `/app/fees` |
| [06](03-student-portal/page-06.jpg) | Exam: Data Structures midterm | `/exam/[id]` |
| [07](03-student-portal/page-07.jpg) | Request a grade review | `/app/grades` (appeal dialog) |
| [08](03-student-portal/page-08.jpg) | Profile and settings, with accessibility | `/app/profile` |
| [09](03-student-portal/page-09.jpg) | Enrol for Semester 4 | `/app/enrolment` |
| [10](03-student-portal/page-10.jpg) | Library | `/app/courses/library` |
| [11](03-student-portal/page-11.jpg) | Graduation and certificates | Not built yet |
| [12](03-student-portal/page-12.jpg) | Help and support | `/app/help` |
| [13](03-student-portal/page-13.jpg) | Practice lab: Lab 7, build a hash table | `/app/courses/labs` |
| [14](03-student-portal/page-14.jpg) | Course discussion | `/app/courses/discussions` |
| [15](03-student-portal/page-15.jpg) | Internships and careers | Not built yet |
| [16](03-student-portal/page-16.jpg) | Timetable | `/app/timetable` |
| [17](03-student-portal/page-17.jpg) | Requests | `/app/requests` |
| [18](03-student-portal/page-18.jpg) | Degree planner | Not built yet |
| [19](03-student-portal/page-19.jpg) | My research project | Not built yet |

### 04-teacher-portal

There is no teacher portal in `apps/web` yet; the nearest screens are in the staff portal.

| Page | Title | Route in apps/web |
|---|---|---|
| [01](04-teacher-portal/page-01.jpg) | Teacher home: "Good afternoon, Dr. Hughes" | Not built yet (nearest: `/staff`) |
| [02](04-teacher-portal/page-02.jpg) | Review an AI mark: midterm essay, candidate 4471 | `/staff/moderation/[id]` (queue: `/staff/moderation`) |
| [03](04-teacher-portal/page-03.jpg) | Course: Data Structures CS-210 | Not built yet |
| [04](04-teacher-portal/page-04.jpg) | Appeal: Databases Quiz 3, question 4 | `/staff/appeals/[id]` (list: `/staff/appeals`) |
| [05](04-teacher-portal/page-05.jpg) | Question bank | Not built yet |

### 05-registry-and-exam-board

| Page | Title | Route in apps/web |
|---|---|---|
| [01](05-registry-and-exam-board/page-01.jpg) | Results release | `/staff/release` |
| [02](05-registry-and-exam-board/page-02.jpg) | Awards and graduation | Not built yet |
| [03](05-registry-and-exam-board/page-03.jpg) | Curriculum versions: BSc (Hons) Computer Science | Not built yet |
| [04](05-registry-and-exam-board/page-04.jpg) | Exam timetable | Not built yet |
| [05](05-registry-and-exam-board/page-05.jpg) | Academic quality: AI markers, integrity cases, results by centre | Not built yet |

### 06-staff-portal

| Page | Title | Route in apps/web |
|---|---|---|
| [01](06-staff-portal/page-01.jpg) | Applications (staff portal home) | Not built yet (nearest: `/staff`) |
| [02](06-staff-portal/page-02.jpg) | Finance | `/staff/finance` |
| [03](06-staff-portal/page-03.jpg) | Users and roles | Not built yet |
| [04](06-staff-portal/page-04.jpg) | Student record: Sara Ahmed | Nearest: `/staff/records` (list only; the record page is not built yet) |
| [05](06-staff-portal/page-05.jpg) | Website editor: BS Computer Science page | Not built yet |
| [06](06-staff-portal/page-06.jpg) | People and purchasing | Not built yet |

### 07-franchise-and-hq

The design calls the franchise portal "Centre portal" and the HQ portal "HQ console".

| Page | Title | Route in apps/web |
|---|---|---|
| [01](07-franchise-and-hq/page-01.jpg) | Centre dashboard: Dubai Knowledge Park centre | `/franchise` |
| [02](07-franchise-and-hq/page-02.jpg) | HQ network overview | `/hq` |
| [03](07-franchise-and-hq/page-03.jpg) | AI agent: Prof. Codd | Not built yet |
| [04](07-franchise-and-hq/page-04.jpg) | Leads and students | `/franchise/leads` |
| [05](07-franchise-and-hq/page-05.jpg) | Country launch: Saudi Arabia | Nearest: `/hq/authorizations` |
| [06](07-franchise-and-hq/page-06.jpg) | Compliance and contract (centre) | Nearest: `/franchise/quality` |
| [07](07-franchise-and-hq/page-07.jpg) | Franchise applications | `/hq/applications` and `/hq/applications/[id]` |
| [08](07-franchise-and-hq/page-08.jpg) | Royalty settlements | `/hq/settlements` (centre side: `/franchise/settlements`) |
| [09](07-franchise-and-hq/page-09.jpg) | Security and privacy | Not built yet |
| [10](07-franchise-and-hq/page-10.jpg) | Centre and rooms | `/franchise/centres` |
| [11](07-franchise-and-hq/page-11.jpg) | Centre staff | `/franchise/staff` |
| [12](07-franchise-and-hq/page-12.jpg) | Support cases (centre) | Not built yet (nearest: `/staff/support`) |
| [13](07-franchise-and-hq/page-13.jpg) | Exam session: Statistics I final (invigilation) | Not built yet |
| [14](07-franchise-and-hq/page-14.jpg) | Territories | `/hq/territories` |
| [15](07-franchise-and-hq/page-15.jpg) | Franchises, from first enquiry to closure | Not built yet (nearest: `/hq/contracts`) |
| [16](07-franchise-and-hq/page-16.jpg) | Brand and claims | Not built yet (centre brand kit: `/franchise/centres/brand-assets`) |

### 08-phone-screens

| Page | Title | Route in apps/web |
|---|---|---|
| [01](08-phone-screens/page-01.jpg) | Student home on a phone: "Hi Sara" | `/app` (phone width) |
| [02](08-phone-screens/page-02.jpg) | AI tutor chat: Prof. Ada | `/app/tutor` |
| [03](08-phone-screens/page-03.jpg) | Teacher home on a phone | Not built yet |
| [04](08-phone-screens/page-04.jpg) | Review an AI mark on a phone | `/staff/moderation/[id]` (phone width) |
| [05](08-phone-screens/page-05.jpg) | Live class on a phone | `/live/[id]` (phone width) |
| [06](08-phone-screens/page-06.jpg) | Assignments and exams on a phone | Not built yet |
| [07](08-phone-screens/page-07.jpg) | Grades on a phone | `/app/grades` (phone width) |
| [08](08-phone-screens/page-08.jpg) | Fees and payments on a phone | `/app/fees` (phone width) |
