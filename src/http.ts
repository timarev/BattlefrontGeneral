import { timingSafeEqual, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import {
  adminCreatePlayer,
  adminOpenGames,
  adminScenarios,
} from './gameApi.ts';
import { listModels } from './llm.ts';
import { GameClient } from './mcp.ts';
import type { Agent, Provider, Repo } from './repo.ts';
import type { Runner } from './runner.ts';
import {
  cleanSettings,
  gameBaseUrl,
  loadSettings,
} from './settings.ts';

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const bad = (m: string) => new HttpError(400, m);
const notFound = (m = 'Not found') => new HttpError(404, m);

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const hint = (key: string) => (key ? `…${key.slice(-4)}` : '');

/** Providers and agents as the panel sees them: secrets only as a hint. */
const publicProvider = (p: Provider) => {
  const { apiKey, ...rest } = p;
  return { ...rest, apiKeyHint: hint(apiKey) };
};
const publicAgent = (a: Agent) => {
  const { gamePlayerKey, ...rest } = a;
  return { ...rest, gamePlayerKeyHint: hint(gamePlayerKey) };
};

function sameToken(a: string, b: string): boolean {
  const h = (s: string) => createHash('sha256').update(s).digest();
  return a.length > 0 && timingSafeEqual(h(a), h(b));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new HttpError(413, 'Body too large');
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw bad('The body is not valid JSON');
  }
}

const str = (v: unknown, name: string, required = true): string | undefined => {
  if (v === undefined || v === null) {
    if (required) throw bad(`${name} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw bad(`${name} must be text`);
  const t = v.trim();
  if (required && !t) throw bad(`${name} is required`);
  return t;
};

const num = (
  v: unknown,
  name: string,
  opts: { int?: boolean; min?: number; max?: number } = {}
): number | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const n = Number(v);
  if (
    !Number.isFinite(n) ||
    (opts.int && !Number.isInteger(n)) ||
    (opts.min !== undefined && n < opts.min) ||
    (opts.max !== undefined && n > opts.max)
  )
    throw bad(
      `${name} must be a ${opts.int ? 'whole ' : ''}number${opts.min !== undefined ? ` from ${opts.min}` : ''}${opts.max !== undefined ? ` to ${opts.max}` : ''}`
    );
  return n;
};

const obj = (v: unknown, name: string): Record<string, unknown> | undefined => {
  if (v === undefined) return undefined;
  if (typeof v === 'string') {
    if (!v.trim()) return {};
    try {
      v = JSON.parse(v);
    } catch {
      throw bad(`${name} must be a JSON object`);
    }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v))
    throw bad(`${name} must be a JSON object`);
  return v as Record<string, unknown>;
};

function providerInput(b: Record<string, unknown>, creating: boolean) {
  const baseUrl = str(b.baseUrl, 'Base URL', creating);
  if (baseUrl !== undefined && !/^https?:\/\//.test(baseUrl))
    throw bad('Base URL must start with http:// or https://');
  const apiKey = str(b.apiKey, 'API key', false);
  return {
    name: str(b.name, 'Name', creating),
    baseUrl,
    // An empty key on an update keeps the stored one
    apiKey: apiKey || (creating ? '' : undefined),
    headers: obj(b.headers, 'Headers') as Record<string, string> | undefined,
  };
}

function agentInput(b: Record<string, unknown>, creating: boolean) {
  const toolMode = b.toolMode;
  if (toolMode !== undefined && toolMode !== 'native' && toolMode !== 'json')
    throw bad('Tool mode must be native or json');
  const key = str(b.gamePlayerKey, 'Game player key', false);
  return {
    name: str(b.name, 'Name', creating),
    providerId: num(b.providerId, 'Provider', { int: true }) ?? undefined,
    model: str(b.model, 'Model', creating),
    gamePlayerKey: key || (creating ? '' : undefined),
    gamePlayerName: str(b.gamePlayerName, 'Game player name', false),
    temperature: num(b.temperature, 'Temperature', { min: 0, max: 2 }),
    maxTokens: num(b.maxTokens, 'Max tokens', { int: true, min: 1 }),
    toolMode: toolMode as 'native' | 'json' | undefined,
    extraParams: obj(b.extraParams, 'Extra request parameters'),
    instructions: str(b.instructions, 'Instructions', false),
    maxStepsPerTurn:
      num(b.maxStepsPerTurn, 'Steps per turn', { int: true, min: 1, max: 500 }) ??
      undefined,
    enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined,
  };
}

export interface HttpOptions {
  repo: Repo;
  runner: Runner;
  adminToken: string;
  publicDir: string;
  log: (m: string) => void;
}

export function createHttpServer(o: HttpOptions): Server {
  const { repo, runner } = o;

  async function api(
    method: string,
    parts: string[],
    body: Record<string, unknown>,
    query: URLSearchParams
  ): Promise<unknown> {
    const [head, idText, action, sub] = parts;
    const id =
      idText !== undefined && head !== 'game' ? Number(idText) : undefined;
    if (id !== undefined && !Number.isInteger(id))
      throw bad('The id must be a number');

    if (head === 'session' && method === 'GET') return { ok: true };

    if (head === 'settings') {
      if (method === 'GET') {
        const s = await loadSettings(repo);
        const { gameAdminToken, ...rest } = s;
        return {
          settings: { ...rest, gameAdminTokenHint: hint(gameAdminToken) },
        };
      }
      if (method === 'PUT') {
        let clean;
        try {
          clean = cleanSettings(body);
        } catch (err) {
          throw bad((err as Error).message);
        }
        // An empty admin token field keeps the stored one; "-" clears it
        if (clean.gameAdminToken === '') delete clean.gameAdminToken;
        else if (clean.gameAdminToken === '-') clean.gameAdminToken = '';
        await repo.putSettings(clean);
        return api('GET', ['settings'], {}, query);
      }
    }

    if (head === 'dashboard' && method === 'GET') {
      const [matches, leaderboard] = await Promise.all([
        repo.listMatches(10),
        repo.leaderboard(),
      ]);
      return { matches, leaderboard };
    }

    // ── The game server ──────────────────────────────────────────────
    if (head === 'game') {
      const s = await loadSettings(repo);
      const base = gameBaseUrl(s);
      if (idText === 'check' && method === 'POST') {
        const health = await fetch(`${base}/api/health`, {
          signal: AbortSignal.timeout(10_000),
        })
          .then((r) => r.json())
          .catch((e: Error) => ({ error: e.message }));
        return { base, health, adminToken: Boolean(s.gameAdminToken) };
      }
      if (idText === 'scenarios' && method === 'GET') {
        if (!s.gameAdminToken) return { scenarios: [], needsAdminToken: true };
        return { scenarios: await adminScenarios(base, s.gameAdminToken) };
      }
      if (idText === 'open-games' && method === 'GET') {
        if (s.gameAdminToken)
          return { games: await adminOpenGames(base, s.gameAdminToken) };
        // Without the admin token: ask the lobby as one of our players
        const agent = (await repo.listAgents()).find((a) => a.gamePlayerKey);
        if (!agent) return { games: [] };
        const c = new GameClient(s.gameMcpUrl, agent.gamePlayerKey);
        try {
          const r = await c.call('list_open_games', {}, 1);
          return { games: [], lobbyText: r.text };
        } finally {
          await c.close();
        }
      }
    }

    // ── Providers ────────────────────────────────────────────────────
    if (head === 'providers') {
      if (id === undefined) {
        if (method === 'GET')
          return { providers: (await repo.listProviders()).map(publicProvider) };
        if (method === 'POST') {
          const p = await repo.createProvider(providerInput(body, true));
          return { provider: publicProvider(p) };
        }
      } else {
        const p = await repo.getProvider(id);
        if (!p) throw notFound('No such provider');
        if (!action) {
          if (method === 'GET') return { provider: publicProvider(p) };
          if (method === 'PUT') {
            const u = await repo.updateProvider(id, providerInput(body, false));
            return { provider: publicProvider(u!) };
          }
          if (method === 'DELETE') {
            const used = (await repo.listAgents()).filter(
              (a) => a.providerId === id
            );
            if (used.length)
              throw new HttpError(
                409,
                `Used by ${used.map((a) => a.name).join(', ')}`
              );
            await repo.deleteProvider(id);
            return { ok: true };
          }
        }
        if (action === 'models' && method === 'GET') {
          try {
            return { models: await listModels(p) };
          } catch (err) {
            throw new HttpError(502, (err as Error).message);
          }
        }
      }
    }

    // ── Agents (players) ─────────────────────────────────────────────
    if (head === 'agents') {
      if (id === undefined) {
        if (method === 'GET')
          return { agents: (await repo.listAgents()).map(publicAgent) };
        if (method === 'POST') {
          const input = agentInput(body, true);
          if (!input.providerId || !(await repo.getProvider(input.providerId)))
            throw bad('Choose a provider');
          const a = await repo.createAgent(input as Partial<Agent>);
          return { agent: publicAgent(a) };
        }
      } else {
        const a = await repo.getAgent(id);
        if (!a) throw notFound('No such player');
        if (!action) {
          if (method === 'GET') return { agent: publicAgent(a) };
          if (method === 'PUT') {
            const u = await repo.updateAgent(
              id,
              agentInput(body, false) as Partial<Agent>
            );
            return { agent: publicAgent(u!) };
          }
          if (method === 'DELETE') {
            await repo.deleteAgent(id);
            return { ok: true };
          }
        }
        // Create this player on the game server and keep its key
        if (action === 'game-player' && method === 'POST') {
          const s = await loadSettings(repo);
          if (!s.gameAdminToken)
            throw bad(
              'Set the game server admin token in Settings first, or paste a player key'
            );
          const name = str(body.name, 'Name', false) || a.name;
          const r = await adminCreatePlayer(
            gameBaseUrl(s),
            s.gameAdminToken,
            name
          );
          const u = await repo.updateAgent(id, {
            gamePlayerKey: r.apiKey,
            gamePlayerName: r.player.name,
          });
          return { agent: publicAgent(u!) };
        }
        // Check both ends: the model answers, the game knows the key
        if (action === 'test' && method === 'POST') {
          const s = await loadSettings(repo);
          const out: Record<string, unknown> = {};
          const provider = await repo.getProvider(a.providerId);
          try {
            const { chat } = await import('./llm.ts');
            const r = await chat(
              provider!,
              { ...a, maxTokens: a.maxTokens ?? 200 },
              [
                {
                  role: 'user',
                  content: 'Reply with one short sentence: are you ready to command?',
                },
              ],
              { timeoutSec: s.llmTimeoutSec }
            );
            out.llm = {
              ok: true,
              answer: r.content,
              reasoning: r.reasoning.slice(0, 500),
              latencyMs: r.latencyMs,
            };
          } catch (err) {
            out.llm = { ok: false, error: (err as Error).message };
          }
          if (!a.gamePlayerKey) out.game = { ok: false, error: 'No player key' };
          else {
            const c = new GameClient(s.gameMcpUrl, a.gamePlayerKey);
            try {
              const r = await c.call('list_open_games', {}, 1);
              out.game = {
                ok: r.ok,
                answer: r.text.split('\n')[0],
                openGames: (r.structured.open as unknown[] | undefined)?.length ?? 0,
              };
            } catch (err) {
              out.game = { ok: false, error: (err as Error).message };
            } finally {
              await c.close();
            }
          }
          return out;
        }
      }
    }

    // ── Matches ──────────────────────────────────────────────────────
    if (head === 'matches') {
      if (id === undefined) {
        if (method === 'GET') {
          const matches = await repo.listMatches(
            (num(query.get('limit') ?? undefined, 'limit', {
              int: true,
              min: 1,
              max: 1000,
            }) as number | null | undefined) ?? 200
          );
          return {
            matches: matches.map((m) => ({
              ...m,
              live: runner.isRunning(m.id),
            })),
          };
        }
        if (method === 'POST') {
          const allies = num(body.alliesAgentId, 'Allies player', { int: true });
          const axis = num(body.axisAgentId, 'Axis player', { int: true });
          if (!allies && !axis) throw bad('Choose at least one player');
          if (allies && allies === axis)
            throw bad('One player cannot take both sides');
          const agents = await Promise.all(
            [allies, axis].map((x) => (x ? repo.getAgent(x) : null))
          );
          const canCreatePlayers = Boolean(
            (await loadSettings(repo)).gameAdminToken
          );
          for (const a of agents) {
            if (a === undefined) continue;
            if (a && !a.gamePlayerKey && !canCreatePlayers)
              throw bad(`${a.name} has no game player key`);
            if (a && !a.enabled) throw bad(`${a.name} is disabled`);
          }
          if (
            agents[0]?.gamePlayerKey &&
            agents[0].gamePlayerKey === agents[1]?.gamePlayerKey
          )
            throw bad(
              'Both players use the same game player key; give each its own'
            );
          const count = Math.min(
            20,
            Math.max(1, (num(body.count, 'Count', { int: true }) as number) || 1)
          );
          const created = [];
          for (let i = 0; i < count; i++) {
            const m = await repo.createMatch({
              gameId: count === 1 ? str(body.gameId, 'Game', false) || null : null,
              alliesAgentId: allies ?? null,
              axisAgentId: axis ?? null,
              options: {
                scenario: str(body.scenario, 'Scenario', false) || undefined,
                reflection:
                  typeof body.reflection === 'boolean'
                    ? body.reflection
                    : undefined,
              },
            });
            runner.start(m.id);
            created.push(m);
          }
          return { matches: created, match: created[0] };
        }
      } else {
        const m = await repo.getMatch(id);
        if (!m) throw notFound('No such match');
        if (!action) {
          if (method === 'GET') {
            const log = await repo.matchLog(id, {
              action: Number(query.get('actionsAfter') ?? 0) || 0,
              diary: Number(query.get('diaryAfter') ?? 0) || 0,
            });
            const agents = await Promise.all(
              [m.alliesAgentId, m.axisAgentId].map((x) =>
                x ? repo.getAgent(x) : null
              )
            );
            return {
              match: { ...m, live: runner.isRunning(id) },
              agents: agents.filter(Boolean).map((a) => publicAgent(a!)),
              ...log,
            };
          }
          if (method === 'DELETE') {
            if (runner.isRunning(id)) await runner.stop(id, false);
            await repo.deleteMatch(id);
            return { ok: true };
          }
        }
        if (action === 'stop' && method === 'POST') {
          await runner.stop(id, body.resign === true);
          return { match: await repo.getMatch(id) };
        }
        if (action === 'restart' && method === 'POST') {
          if (runner.isRunning(id)) throw new HttpError(409, 'Already running');
          await repo.updateMatch(id, { status: 'pending', error: null });
          runner.start(id);
          return { match: await repo.getMatch(id) };
        }
        if (action === 'turns' && sub && method === 'GET') {
          const text = await repo.turnState(id, Number(sub));
          if (text === null) throw notFound('No such turn');
          return { stateText: text };
        }
      }
    }

    throw notFound();
  }

  // With the separator: a sibling such as /app/public-x is not inside /app/public
  const publicRoot = resolve(o.publicDir) + sep;

  async function serveStatic(path: string, res: ServerResponse) {
    if (path === '/' || path === '/admin' || path === '/admin/')
      path = '/index.html';
    const file = normalize(join(publicRoot, path.replace(/^\/admin\//, '/')));
    if (!file.startsWith(publicRoot)) throw notFound();
    try {
      const data = await readFile(file);
      res.writeHead(200, {
        'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    } catch {
      throw notFound();
    }
  }

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    try {
      if (url.pathname === '/api/health') return send(200, { ok: true, service: 'battlefront-general' });
      if (url.pathname.startsWith('/admin/api/')) {
        const auth = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
        if (!auth || !sameToken(auth.trim(), o.adminToken))
          throw new HttpError(401, 'Missing or invalid admin token');
        const body =
          req.method === 'POST' || req.method === 'PUT'
            ? ((await readBody(req)) as Record<string, unknown>)
            : {};
        const parts = url.pathname
          .slice('/admin/api/'.length)
          .split('/')
          .filter(Boolean)
          .map((p) => {
            try {
              return decodeURIComponent(p);
            } catch {
              throw bad('The path is not valid percent-encoding');
            }
          });
        return send(
          200,
          await api(req.method ?? 'GET', parts, body ?? {}, url.searchParams)
        );
      }
      if (req.method === 'GET') return await serveStatic(url.pathname, res);
      throw notFound();
    } catch (err) {
      if (err instanceof HttpError) return send(err.status, { error: err.message });
      const e = err as Error & { code?: string };
      if (e.code === '23505') return send(409, { error: 'That name is already taken' });
      if (e.code === '23503') return send(409, { error: 'It is still in use' });
      o.log(`request failed: ${e.stack ?? e.message}`);
      send(500, { error: e.message });
    }
  });
}
