import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createHttpServer } from '../src/http.ts';
import type { Repo } from '../src/repo.ts';
import type { Runner } from '../src/runner.ts';
import { FakeRepo } from './fakes.ts';

const TOKEN = 'test-admin-token-1234';
let server: Server;
let base = '';
let root = '';
const repo = new FakeRepo();

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'bfg-http-'));
  // public/ and a sibling whose name starts the same (/…/public-x)
  await mkdir(join(root, 'public'));
  await mkdir(join(root, 'public-x'));
  await writeFile(join(root, 'public', 'index.html'), '<h1>panel</h1>');
  await writeFile(join(root, 'public-x', 'secret.txt'), 'secret');
  server = createHttpServer({
    repo: repo as unknown as Repo,
    runner: { isRunning: () => false } as unknown as Runner,
    adminToken: TOKEN,
    publicDir: join(root, 'public'),
    log: () => {},
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await rm(root, { recursive: true, force: true });
});

const api = (path: string, token = TOKEN) =>
  fetch(`${base}/admin/api/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

test('the admin API needs the token', async () => {
  assert.equal((await api('matches', 'wrong-token')).status, 401);
  assert.equal((await fetch(`${base}/admin/api/matches`)).status, 401);
});

test('the match list limit is checked, not passed to SQL as it came', async () => {
  for (const bad of ['-1', 'abc', '1.5', '0', '5000']) {
    const res = await api(`matches?limit=${bad}`);
    assert.equal(res.status, 400, `limit=${bad}`);
    assert.match((await res.json()).error, /limit/);
  }
  repo.listMatchesLimits.length = 0;
  assert.equal((await api('matches?limit=5')).status, 200);
  assert.equal((await api('matches')).status, 200);
  assert.deepEqual(repo.listMatchesLimits, [5, 200]);
});

test('broken percent-encoding in the path is a 400, not a 500', async () => {
  const res = await api('matches/%E0%A4%A');
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /percent-encoding/);
});

test('static files come only from the public directory', async () => {
  const ok = await fetch(`${base}/admin/`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), '<h1>panel</h1>');
  for (const path of [
    '/../public-x/secret.txt',
    '/%2e%2e/public-x/secret.txt',
    '/..%2fpublic-x/secret.txt',
  ]) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 404, path);
    assert.notEqual(await res.text(), 'secret');
  }
});
