// Fails the production build when mock sign-in or mock server code reaches its output (task 37,
// milestone 1 Decisions 23). Each marker is text that only the mock code has; the check first
// makes sure each one is still in the sources, so a renamed message cannot silently pass.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const MARKERS = [
  // The preview accounts (src/mocks/fixtures.ts).
  { text: 'staff@example.com', source: 'src/mocks/fixtures.ts' },
  // The mock server's second sign-in step (src/mocks/server.ts).
  { text: 'The code has 6 numbers', source: 'src/mocks/server.ts' },
  // The preview sign-in form (src/features/auth/PreviewLoginPage.tsx).
  { text: 'The preview accepts any 6 numbers', source: 'src/features/auth/PreviewLoginPage.tsx' },
];

for (const marker of MARKERS) {
  if (!readFileSync(path.join(root, marker.source), 'utf8').includes(marker.text)) {
    console.error(
      `check-no-mocks: "${marker.text}" is no longer in ${marker.source}; update the marker.`,
    );
    process.exit(1);
  }
}

/** Every file under a folder. */
function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full) : [full];
  });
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
  for (const marker of MARKERS) {
    if (text.includes(marker.text)) found.push(`${path.relative(root, file)}: "${marker.text}"`);
  }
}
if (found.length > 0) {
  console.error('check-no-mocks: the production build contains mock code:\n' + found.join('\n'));
  process.exit(1);
}
console.log('check-no-mocks: no mock sign-in or mock server in the build output.');
