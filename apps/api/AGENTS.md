# apps/api: IVU backend (NestJS modular monolith)

Commands (run from the repository root):

| Command | What it does |
|---|---|
| `pnpm --filter @ivu/api dev` | Start the API with watch mode (`nest start --watch`) |
| `pnpm --filter @ivu/api test` | Run Vitest tests |
| `pnpm --filter @ivu/api check-types` | Type check |
| `pnpm --filter @ivu/api build` | Compile to `dist/` |

Rules for this app:

- **Modules** live in `src/modules/<name>/`. Other code imports a module only through its `index.ts`. Modules never import the app shell (`src/main.ts`, `src/app.module.ts`). ESLint enforces both.
- **Relative imports** end in `.js` (ESM with `nodenext` resolution), even for `.ts` files.
- **Tests** sit next to the code as `*.spec.ts`. A module test boots only that module, not `AppModule`.
- **Settings:** every environment variable the app reads must be listed in `/.env.example` **and** declared in `/turbo.json` (`env` on the task that needs it). Turborepo removes undeclared variables before running a task.
