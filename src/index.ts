import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { connect, migrate } from './db.ts';
import { createHttpServer } from './http.ts';
import { Repo } from './repo.ts';
import { Runner } from './runner.ts';

const log = (msg: string) =>
  console.log(`${new Date().toISOString()} [general] ${msg}`);

const port = Number(process.env.PORT ?? 5300);
const databaseUrl =
  process.env.DATABASE_URL ??
  'postgres://general:general@localhost:5433/battlefront_general';
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const migrationsDir = process.env.MIGRATIONS_DIR ?? here('../migrations');
const publicDir = process.env.PUBLIC_DIR ?? here('../public');

/** Tokens from the examples and the old compose default. */
const WEAK_TOKENS = new Set(['change-me', 'changeme', 'admin', 'dev', 'test']);

let adminToken = process.env.ADMIN_TOKEN ?? '';
if (!adminToken) {
  adminToken = randomBytes(18).toString('base64url');
  log(`ADMIN_TOKEN is not set; using a random one for this run: ${adminToken}`);
} else if (WEAK_TOKENS.has(adminToken) || adminToken.length < 12) {
  log(
    'WARNING: ADMIN_TOKEN is a default or shorter than 12 characters. Anyone ' +
      'who reaches this port can read the provider keys and run matches; set a ' +
      'long random token (e.g. `openssl rand -base64 24`).'
  );
}

// Last line of defence: a stray rejection is logged, not fatal. Node would
// otherwise end the process, and with it every running match.
process.on('unhandledRejection', (reason) =>
  log(`unhandled rejection: ${(reason as Error)?.stack ?? String(reason)}`)
);

const db = await connect(databaseUrl, log);
const applied = await migrate(db, migrationsDir);
log(
  applied.length
    ? `applied migrations: ${applied.join(', ')}`
    : 'database schema is up to date'
);

const repo = new Repo(db);
const runner = new Runner(repo, log);
const server = createHttpServer({ repo, runner, adminToken, publicDir, log });
server.listen(port, () =>
  log(`listening on :${port} (admin panel at http://localhost:${port}/admin)`)
);
await runner.resumeAll();

const shutdown = async (signal: string) => {
  log(`${signal}: stopping`);
  server.close();
  // Matches stay "running" in the database and resume on the next start
  await runner.stopAll();
  await db.end();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
