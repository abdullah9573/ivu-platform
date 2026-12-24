import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { postgresAdapter } from '@payloadcms/db-postgres';
import { lexicalEditor } from '@payloadcms/richtext-lexical';
import { buildConfig } from 'payload';
import { PUBLIC_CONTENT } from './collections/public-content';
import { usersCollection } from './collections/users';
import { readCmsSettings } from './config/cms-env';

// The public website's CMS (Milestone 1 task 33; SRS CMS-AWARD-04, FMS-04;
// architecture section 5: Payload, kept apart from academic data). Its own
// database and login role (CMS_DATABASE_URL), never the IVU database; the
// schema changes only through committed migrations run by the CMS migrator
// (`pnpm --filter @ivu/cms payload migrate`), never pushed at run time. No
// GraphQL (the REST API and the admin are enough), no uploads in the pilot
// (TODO(M1-10): media with the cloud storage), no telemetry. The admin runs
// on its own host (change 12) behind the WAF and its edge rules
// (TODO(M1-11), TODO(M1-12): the staging host and WAF; locally its own port).

const here = path.dirname(fileURLToPath(import.meta.url));
const settings = readCmsSettings();

export default buildConfig({
  secret: settings.payloadSecret,
  serverURL: settings.serverUrl,
  // Only the CMS's own origin may send credentialed requests.
  cors: [settings.serverUrl],
  csrf: [settings.serverUrl],
  admin: {
    user: 'users',
    meta: { titleSuffix: ' - IVU website' },
    // Typed, so the type check covers the generated map.
    importMap: { importMapFile: path.resolve(here, 'app/(payload)/admin/importMap.ts') },
  },
  collections: [usersCollection(settings.sessionSecret), ...PUBLIC_CONTENT],
  editor: lexicalEditor(),
  db: postgresAdapter({
    pool: { connectionString: settings.databaseUrl },
    push: false,
    migrationDir: path.resolve(here, 'migrations'),
  }),
  graphQL: { disable: true },
  telemetry: false,
  typescript: { autoGenerate: false },
});
