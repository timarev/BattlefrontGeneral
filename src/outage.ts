import { isBadKey, type GameClient, type ToolResult } from './mcp.ts';

/** Waits `ms`, or less when `signal` aborts first. */
export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

export interface Outage {
  budgetMs: number;
  baseMs: number;
}

/**
 * How long a match rides out an unreachable game server (a restart, a network
 * blip) before it fails, and the first backoff step.
 */
export const DEFAULT_OUTAGE: Outage = { budgetMs: 10 * 60_000, baseMs: 2000 };

/**
 * The server's answer when a tool broke down inside (its database was away,
 * say). It comes as a tool error, like a refusal, but it is an outage.
 */
const INTERNAL_FAILURE = 'The server failed to handle that request.';

/**
 * Whether waiting cannot help: the server understood the request and turned it
 * down (a rejected key, a wrong address, no such game).
 */
function isFinal(err: unknown): boolean {
  if (isBadKey(err)) return true;
  const { code, status } = err as { code?: unknown; status?: unknown };
  const http = typeof status === 'number' ? status : code;
  return (
    typeof http === 'number' &&
    http >= 400 &&
    http < 500 &&
    http !== 408 &&
    http !== 429
  );
}

export interface PatienceOptions {
  /** What is being asked, for the log. */
  what: string;
  signal: AbortSignal;
  log: (msg: string) => void;
  outage?: Outage;
}

/**
 * Runs `read`, trying again with backoff while the game server is away, for up
 * to the outage budget. Only for calls that change nothing: a command or a
 * join whose answer was lost may have reached the server.
 */
export async function throughOutage<T>(
  read: () => Promise<T>,
  { what, signal, log, outage = DEFAULT_OUTAGE }: PatienceOptions
): Promise<T> {
  const started = Date.now();
  for (let n = 0; ; n++) {
    try {
      return await read();
    } catch (err) {
      if (
        signal.aborted ||
        isFinal(err) ||
        Date.now() - started >= outage.budgetMs
      )
        throw err;
      log(
        `game server unreachable (${what}): ${(err as Error).message}; trying again`
      );
      await sleep(Math.min(30_000, outage.baseMs * 2 ** n), signal);
      if (signal.aborted) throw err;
    }
  }
}

/** A tool call that throws when the server broke down inside; a refusal comes back as `ok: false`. */
export async function callOrThrow(
  client: GameClient,
  name: string,
  args: Record<string, unknown> = {},
  attempts?: number
): Promise<ToolResult> {
  const r = await client.call(name, args, attempts);
  if (!r.ok && r.text.trim() === INTERNAL_FAILURE)
    throw new Error(`${name}: ${r.text.trim()}`);
  return r;
}
