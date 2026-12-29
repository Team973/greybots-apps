// Picks the CI checks a change needs (.github/workflows/ci.yaml), from the
// files it touches. When unsure, a check runs.
//
//   node scripts/ci-affected.mjs <base> [head]    what would run, and why
//
// With $GITHUB_OUTPUT set, also writes the job lists the workflow reads. A
// missing base runs everything.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// What the npm checks use from the root devDependencies is everything but
// these (nothing in CI lints, formats or runs the Supabase CLI).
const notInCi = ['@rushstack/eslint-patch', '@vue/eslint-config-prettier', '@vue/eslint-config-typescript', 'eslint', 'eslint-plugin-vue', 'prettier', 'supabase'];

// Each check, and the job that runs it. A new app needs an entry here.
export const checks = {
  common: { job: 'node', path: 'packages/common' },
  greyscout: { job: 'node', path: 'apps/greyscout' },
  hub: { job: 'node', path: 'apps/hub' },
  juice: { job: 'node', path: 'apps/juice' },
  preflight: { job: 'node', path: 'apps/preflight' },
  workshop: { job: 'node', path: 'apps/workshop' },
  // Has its own test runner, so Vitest doesn't matter to it.
  diagnostics: { job: 'diagnostics', path: 'apps/diagnostics', unused: ['jsdom', 'vitest'] },
  'greyscout-util': { job: 'python', path: 'apps/greyscout/util', python: '3.10' },
  'juice-service': { job: 'python', path: 'apps/juice/service', python: '3.11' }
};

const all = Object.keys(checks);
const npmChecks = all.filter((c) => checks[c].job !== 'python');
const appsUsingCommon = npmChecks.filter((c) => c !== 'common' && c !== 'juice');

// The checks for a changed file: the first pattern that matches decides.
// Anything not listed runs every check.
const rules = [
  // CI itself.
  [/^\.github\/workflows\/ci\.yaml$/, all],
  [/^scripts\/ci-affected\./, all],
  // Nothing in CI reads these. Markdown inside an app's src/ can be part of
  // the app (Diagnostics' MCP skill is).
  [/^(\.github|\.claude|\.vscode|scripts|supabase)\//, []],
  [/^(\.gitignore|LICENSE|[^/]+\.md)$/, []],
  [/^(apps|packages)\/(?!.*\/src\/).*\.md$/, []],
  [/^apps\/(greyscout\/dist|juice\/deploy|workshop\/vision)\//, []],
  // Python kept in an app's folder.
  [/^apps\/greyscout\/util\//, ['greyscout-util']],
  [/^apps\/juice\/service\//, ['juice-service']],
  // The shared package: its tests, the test helpers (every Vitest suite), and
  // the rest, which every app that uses the package type-checks.
  [/^packages\/common\/test\//, ['common']],
  [/^packages\/common\/testing\//, npmChecks.filter((c) => c !== 'diagnostics')],
  [/^packages\/common\//, ['common', ...appsUsingCommon]],
  ...npmChecks.filter((c) => c !== 'common').map((c) => [new RegExp(`^${checks[c].path}/`), [c]])
];

// Not for the root package.json and lockfile: every check shares those, so
// what changed inside them decides (see affected).
export function checksForFile(file) {
  return (rules.find(([pattern]) => pattern.test(file)) ?? [null, all])[1];
}

const usesRootDependency = (check, name) => !notInCi.includes(name) && !checks[check].unused?.includes(name);

// Every package installed for a check, as "name version", with everything
// those need in turn.
export function installedFor(check, lock) {
  const found = new Set();
  const seen = new Set();

  const visit = (path, only = () => true) => {
    if (seen.has(path)) return;
    seen.add(path);
    const entry = lock.packages[path];
    // The app is new, or gone.
    if (!entry) return found.add(`${path} missing`);
    if (entry.link) return visit(entry.resolved);
    const { version, resolved, integrity } = entry;
    if (path.includes('node_modules/')) found.add([path.split('node_modules/').pop(), version, integrity ?? resolved].join(' '));
    const needs = { ...entry.peerDependencies, ...entry.optionalDependencies, ...entry.devDependencies, ...entry.dependencies };
    for (const [name, range] of Object.entries(needs)) {
      if (!only(name)) continue;
      const target = resolve(path, name, lock);
      if (target) visit(target);
      // Not installed (an optional one, or for another system).
      else found.add(`${name} ${range} missing`);
    }
  };

  visit('', (name) => usesRootDependency(check, name));
  visit(checks[check].path);
  return found;
}

// Where Node finds a package from here: the nearest node_modules upwards.
function resolve(from, name, lock) {
  for (let dir = from; ; dir = dir.slice(0, Math.max(0, dir.lastIndexOf('/')))) {
    const path = `${dir && `${dir}/`}node_modules/${name}`;
    if (lock.packages[path]) return path;
    if (!dir) return null;
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const changedKeys = (a = {}, b = {}) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !same(a[k], b[k]));

export function checksForLock(before, after) {
  // Written by a different npm, or settings that apply to everything.
  if (changedKeys(before, after).some((k) => k !== 'packages')) return npmChecks;
  const list = (check, lock) => [...installedFor(check, lock)].sort();
  return npmChecks.filter((check) => !same(list(check, before), list(check, after)));
}

// Changed dependencies show up in the lockfile too, but the ranges are
// compared here as well, so forgetting to update it doesn't skip the check.
export function checksForPackageJson(before, after) {
  const found = new Set();
  for (const key of changedKeys(before, after)) {
    const changed = changedKeys(before[key], after[key]);
    if (key === 'devDependencies') {
      for (const name of changed) npmChecks.filter((c) => usesRootDependency(c, name)).forEach((c) => found.add(c));
    } else if (key === 'scripts') {
      // Shortcuts for people, except Diagnostics' (its job uses them).
      if (changed.some((s) => /^(test|dist):diagnostics$/.test(s))) found.add('diagnostics');
    } else {
      npmChecks.forEach((c) => found.add(c));
    }
  }
  return [...found];
}

// { check: [why, ...] } for the checks to run. `read(when, file)` returns a
// JSON file as it was 'before' or is 'after'.
export function affected(files, read) {
  const why = {};
  const add = (list, reason) => list.forEach((c) => (why[c] ??= []).push(reason));
  for (const file of files) {
    if (file === 'package-lock.json') add(checksForLock(read('before', file), read('after', file)), file);
    else if (file === 'package.json') add(checksForPackageJson(read('before', file), read('after', file)), file);
    else add(checksForFile(file), file);
  }
  return why;
}

function main([base, head = 'HEAD']) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
  let why;
  try {
    // Both names of a moved file count.
    const files = git('diff', '--name-only', '--no-renames', '-z', base, head, '--').split('\0').filter(Boolean);
    why = affected(files, (when, file) => JSON.parse(git('show', `${when === 'before' ? base : head}:${file}`)));
  } catch (error) {
    console.log(`Can't tell what changed, so everything runs: ${error.message}`);
    why = Object.fromEntries(all.map((c) => [c, ['unknown changes']]));
  }

  for (const check of all) {
    const [first, ...rest] = why[check] ?? [];
    console.log(`${first ? 'run ' : 'skip'}  ${check}${first ? `  (${first}${rest.length ? ` and ${rest.length} more` : ''})` : ''}`);
  }

  if (process.env.GITHUB_OUTPUT) {
    const jobs = { node: [], python: [], diagnostics: [] };
    for (const name of all.filter((c) => why[c])) {
      const { job, path, python } = checks[name];
      jobs[job].push({ name, path, python });
    }
    for (const [job, list] of Object.entries(jobs)) appendFileSync(process.env.GITHUB_OUTPUT, `${job}=${JSON.stringify(list)}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
