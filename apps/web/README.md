# @ivu/web

Next.js app for the IVU public site and the student, staff, franchise and HQ portals.
It is a thin layer over the NestJS API (architecture section 12, change 16): screens are client
components that call the API through TanStack Query. No business rule lives here, and hiding a
page is a convenience, never an access control. The API decides what each caller may do.

New here? Read `docs/frontend-handover.md` first.

## Run

```sh
pnpm --filter @ivu/web dev      # http://localhost:3100, mock data
pnpm --filter @ivu/web test
pnpm --filter @ivu/web build
```

## Mock data and the real API

While the backend is unfinished, development answers every call from `src/mocks`. To use the real
API set `NEXT_PUBLIC_USE_MOCKS=false`, `NEXT_PUBLIC_API_BASE_URL` and `NEXT_PUBLIC_KEYCLOAK_ISSUER`,
and `NEXT_PUBLIC_FILES_UPLOAD_URL` for applicant document uploads (see `.env.example`); sign-in then goes through Keycloak, with tokens in memory only, so a reload
asks the person to sign in again (Keycloak remembers its own session). A
production build never contains mock data, and refuses to start with mocks switched on. All calls
go through `src/lib/api.ts`, so a screen never builds a URL itself.

Set `IVU_SITE_URL` (the site's public address, for example `https://www.example.edu`) on every
deployment: the public pages' canonical links are built from it, and without it they point at
`http://localhost:3100`.

## Layout

- `src/app`: routes only (one tiny file per page).
- `src/features/<area>`: the screens, by area (auth, public, student, classroom, staff, portals).
- `src/design-system`: components and CSS from the IVU design system. Tokens are generated:
  `pnpm --filter @ivu/web tokens` reads `Design/IVU design system/tokens.json` (the source of
  truth) and writes `src/styles/tokens.css` and the Tailwind theme `src/styles/theme.css`. Font
  sizes and control heights are rem (16px base), so the Text size control scales them. Fonts are
  self-hosted through `next/font` in `src/app/layout.tsx`.
- `src/lib`: API client, query hooks, formatting, route helpers.
- `src/mocks`: preview data with clearly fake names.

## Rules this app follows

- Money is a decimal string of whole minor units plus a currency code, never a float. Times are UTC, shown in the reader's zone.
- One primary button per screen. Sentence case. AI output carries the AI badge.
- Staff and HQ sign in with a second step. A person cannot approve their own request.
- Grade totals are computed in code. Students see released grades only.
- A request for something outside the caller's scope shows "not found", never "forbidden".

## The AI avatars on the home page

The home page hero is an animated live classroom scene (`src/features/public/ClassroomPreview.tsx`)
with no video (owner decisions 2026-12-21). Its AI professor and the four classmates, and the
AI lecturer and second AI professor further down the page, are AI-generated images, set in one
place: `HOME_PORTRAIT`, `CLASSMATES`, `LEARN_CARD_IMAGE` and `AI_PROFESSOR_2` in
`src/content/home.ts`. Sources and licences: `public/media/home/CREDITS.md`.

To change an avatar:

1. Use an image whose source page marks it as AI-generated and whose licence allows free
   commercial use (for example the Pixabay Content License). Never a photo of a real person.
2. Make WebP and AVIF files (the professor 4:5, at 400 and 640 wide; a classmate square, 192px),
   remove metadata (`cwebp -metadata none`, `avifenc --ignore-exif --ignore-xmp`) and put them in
   `apps/web/public/media/home/` with names starting `ai-`.
3. Update the entry in `src/content/home.ts` (paths must start with `/media/home/`; keep the alt
   text, which says the likeness is AI-generated) and add the row to `CREDITS.md`.
4. Run `pnpm --filter @ivu/web test` and look at the page at 1440px and 390px wide.

The scene's loop pauses off screen, in a hidden tab and with its Pause button; with reduced
motion it shows the final state. Motion helpers: `src/features/public/motion.ts` (no animation
library).

## Not done yet

Real endpoints for most screens (they still run on mock data; `docs/frontend-handover.md`
section 5), applicant identity upload, LiveKit and Mux, shadcn/ui components.

## Permissions

Menus and pages follow the permissions of the signed-in person in the active tenant, never role
names. Buttons on a record follow the `allowedActions` the server returns. The codes are in
`src/features/auth/permissions.ts`; what each screen needs from the API is in
`docs/screen-data.md`.
