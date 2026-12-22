// The check behind `check-no-mocks.mjs`, the build gate that fails the production build when mock
// sign-in, mock server code or preview data reaches its output (task 37, milestone 1 Decisions
// 23). Each marker is text that only the mock code has; the check first makes sure each one is
// still in the sources, so a renamed message cannot silently pass. `no-mocks.test.mjs` proves the
// gate fails on a leak.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** Text that only mock or preview code contains, and the source file that holds it. */
export const MARKERS = [
  // The preview accounts (src/mocks/fixtures.ts).
  { text: 'staff@example.com', source: 'src/mocks/fixtures.ts' },
  // The mock server's second sign-in step (src/mocks/server.ts).
  { text: 'The code has 6 numbers', source: 'src/mocks/server.ts' },
  // The preview sign-in form (src/features/auth/PreviewLoginPage.tsx).
  { text: 'The preview accepts any 6 numbers', source: 'src/features/auth/PreviewLoginPage.tsx' },
  // The preview catalog's recognition text (src/mocks/catalog-data.ts). Recognition text on the
  // live site comes only from the signed programme authorization (HEF-03, Decisions 16); approved
  // by the owner on PR #79, 2026-12-22.
  { text: 'preview awarding body', source: 'src/mocks/catalog-data.ts' },
];

/** Every file under a folder. */
function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full) : [full];
  });
}

/**
 * Checks the app at `root`: returns the problems found (an empty list means the build is clean).
 * A marker missing from its source is a problem too, so the check cannot pass by accident.
 */
export function checkNoMocks(root, markers = MARKERS) {
  for (const marker of markers) {
    const source = path.join(root, marker.source);
    if (!existsSync(source) || !readFileSync(source, 'utf8').includes(marker.text)) {
      return [`"${marker.text}" is no longer in ${marker.source}; update the marker.`];
    }
  }
  const output = path.join(root, '.next');
  // `.next/dev` belongs to the development server, which has mock mode on purpose.
  const devOutput = path.join(output, 'dev') + path.sep;
  const found = [];
  for (const file of files(output)) {
    if (file.startsWith(devOutput)) continue;
    if (!/\.(js|html|rsc|json|body)$/.test(file) || file.includes(`${path.sep}cache${path.sep}`))
      continue;
    const text = readFileSync(file, 'utf8');
    for (const marker of markers) {
      if (text.includes(marker.text))
        found.push(`the build contains mock code: ${path.relative(root, file)}: "${marker.text}"`);
    }
  }
  return found;
}
