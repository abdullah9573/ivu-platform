import { defineConfig } from 'drizzle-kit';

// drizzle-kit is a DRAFT tool here (database design D20): migrations are
// SQL-first and hand-reviewed in db/migrations/<schema>/. `pnpm --filter
// @ivu/api db:draft` writes SQL generated from the Drizzle table definitions
// to db/drafts/ (git-ignored); copy the parts you need into a new migration
// file, then add what drizzle-kit cannot express (RLS, FORCE, policies,
// grants, partitioning, triggers, xid8 defaults, column classifications).
// No database connection is configured: drafts never touch a database.
export default defineConfig({
  dialect: 'postgresql',
  schema: ['./src/modules/*/**/infrastructure/*.schema.ts', './src/platform/**/*.schema.ts'],
  out: './db/drafts',
});
