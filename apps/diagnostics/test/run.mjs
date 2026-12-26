// Runs the unit tests: each test/*.test.ts bundled with esbuild (with the
// app's @shared and @main aliases) and run with Node. A test is plain
// asserts that throw on failure. No Electron: only code that doesn't need
// it is tested here. `npm test` from apps/diagnostics, or
// `npm run test:diagnostics` from the repo root.

import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const here = import.meta.dirname;
const src = resolve(here, '../src');
// Vite's `?raw` imports, and its `?nodeWorker` and `?modulePath` ones: no
// test starts a worker.
const workers = {
  name: 'workers',
  setup({ onResolve, onLoad }) {
    onResolve({ filter: /\?raw$/ }, ({ path, resolveDir }) => ({ path: join(resolveDir, path.slice(0, -'?raw'.length)), namespace: 'raw' }));
    onLoad({ filter: /.*/, namespace: 'raw' }, ({ path }) => ({ contents: readFileSync(path, 'utf-8'), loader: 'text' }));
    onResolve({ filter: /\?nodeWorker$/ }, ({ path }) => ({ path, namespace: 'worker' }));
    onResolve({ filter: /\?modulePath$/ }, ({ path }) => ({ path, namespace: 'module-path' }));
    onLoad({ filter: /.*/, namespace: 'module-path' }, () => ({ contents: "export default '';" }));
    onLoad({ filter: /.*/, namespace: 'worker' }, () => ({ contents: "export default () => { throw new Error('No workers in tests.'); };" }));
  }
};
const only = process.argv[2];
const tests = readdirSync(here).filter((name) => name.endsWith('.test.ts') && (!only || name.includes(only))).sort();
const out = mkdtempSync(join(tmpdir(), 'diagnostics-tests-'));

let failed = 0;
try {
  for (const name of tests) {
    const outfile = join(out, name.replace(/\.ts$/, '.cjs'));
    await build({
      entryPoints: [join(here, name)],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile,
      logLevel: 'warning',
      plugins: [workers],
      define: { __GOOGLE_CLIENT__: JSON.stringify({ client_id: 'demo.apps.googleusercontent.com', client_secret: 'mock' }) },
      // ssh2's native parts are optional: without them it uses Node's own.
      external: ['*.node'],
      alias: { '@shared': join(src, 'shared'), '@main': join(src, 'main'), electron: join(here, 'electron-stub.ts') }
    });
    const run = spawnSync(process.execPath, [outfile], { stdio: 'inherit' });
    if (run.status === 0) {
      console.log(`ok    ${name}`);
    } else {
      failed += 1;
      console.log(`FAIL  ${name}`);
    }
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}
console.log(`${tests.length - failed} of ${tests.length} passed`);
process.exit(failed ? 1 : 0);
