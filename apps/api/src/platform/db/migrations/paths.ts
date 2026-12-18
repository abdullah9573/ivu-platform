import { fileURLToPath } from 'node:url';

// apps/api/db/migrations, found from both src/platform/db/migrations (tests)
// and dist/platform/db/migrations (the built CLI): four levels up is apps/api.
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../../../db/migrations', import.meta.url));
