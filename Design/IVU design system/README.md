# IVU design system

The design system for **Imperial Virtual University (IVU)**: the campus portal, the learning portal with AI professors, and the franchise portals. It is built for people of every age and skill. A first-time student, a 60-year-old professor and a franchise owner must all understand a screen without asking anyone.

## Principles

These come from Apple's Human Interface Guidelines, the GOV.UK Design System and Cursor's icon system.

1. **One job per screen, and it comes first.** The most important task sits at the top left, in an `Up next` block (`NextStepCard`). One `primary` button per screen; everything else is a secondary button or a link.
2. **Space and lines, not boxes.** Groups are separated by white space (8px scale) and a hairline (`line`). Use a boxed surface only for things that are truly separate: alerts, dialogs, the live class stage, the whiteboard.
3. **Show less, then let people open more.** Home screens show today and this week. Full lists, history and settings are one click away.
4. **Words first, icons second.** Every menu item and button has a written label. Seven menu items at most per role.
5. **Status is a word.** `StatusChip` is coloured text with a small square, never a pastel pill.
6. **Readable for every age.** Body 16px, controls 44px high (`control-height`), WCAG 2.2 AA contrast, a Text size control on every page.
7. **AI is always labelled, people decide.** Anything an AI wrote or marked carries an `AIBadge` and shows if a person checked it. Sage (`ai`) is for AI only.

## Voice and content

- Plain, short English. Write for a reader with English as a second language.
- Sentence case for everything: titles, buttons, menu items ("Fees and payments", not "Fees & Payments").
- Buttons start with a verb and say what happens: "Submit my work", "Approve refund", "Send decision".
- Say what will happen next after important actions: "You will get an email receipt."
- Dates in full and with the time zone the user sees: "Thu 18 Dec, 10:00 (your time)".
- Money with its currency code: "PKR 85,000", "AED 41,200".
- Never blame the user. Errors say what to do: "This code is too short. It has 12 characters, like IVU-7K2M-94QD."
- No exclamation marks except in whiteboard notes. No emoji.

## Colour

- `page` (white) behind everything. Content sits on it directly. The side menu uses the warm `surface-sunken`. No shadows, no card grids.
- `primary` (navy) is for the main action, the active menu item and links. One primary button per view.
- `ai` (deep sage) is for AI only: AI labels, AI avatars, AI answers (`ai-soft`). AI buttons are outlined, so they never compete with the main button.
- Status colours (`success`, `warning`, `danger`) colour a word plus an 8px square. The `-soft` tints are only for alert banners.
- Text: `ink` for titles and body, `ink-secondary` for table cells, `ink-muted` for hints. All pass 4.5:1 on `page` and `surface`.
- `stage` is the dark area behind the AI professor and code, with `on-stage` text.
- The `wb-` colours are only for the live whiteboard: blue = input, amber = process, green = result, `wb-note` for handwriting.

## Type

- **Newsreader** (`serif`) for page titles and the public site: it gives the academic feel. One `page-title` per screen.
- **Atkinson Hyperlegible Next** (`sans`) for all interface text. It was designed for readers with low vision, so letters like I, l and 1 never get confused. `body` is 16px; nothing used for reading is smaller than 14px.
- **Caveat** (`hand`) only for the AI professor's whiteboard notes.
- Sentence case everywhere. No uppercase labels and no letter-spacing.
- Load the fonts with:
  `https://fonts.googleapis.com/css2?family=Atkinson+Hyperlegible+Next:wght@400;500;600;700&family=Newsreader:opsz,wght@6..72,500;6..72,600&family=Caveat:wght@600&display=swap`

## Layout

- Desktop: side menu (`sidebar-width` 248px) plus content up to `content-max` (1120px), page padding 48px.
- Top bar on every page: breadcrumb, search, Text size, Help, notifications.
- Spacing on an 8px scale: 8 inside a row, 16 between rows, 40 between groups. A group is a heading with a hairline under it, then its rows.
- Corners are small: `radius-md` (4px) for buttons and inputs, `radius-lg` (6px) for alerts and dialogs, `radius-xl` (8px) for the stage and whiteboard. `radius-pill` is for avatars only.
- Tabs are underlined text, not pills. Tables have no header band: a dark line under the column names, hairlines between rows.
- Phones: the side menu becomes a bottom bar of 5 items; tables scroll sideways inside their box; buttons stretch full width.
- Focus mode: the live class and the exam room hide the side menu and give a clear way out ("Leave class", "Finish exam").

## Icons and logo

Icons are drawn on one 24px grid with a 1.5 stroke, round caps and round joins, in the current text colour, always next to a word. No decoration and no filled tiles behind icons (Cursor icon rules). The logo is a placeholder wordmark, "Imperial Virtual University" set in Newsreader in `primary`. Replace it with the real logo when the brand is final.

## Accessibility

- Every control is a real `button`, `a`, `input` or `select`, at least 44px high.
- Focus ring: 2px `focus` outline with a 2px gap, on every interactive element.
- Live captions on by default in classes; text-only chat mode for weak internet.
- Status is never shown by colour alone. Icon-only buttons have an `aria-label`.

## Using the components

Components are in `components/bundle.js` as `window.IVU` and need React 18 on the page. Styles are in `components/bundle.css` and use the tokens as CSS variables (`var(--primary)`). Props are documented in `components/index.d.ts` and each component's guidelines.

## Not designed yet

A dark theme, an Arabic right-to-left layout, and the final logo.
