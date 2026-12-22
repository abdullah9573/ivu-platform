# apps/web

The Next.js web app. Rules: the root `AGENTS.md` and `CONTRIBUTING.md` section 4. Handover guide for the frontend developer (setup, demo accounts, code map, task status): `docs/frontend-handover.md`.

Screen layouts: `Design/IVU portal UI design/README.md` (page images, and the route each one maps to) is the source of truth for layout; `Design/IVU design system/` is the source of truth for tokens and components.

## Commands

Run from the repository root.

- `pnpm --filter @ivu/web dev`: development server on http://localhost:3100, with mock data.
- `pnpm --filter @ivu/web test`: unit and component tests (Vitest, jsdom).
- `pnpm --filter @ivu/web check-types`
- `pnpm --filter @ivu/web lint`
- `pnpm test:e2e`: Playwright with axe (task 38) on the critical journeys, WCAG 2.2 AA, desktop, phone and reduced motion. It starts its own development server with mock data on port 3199 (`E2E_PORT` to change it), one browser at a time. First run: `pnpm --filter @ivu/web exec playwright install --only-shell chromium`.
- `pnpm --filter @ivu/web build`: production build. It has no mock data.

## Recipes

- A new API call goes in `src/lib/api.ts` and in `src/mocks/server.ts`; the type keeps them in step.
- The mock server decides permissions and the next status, as the real API will. Screens do not.
- A new list screen is one entry in `src/features/portals/resources.ts`.
- Money is a decimal string of minor units. Format it with `formatMinor`.
- A link that comes from data goes through `safeHref`.
- A new journey or screen state gets an axe check in `e2e/journeys.spec.ts` (`expectAccessible`); never disable an axe rule to make it pass.
- A page whose feature is not built yet goes in `src/features/later-phase/laterPhase.ts`: outside mock mode it shows an empty state; in mock mode staff and personal pages show the sample-data banner, public pages never do.
