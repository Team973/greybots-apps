// node --test scripts/ci-affected.test.mjs
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { affected, checks, checksForFile, checksForLock, checksForPackageJson, installedFor } from './ci-affected.mjs';

const root = new URL('../', import.meta.url);
const json = (file) => JSON.parse(readFileSync(new URL(file, root), 'utf8'));
const lock = json('package-lock.json');
const manifest = json('package.json');
const npmChecks = Object.keys(checks).filter((c) => checks[c].job !== 'python');
const usesCommon = ['common', 'diagnostics', 'greyscout', 'hub', 'preflight', 'workshop'];
const is = (actual, expected) => assert.deepEqual([...actual].sort(), [...expected].sort());

test('every app and package has a check', () => {
  const folders = ['apps', 'packages'].flatMap((dir) =>
    readdirSync(new URL(`${dir}/`, root)).map((name) => `${dir}/${name}`).filter((path) => existsSync(new URL(`${path}/package.json`, root)))
  );
  for (const path of folders) assert(Object.values(checks).some((c) => c.path === path), `${path} has no entry in checks`);
  for (const { path } of Object.values(checks)) assert(existsSync(new URL(path, root)), `${path} is gone`);
});

test('the apps said to use packages/common are the ones that do', () => {
  const uses = ({ dependencies, devDependencies }) => '@greybots/common' in { ...dependencies, ...devDependencies };
  is(npmChecks.filter((c) => c === 'common' || uses(json(`${checks[c].path}/package.json`))), usesCommon);
});

test('files run the checks that use them', () => {
  const cases = {
    'apps/hub/src/App.vue': ['hub'],
    'apps/diagnostics/test/run.mjs': ['diagnostics'],
    'apps/greyscout/src/main.ts': ['greyscout'],
    'apps/greyscout/util/match_schedule.py': ['greyscout-util'],
    'apps/juice/src/main.ts': ['juice'],
    'apps/juice/service/juice/api.py': ['juice-service'],
    'packages/common/src/lib/util.ts': usesCommon,
    'packages/common/package.json': usesCommon,
    'packages/common/test/data.test.ts': ['common'],
    'packages/common/testing/setup.ts': npmChecks.filter((c) => c !== 'diagnostics'),
    // Bundled into the app.
    'apps/diagnostics/src/main/mcp/skills/using-diagnostics/SKILL.md': ['diagnostics']
  };
  for (const [file, expected] of Object.entries(cases)) is(checksForFile(file), expected);
});

test('docs, the database and other workflows run nothing', () => {
  for (const file of ['readme.md', 'CONTRIBUTING.md', 'apps/hub/README.md', 'apps/preflight/docs/architecture.md', 'supabase/migrations/1_a.sql', '.github/workflows/update_data.yaml', 'scripts/build-part-sorter.sh', 'apps/greyscout/dist/index.html']) {
    is(checksForFile(file), []);
  }
});

test('CI changes and unknown files run everything', () => {
  for (const file of ['.github/workflows/ci.yaml', 'scripts/ci-affected.mjs', 'tsconfig.json', 'apps/new/src/main.ts', '.npmrc']) is(checksForFile(file), Object.keys(checks));
});

// The lockfile with one installed package at another version.
function bump(path) {
  const copy = structuredClone(lock);
  assert(copy.packages[path], `${path} isn't installed`);
  Object.assign(copy.packages[path], { version: '999.0.0', integrity: 'other' });
  return checksForLock(lock, copy);
}

test('a dependency runs only the apps it is installed for', () => {
  is(checksForLock(lock, structuredClone(lock)), []);
  is(bump('node_modules/electron'), ['diagnostics']);
  is(bump('node_modules/dexie'), ['preflight']);
  is(bump('node_modules/onnxruntime-web'), ['workshop']);
  is(bump('node_modules/vuedraggable'), ['greyscout', 'preflight']);
  // Through packages/common, and Juice's own.
  is(bump('node_modules/chart.js'), npmChecks);
  is(bump('node_modules/simple-statistics'), usesCommon);
  // One that is only needed by another package.
  is(bump('node_modules/onnxruntime-common'), ['workshop']);
});

test('shared tools run everything that uses them', () => {
  is(bump('node_modules/typescript'), npmChecks);
  is(bump('node_modules/vite'), npmChecks);
  is(bump('node_modules/vitest'), npmChecks.filter((c) => c !== 'diagnostics'));
  is(bump('node_modules/supabase'), []);
  is(checksForLock(lock, { ...lock, lockfileVersion: 4 }), npmChecks);
});

test('adding an app runs only its own check', () => {
  const before = structuredClone(lock);
  delete before.packages['apps/hub'];
  is(checksForLock(before, lock), ['hub']);
});

test('every dependency is found in the lockfile', () => {
  for (const check of npmChecks) {
    const { dependencies, devDependencies } = lock.packages[checks[check].path];
    const found = [...installedFor(check, lock)];
    for (const name of Object.keys({ ...dependencies, ...devDependencies }).filter((n) => n !== '@greybots/common')) {
      assert(found.some((f) => f.startsWith(`${name} `) && !f.endsWith(' missing')), `${check}: ${name}`);
    }
  }
});

test('the root package.json counts by what changed in it', () => {
  const changed = (change) => checksForPackageJson(manifest, { ...manifest, ...change });
  is(changed({}), []);
  is(changed({ scripts: { ...manifest.scripts, 'dev:hub': 'x' } }), []);
  is(changed({ scripts: { ...manifest.scripts, 'dist:diagnostics': 'x' } }), ['diagnostics']);
  is(changed({ devDependencies: { ...manifest.devDependencies, vite: '^6.0.0' } }), npmChecks);
  is(changed({ devDependencies: { ...manifest.devDependencies, prettier: '^4.0.0' } }), []);
  is(changed({ overrides: { vue: '3.0.0' } }), npmChecks);
});

test('a change with several files runs the checks of each', () => {
  is(Object.keys(affected(['readme.md', 'apps/hub/index.html', 'apps/juice/service/uv.lock'])), ['hub', 'juice-service']);
  is(Object.keys(affected(['package.json', 'package-lock.json'], (_, file) => json(file))), []);
});
