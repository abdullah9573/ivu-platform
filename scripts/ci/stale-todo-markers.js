// Lists follow-up markers that name a Milestone 1 task which has already
// merged (Milestone 2 task 1; AGENTS.md section 6: a follow-up names the
// task that resolves it, and a stale marker is a bug). A task counts as
// merged when a commit subject on the checked-out history ends with its id,
// as squash merges do: `feat(x): ... (M1-28) (#NN)`.
//
// Out of scope, by the task row:
// - applied migrations and the schema snapshot made from them: they cannot
//   change, so their markers are mapped in the decision log (2026-12-25);
// - apps/web: its markers are listed for the frontend developer (--web),
//   never edited by agents.
// A marker kept on purpose is listed in KEPT with the decision behind it.
//
// Usage: node scripts/ci/stale-todo-markers.js [--web]
// Exits 1 when a backend marker names a merged task. Needs the full git
// history (it refuses a shallow clone, where every task would look open).
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** A follow-up marker with a Milestone 1 task id. */
const MARKER = /\b(?:TODO|FIXME)\((M1-\d+[a-z]?)\)/g;

/** The task id at the end of a squash-merge subject, before an optional `(#NN)`. */
const SUBJECT_TASK = /\((M1-\d+[a-z]?)\)(?:\s*\(#\d+\))?\s*$/;

/** Paths whose markers this check never reports (see the header). */
const EXCLUDED = [
  /^apps\/api\/db\/migrations\//,
  /^apps\/api\/db\/schema\.snapshot\.sql$/,
  /^docs\//,
  // This check and its tests quote markers as data.
  /^scripts\/ci\/stale-todo-markers(?:\.test)?\.js$/,
];

/** Web paths, listed only with --web. */
const WEB = /^apps\/web\//;

/**
 * Markers kept on purpose although their task merged, by `path:id`, with
 * the decision that keeps them.
 */
export const KEPT = {
  'apps/api/src/modules/finance/refunds/application/refunds.ts:M1-29':
    'decision log 2026-12-25 (Milestone 2 task 6): the withdrawal day keeps TODO(M1-29) until the program-status task has an id',
};

/** The Milestone 1 task ids named at the end of the given commit subjects. */
export function mergedTasks(subjects) {
  const tasks = new Set();
  for (const subject of subjects) {
    const match = SUBJECT_TASK.exec(subject.trim());
    if (match !== null) tasks.add(match[1]);
  }
  return tasks;
}

/**
 * The markers of `lines` (`path:line:text`, as `git grep -n` prints them)
 * that name a merged task, split into backend, web and kept ones.
 */
export function classifyMarkers(lines, merged, kept = KEPT) {
  const result = { backend: [], web: [], kept: [] };
  for (const line of lines) {
    const [path, lineNo, ...rest] = line.split(':');
    if (path === undefined || lineNo === undefined || EXCLUDED.some((rule) => rule.test(path))) {
      continue;
    }
    for (const match of rest.join(':').matchAll(MARKER)) {
      const id = match[1];
      if (!merged.has(id)) continue;
      const entry = `${path}:${lineNo} ${id}`;
      if (WEB.test(path)) result.web.push(entry);
      else if (kept[`${path}:${id}`] !== undefined) result.kept.push(entry);
      else result.backend.push(entry);
    }
  }
  return result;
}

/** The repository root, so paths and the searched tree never depend on the current folder. */
let root;

function git(args) {
  root ??= execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function main(argv) {
  if (git(['rev-parse', '--is-shallow-repository']).trim() === 'true') {
    process.stderr.write('stale-todo-markers: needs the full git history, not a shallow clone\n');
    return 2;
  }
  const merged = mergedTasks(git(['log', '--format=%s']).split('\n'));
  let grep = '';
  try {
    grep = git(['grep', '--full-name', '-nE', '(TODO|FIXME)\\(M1-[0-9]+[a-z]?\\)']);
  } catch (error) {
    if (error.status !== 1) throw error; // 1: no match at all
  }
  const found = classifyMarkers(grep.split('\n').filter(Boolean), merged);
  for (const entry of found.kept) process.stdout.write(`kept by decision: ${entry}\n`);
  if (argv.includes('--web')) {
    for (const entry of found.web) process.stdout.write(`web (frontend developer): ${entry}\n`);
  }
  for (const entry of found.backend) process.stdout.write(`stale: ${entry}\n`);
  if (found.backend.length > 0) {
    process.stderr.write(
      `stale-todo-markers: ${found.backend.length} backend marker(s) name a merged task; re-tag each to the task that resolves it\n`,
    );
    return 1;
  }
  process.stdout.write('stale-todo-markers: no backend marker names a merged Milestone 1 task\n');
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
