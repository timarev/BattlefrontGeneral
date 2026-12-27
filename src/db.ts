import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';

export type Db = pg.Pool;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Connects, retrying while PostgreSQL starts up (docker compose starts both at once). */
export async function connect(
  url: string,
  log: (m: string) => void
): Promise<Db> {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  pool.on('error', (err) => log(`idle database client error: ${err.message}`));
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query('SELECT 1');
      return pool;
    } catch (err) {
      if (attempt >= 30) throw err;
      log(
        `waiting for the database (${(err as Error).message}), attempt ${attempt}`
      );
      await sleep(2000);
    }
  }
}

/** Advisory lock id for migrations, so two instances starting at once take turns. */
const MIGRATION_LOCK = 0x42_47_45_4e; // "BGEN"

/** Applies `migrations/NNN_*.sql` that have not run yet, each in its own transaction. */
export async function migrate(db: Db, dir: string): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const client = await db.connect();
  try {
    // Session lock: held until unlocked, across the transactions below
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         name TEXT PRIMARY KEY,
         applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`
    );
    // Read under the lock: another instance may just have applied some
    const done = new Set(
      (await client.query<{ name: string }>('SELECT name FROM schema_migrations'))
        .rows.map((r) => r.name)
    );
    const applied: string[] = [];
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(join(dir, file), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [
          file,
        ]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
    }
    return applied;
  } finally {
    await client
      .query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK])
      .catch(() => {});
    client.release();
  }
}
