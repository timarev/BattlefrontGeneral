/**
 * The game server's REST API, for what MCP does not offer: the final result
 * of a game, and (with the game's admin token) creating players and games.
 */

export interface GameRecord {
  id: string;
  scenario: string;
  scenarioInfo: { name: string; collection?: string };
  status: 'open' | 'playing' | 'finished' | 'aborted';
  player1Name: string | null;
  player2Name: string | null;
  moveCount: number;
  round: number;
  winner: 'Player1' | 'Player2' | null;
  alliesMedals: number;
  axisMedals: number;
  endReason: string | null;
}

/** An HTTP error of the game server; `status` tells a refusal from a breakdown. */
export class GameApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Times a request waits out the server's rate limits before it gives up. */
const MAX_RATE_WAITS = 5;

async function request<T>(
  url: string,
  token: string,
  init: { method?: string; body?: unknown } = {}
): Promise<T> {
  // Admin requests count as failed sign-ins until they pass, so a burst of
  // them (several matches starting at once) can be turned away
  for (let waits = 0; ; waits++) {
    const res = await fetch(url, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 429 && waits < MAX_RATE_WAITS) {
      await res.body?.cancel();
      await sleep(1000 * (Number(res.headers.get('Retry-After')) || 5));
      continue;
    }
    return await parseReply<T>(res);
  }
}

async function parseReply<T>(res: Response): Promise<T> {
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 300);
    try {
      msg = (JSON.parse(text) as { error?: string }).error ?? msg;
    } catch {
      /* not JSON */
    }
    throw new GameApiError(
      `Game server: ${msg} (HTTP ${res.status})`,
      res.status
    );
  }
  return (text ? JSON.parse(text) : {}) as T;
}

/** A game as one of its players sees it. */
export async function getGame(
  base: string,
  playerKey: string,
  gameId: string
): Promise<GameRecord> {
  const r = await request<{ game: GameRecord }>(
    `${base}/api/games/${encodeURIComponent(gameId)}`,
    playerKey
  );
  return r.game;
}

export async function adminScenarios(
  base: string,
  adminToken: string
): Promise<
  { id: string; name: string; collection?: string; enabled: boolean }[]
> {
  const r = await request<{
    scenarios: {
      id: string;
      name: string;
      collection?: string;
      enabled: boolean;
    }[];
  }>(`${base}/admin/api/scenarios`, adminToken);
  return r.scenarios;
}

export async function adminCreateGame(
  base: string,
  adminToken: string,
  scenario?: string
): Promise<GameRecord> {
  const r = await request<{ game: GameRecord }>(
    `${base}/admin/api/games`,
    adminToken,
    { method: 'POST', body: scenario ? { scenario } : {} }
  );
  return r.game;
}

export async function adminOpenGames(
  base: string,
  adminToken: string
): Promise<GameRecord[]> {
  const r = await request<{ games: GameRecord[] }>(
    `${base}/admin/api/games?status=open&limit=50`,
    adminToken
  );
  return r.games;
}

export async function adminCreatePlayer(
  base: string,
  adminToken: string,
  name: string
): Promise<{ player: { id: number; name: string }; apiKey: string }> {
  return request(`${base}/admin/api/players`, adminToken, {
    method: 'POST',
    body: { name },
  });
}
