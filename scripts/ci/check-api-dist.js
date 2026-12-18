// Fails the API build when test code reaches the build output (review of
// PR #17, M0-8). Test helpers under any testing/ folder can mint all-tenant
// scope or sign tokens, and spec files are tests, so neither may be in
// apps/api/dist/. tsconfig.build.json already excludes them; this check
// proves the output, so a future config change cannot ship them silently.
//
// Usage: node scripts/ci/check-api-dist.js [path/to/dist]
// Runs after `tsc` in the API's build script. No dependencies.
import { existsSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SPEC_FILE = /\.spec\.(?:js|d\.ts|js\.map|d\.ts\.map)$/;

function listFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(path));
    else files.push(path);
  }
  return files;
}

/** Relative paths of every file in `dist` that is test code, sorted. */
export function findForbiddenDistFiles(dist) {
  if (!existsSync(dist)) throw new Error(`build output not found: ${dist}`);
  return listFiles(dist)
    .map((file) => relative(dist, file).split(sep).join('/'))
    .filter((file) => file.split('/').slice(0, -1).includes('testing') || SPEC_FILE.test(file))
    .sort();
}

function main() {
  const dist = resolve(process.argv[2] ?? 'dist');
  const forbidden = findForbiddenDistFiles(dist);
  if (forbidden.length > 0) {
    console.error(`Test code found in the API build output ${dist}:`);
    for (const file of forbidden) console.error(`  - ${file}`);
    process.exit(1);
  }
  console.log(`API build output has no test code: ${dist}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
