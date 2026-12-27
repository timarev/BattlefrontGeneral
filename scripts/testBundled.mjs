// Runs the tests on a Node built without TypeScript support (some distro
// packages: `node --test tests/*.test.ts` fails with ERR_NO_TYPESCRIPT).
// Bundles each test file with esbuild, then runs `node --test` on the bundles.
// Plain .mjs on purpose: this file must run where .ts cannot.
import { spawnSync } from 'node:child_process';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { build } from 'esbuild';

const files = (await readdir('tests')).filter((f) => f.endsWith('.test.ts')).sort();
// Inside the project, so the bundles' bare imports (pg, the MCP SDK) resolve
// from its node_modules; not in node_modules itself, which node --test skips
const out = '.test-bundles';
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await build({
  entryPoints: files.map((f) => join('tests', f)),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  outdir: out,
  outExtension: { '.js': '.mjs' },
  logLevel: 'error',
});
const r = spawnSync(
  process.execPath,
  ['--test', ...files.map((f) => join(out, `${basename(f, '.ts')}.mjs`))],
  { stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8' }
);
process.stdout.write(r.stdout ?? '');
// node --test exits 0 when it finds no files: count the tests that ran
// (TAP prints "# tests N", the spec reporter of newer Node "ℹ tests N")
const ran = Number(/^(?:#|ℹ) tests (\d+)/m.exec(r.stdout ?? '')?.[1] ?? 0);
if (!ran) console.error('No tests ran.');
process.exitCode = r.status || (ran ? 0 : 1);
