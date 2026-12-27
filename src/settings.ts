import type { Repo } from './repo.ts';

/** Settings edited in the admin panel; the environment gives the first values. */
export interface Settings {
  /** The game's MCP endpoint, e.g. http://localhost:5200/mcp */
  gameMcpUrl: string;
  /** The game server's admin token: lets the harness create players and games. Optional. */
  gameAdminToken: string;
  /** Seconds before a model request is given up. */
  llmTimeoutSec: number;
  /** Failed model answers in a row before the autopilot plays the rest of the turn. */
  maxTurnErrors: number;
  /** Diary entries from earlier turns shown to the player each turn. */
  diaryMemory: number;
  /** Ask each player for a reflection when the game ends. */
  reflection: boolean;
}

/** A whole number from the environment within [min, max], else the fallback. */
export function envInt(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const n = Number(value);
  return value?.trim() && Number.isInteger(n) && n >= min && n <= max
    ? n
    : fallback;
}

export const DEFAULT_SETTINGS: Settings = {
  gameMcpUrl: process.env.GAME_MCP_URL ?? 'http://localhost:5200/mcp',
  gameAdminToken: process.env.GAME_ADMIN_TOKEN ?? '',
  // Same range as the panel allows (cleanSettings)
  llmTimeoutSec: envInt(process.env.LLM_TIMEOUT_SEC, 600, 10, 3600),
  maxTurnErrors: 10,
  diaryMemory: 12,
  reflection: true,
};

export async function loadSettings(repo: Repo): Promise<Settings> {
  const stored = await repo.getSettings();
  const out = { ...DEFAULT_SETTINGS } as Record<string, unknown>;
  for (const key of Object.keys(DEFAULT_SETTINGS))
    if (stored[key] !== undefined && stored[key] !== '') out[key] = stored[key];
  return out as unknown as Settings;
}

/** Validates a settings update from the panel; unknown keys are ignored. */
export function cleanSettings(body: Record<string, unknown>): Partial<Settings> {
  const out: Partial<Settings> = {};
  if (typeof body.gameMcpUrl === 'string') {
    const url = body.gameMcpUrl.trim();
    if (url && !/^https?:\/\//.test(url))
      throw new Error('The game MCP URL must start with http:// or https://');
    out.gameMcpUrl = url;
  }
  if (typeof body.gameAdminToken === 'string')
    out.gameAdminToken = body.gameAdminToken.trim();
  const int = (k: keyof Settings, min: number, max: number) => {
    if (body[k] === undefined || body[k] === '') return;
    const n = Number(body[k]);
    if (!Number.isInteger(n) || n < min || n > max)
      throw new Error(`${k} must be a whole number from ${min} to ${max}`);
    (out as Record<string, unknown>)[k] = n;
  };
  int('llmTimeoutSec', 10, 3600);
  int('maxTurnErrors', 1, 50);
  int('diaryMemory', 0, 100);
  if (typeof body.reflection === 'boolean') out.reflection = body.reflection;
  return out;
}

/** The game server's base URL (its admin API), from the MCP URL. */
export function gameBaseUrl(s: Settings): string {
  return s.gameMcpUrl.replace(/\/mcp\/?$/, '').replace(/\/$/, '');
}
