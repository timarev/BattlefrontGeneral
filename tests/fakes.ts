/**
 * In-memory stand-ins for the database, the game server and the model
 * provider, for tests of the seat loop, the runner and the HTTP API.
 * Not a test file itself (no `.test.ts`), so `node --test` skips it.
 */
import type { ToolResult } from '../src/mcp.ts';
import {
  ACTIVE_STATUSES,
  type Agent,
  type Match,
  type Provider,
} from '../src/repo.ts';

const defined = <T extends object>(o: T): Partial<T> =>
  Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined)
  ) as Partial<T>;

export function makeAgent(id: number, over: Partial<Agent> = {}): Agent {
  return {
    id,
    name: `Agent ${id}`,
    providerId: 1,
    model: 'test-model',
    gamePlayerKey: `bfp_key${id}`,
    gamePlayerName: null,
    temperature: null,
    maxTokens: null,
    toolMode: 'native',
    extraParams: {},
    instructions: '',
    maxStepsPerTurn: 10,
    enabled: true,
    createdAt: '',
    updatedAt: '',
    ...over,
  };
}

export function makeProvider(id = 1): Provider {
  return {
    id,
    name: `Provider ${id}`,
    baseUrl: 'http://llm.test/v1',
    apiKey: '',
    headers: {},
    createdAt: '',
    updatedAt: '',
  };
}

export function makeMatch(id: number, over: Partial<Match> = {}): Match {
  return {
    id,
    gameId: null,
    scenario: null,
    status: 'pending',
    alliesAgentId: 1,
    axisAgentId: null,
    winner: null,
    alliesMedals: null,
    axisMedals: null,
    endReason: null,
    error: null,
    options: { reflection: false },
    createdAt: '',
    startedAt: null,
    finishedAt: null,
    ...over,
  };
}

/** The Repo methods the runner, the seats and the HTTP API use, in memory. */
export class FakeRepo {
  settings: Record<string, unknown> = {};
  matches = new Map<number, Match>();
  agents = new Map<number, Agent>([[1, makeAgent(1)]]);
  providers = new Map<number, Provider>([[1, makeProvider(1)]]);
  turns: { id: number; matchId: number; endedAt: string | null }[] = [];
  actions: Record<string, unknown>[] = [];
  diary: Record<string, unknown>[] = [];
  llmCalls: Record<string, unknown>[] = [];
  closeOpenTurnsCalls = 0;
  listMatchesLimits: number[] = [];

  async getSettings() {
    return this.settings;
  }
  async putSettings(v: Record<string, unknown>) {
    Object.assign(this.settings, v);
  }
  async getMatch(id: number) {
    const m = this.matches.get(id);
    return m ? { ...m } : null;
  }
  async listMatches(limit = 200) {
    this.listMatchesLimits.push(limit);
    return [...this.matches.values()].slice(0, limit);
  }
  async listActiveMatches() {
    return [...this.matches.values()].filter((m) =>
      ACTIVE_STATUSES.includes(m.status)
    );
  }
  async updateMatch(id: number, m: Partial<Match>) {
    Object.assign(this.matches.get(id)!, defined(m));
  }
  /** Same rule as the SQL: written only while the match is active. */
  async updateActiveMatch(id: number, m: Partial<Match>) {
    const x = this.matches.get(id);
    if (!x || !ACTIVE_STATUSES.includes(x.status)) return false;
    Object.assign(x, defined(m));
    return true;
  }
  async claimedGameIds(except: number) {
    return [...this.matches.values()]
      .filter(
        (m) => m.id !== except && m.gameId && ACTIVE_STATUSES.includes(m.status)
      )
      .map((m) => m.gameId!);
  }
  async getAgent(id: number) {
    return this.agents.get(id) ?? null;
  }
  async listAgents() {
    return [...this.agents.values()];
  }
  async updateAgent(id: number, a: Partial<Agent>) {
    Object.assign(this.agents.get(id)!, defined(a));
    return this.agents.get(id)!;
  }
  async getProvider(id: number) {
    return this.providers.get(id) ?? null;
  }
  async lastTurnNo() {
    return 0;
  }
  async startTurn(t: { matchId: number }) {
    const id = this.turns.length + 1;
    this.turns.push({ id, matchId: t.matchId, endedAt: null });
    return id;
  }
  async endTurn(id: number) {
    const t = this.turns.find((x) => x.id === id);
    if (t) t.endedAt = 'ended';
  }
  async closeOpenTurns(matchId: number) {
    this.closeOpenTurnsCalls++;
    const open = this.turns.filter((t) => t.matchId === matchId && !t.endedAt);
    for (const t of open) t.endedAt = 'closed';
    return open.length;
  }
  async addAction(a: Record<string, unknown>) {
    this.actions.push(a);
    return this.actions.length;
  }
  async addDiary(d: Record<string, unknown>) {
    this.diary.push(d);
  }
  async recentDiary() {
    return [];
  }
  async addLlmCall(c: Record<string, unknown>) {
    this.llmCalls.push(c);
  }
}

export type Handler = (
  name: string,
  args: Record<string, unknown>,
  attempts: number
) => Promise<ToolResult> | ToolResult;

/** A game connection whose answers come from `handler`; every call is recorded. */
export class FakeClient {
  calls: { name: string; args: Record<string, unknown>; attempts: number }[] = [];
  handler: Handler;
  constructor(handler: Handler) {
    this.handler = handler;
  }
  async call(name: string, args: Record<string, unknown> = {}, attempts = 4) {
    this.calls.push({ name, args, attempts });
    return this.handler(name, args, attempts);
  }
  async close() {}
  async instructions() {
    return '';
  }
  count(name: string) {
    return this.calls.filter((c) => c.name === name).length;
  }
}

export const answer = (
  structured: Record<string, unknown> = {},
  text = '',
  ok = true
): ToolResult => ({ ok, text, structured });

/** An error as the MCP SDK throws it for an HTTP status. */
export const httpError = (code: number, message = `HTTP ${code}`) =>
  Object.assign(new Error(message), { code });

/** Replaces global fetch; `handler` gets the URL and the parsed JSON body. */
export function stubFetch(
  handler: (url: string, body: unknown) => unknown | Response
): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const out = await handler(url, body);
    return out instanceof Response
      ? out
      : new Response(JSON.stringify(out), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

/** A chat completion that calls play_action with `args`. */
export function playReply(args: Record<string, unknown>, id: string | null = 'c1') {
  return {
    choices: [
      {
        message: {
          content: '',
          tool_calls: [
            {
              ...(id ? { id } : {}),
              type: 'function',
              function: { name: 'play_action', arguments: JSON.stringify(args) },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  };
}

/** Polls until `check` holds (or fails the test after `ms`). */
export async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out waiting for a condition');
    await new Promise((r) => setTimeout(r, 5));
  }
}
