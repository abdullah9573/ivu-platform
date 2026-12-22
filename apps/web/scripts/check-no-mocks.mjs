// Fails the production build when mock sign-in, mock server code or preview data reaches its
// output (task 37, milestone 1 Decisions 23); the check itself is in `no-mocks.mjs`. This file
// only runs it, always: no "is this the main module" test that could skip the gate and pass.
import path from 'node:path';
import { checkNoMocks } from './no-mocks.mjs';

const problems = checkNoMocks(path.resolve(import.meta.dirname, '..'));
if (problems.length > 0) {
  console.error('check-no-mocks:\n' + problems.join('\n'));
  process.exit(1);
}
console.log('check-no-mocks: no mock sign-in, mock server or preview data in the build output.');
