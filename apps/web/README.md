# @ivu/web

Next.js app for the IVU public site and the student, staff, franchise and HQ portals.
It is a thin layer over the NestJS API (architecture section 12, change 16): screens are client
components that call the API through TanStack Query. No business rule lives here, and hiding a
page is a convenience, never an access control. The API decides what each caller may do.

## Run

```sh
pnpm --filter @ivu/web dev      # http://localhost:3100, mock data
pnpm --filter @ivu/web test
pnpm --filter @ivu/web build
```

## Mock data and the real API

While the backend is unfinished, development answers every call from `src/mocks`. To use the real
API set `NEXT_PUBLIC_USE_MOCKS=false` and `NEXT_PUBLIC_API_BASE_URL` (see `.env.example`). A
production build never contains mock data, and refuses to start with mocks switched on. All calls
go through `src/lib/api.ts`, so a screen never builds a URL itself.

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

## Not done yet

Real sign-in (Keycloak, code flow with PKCE, Bearer token), real endpoints, file upload,
LiveKit and Mux, shadcn/ui components, Playwright and axe tests.

## Permissions

Menus and pages follow the permissions of the signed-in person in the active tenant, never role
names. Buttons on a record follow the `allowedActions` the server returns. The codes are in
`src/features/auth/permissions.ts`; what each screen needs from the API is in
`docs/screen-data.md`.
