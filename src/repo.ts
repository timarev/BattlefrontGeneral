import type { Db } from './db.ts';

export type Side = 'Allies' | 'Axis';
export const SEAT: Record<Side, 'Player1' | 'Player2'> = {
  Allies: 'Player1',
  Axis: 'Player2',
};

export interface Provider {
  id: number;
  name: string;
  baseUrl: string;
  apiKey: string;
  headers: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface Agent {
  id: number;
  name: string;
  providerId: number;
  model: string;
  gamePlayerKey: string;
  gamePlayerName: string | null;
  temperature: number | null;
  maxTokens: number | null;
  toolMode: 'native' | 'json';
  extraParams: Record<string, unknown>;
  instructions: string;
  maxStepsPerTurn: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export type MatchStatus =
  | 'pending'
  | 'joining'
  | 'waiting'
  | 'running'
  | 'finished'
  | 'aborted'
  | 'stopped'
  | 'error';

export const ACTIVE_STATUSES: MatchStatus[] = [
  'pending',
  'joining',
  'waiting',
  'running',
];

export interface MatchOptions {
  /** Scenario id to create a new game from (needs the game's admin token). */
  scenario?: string;
  /** Write a reflection into each diary when the game ends. */
  reflection?: boolean;
}

export interface Match {
  id: number;
  gameId: string | null;
  scenario: string | null;
  status: MatchStatus;
  alliesAgentId: number | null;
  axisAgentId: number | null;
  winner: Side | null;
  alliesMedals: number | null;
  axisMedals: number | null;
  endReason: string | null;
  error: string | null;
  options: MatchOptions;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export type DiaryKind =
  | 'plan'
  | 'thought'
  | 'rationale'
  | 'reasoning'
  | 'autopilot'
  | 'reflection';

/** snake_case row → camelCase object */
function camel<T>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row))
    out[k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())] =
      v instanceof Date ? v.toISOString() : v;
  return out as T;
}

const rows = <T>(r: { rows: Record<string, unknown>[] }) =>
  r.rows.map((x) => camel<T>(x));
const one = <T>(r: { rows: Record<string, unknown>[] }) =>
  r.rows[0] ? camel<T>(r.rows[0]) : null;

/** Builds `SET a = $2, b = $3` from the fields that are present. */
function setClause(
  fields: Record<string, unknown>,
  columns: Record<string, string>,
  start: number
): { sql: string; values: unknown[] } {
  const parts: string[] = [];
  const values: unknown[] = [];
  for (const [key, column] of Object.entries(columns)) {
    if (fields[key] === undefined) continue;
    values.push(fields[key]);
    parts.push(`${column} = $${start + values.length - 1}`);
  }
  return { sql: parts.join(', '), values };
}

const PROVIDER_COLUMNS = {
  name: 'name',
  baseUrl: 'base_url',
  apiKey: 'api_key',
  headers: 'headers',
};

const AGENT_COLUMNS = {
  name: 'name',
  providerId: 'provider_id',
  model: 'model',
  gamePlayerKey: 'game_player_key',
  gamePlayerName: 'game_player_name',
  temperature: 'temperature',
  maxTokens: 'max_tokens',
  toolMode: 'tool_mode',
  extraParams: 'extra_params',
  instructions: 'instructions',
  maxStepsPerTurn: 'max_steps_per_turn',
  enabled: 'enabled',
};

const MATCH_COLUMNS = {
  gameId: 'game_id',
  scenario: 'scenario',
  status: 'status',
  winner: 'winner',
  alliesMedals: 'allies_medals',
  axisMedals: 'axis_medals',
  endReason: 'end_reason',
  error: 'error',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
};

export class Repo {
  readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  // ── Settings ────────────────────────────────────────────────────────

  async getSettings(): Promise<Record<string, unknown>> {
    const r = await this.db.query<{ key: string; value: unknown }>(
      'SELECT key, value FROM settings'
    );
    return Object.fromEntries(r.rows.map((x) => [x.key, x.value]));
  }

  async putSettings(values: Record<string, unknown>): Promise<void> {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined || value === null) {
        await this.db.query('DELETE FROM settings WHERE key = $1', [key]);
        continue;
      }
      await this.db.query(
        `INSERT INTO settings (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [key, JSON.stringify(value)]
      );
    }
  }

  // ── Providers ───────────────────────────────────────────────────────

  async listProviders(): Promise<Provider[]> {
    return rows(await this.db.query('SELECT * FROM providers ORDER BY name'));
  }

  async getProvider(id: number): Promise<Provider | null> {
    return one(
      await this.db.query('SELECT * FROM providers WHERE id = $1', [id])
    );
  }

  async createProvider(p: Partial<Provider>): Promise<Provider> {
    return one<Provider>(
      await this.db.query(
        `INSERT INTO providers (name, base_url, api_key, headers)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [p.name, p.baseUrl, p.apiKey ?? '', JSON.stringify(p.headers ?? {})]
      )
    )!;
  }

  async updateProvider(
    id: number,
    p: Partial<Provider>
  ): Promise<Provider | null> {
    const fields = {
      ...p,
      headers: p.headers ? JSON.stringify(p.headers) : undefined,
    };
    const set = setClause(fields, PROVIDER_COLUMNS, 2);
    if (!set.sql) return this.getProvider(id);
    return one(
      await this.db.query(
        `UPDATE providers SET ${set.sql}, updated_at = now() WHERE id = $1 RETURNING *`,
        [id, ...set.values]
      )
    );
  }

  async deleteProvider(id: number): Promise<void> {
    await this.db.query('DELETE FROM providers WHERE id = $1', [id]);
  }

  // ── Agents ──────────────────────────────────────────────────────────

  async listAgents(): Promise<Agent[]> {
    return rows(await this.db.query('SELECT * FROM agents ORDER BY name'));
  }

  async getAgent(id: number): Promise<Agent | null> {
    return one(await this.db.query('SELECT * FROM agents WHERE id = $1', [id]));
  }

  async createAgent(a: Partial<Agent>): Promise<Agent> {
    return one<Agent>(
      await this.db.query(
        `INSERT INTO agents (name, provider_id, model, game_player_key, game_player_name,
           temperature, max_tokens, tool_mode, extra_params, instructions,
           max_steps_per_turn, enabled)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
        [
          a.name,
          a.providerId,
          a.model,
          a.gamePlayerKey ?? '',
          a.gamePlayerName ?? null,
          a.temperature ?? null,
          a.maxTokens ?? null,
          a.toolMode ?? 'native',
          JSON.stringify(a.extraParams ?? {}),
          a.instructions ?? '',
          a.maxStepsPerTurn ?? 60,
          a.enabled ?? true,
        ]
      )
    )!;
  }

  async updateAgent(id: number, a: Partial<Agent>): Promise<Agent | null> {
    const fields = {
      ...a,
      extraParams: a.extraParams ? JSON.stringify(a.extraParams) : undefined,
    };
    const set = setClause(fields, AGENT_COLUMNS, 2);
    if (!set.sql) return this.getAgent(id);
    return one(
      await this.db.query(
        `UPDATE agents SET ${set.sql}, updated_at = now() WHERE id = $1 RETURNING *`,
        [id, ...set.values]
      )
    );
  }

  async deleteAgent(id: number): Promise<void> {
    await this.db.query('DELETE FROM agents WHERE id = $1', [id]);
  }

  // ── Matches ─────────────────────────────────────────────────────────

  async listMatches(limit = 200): Promise<Match[]> {
    return rows(
      await this.db.query('SELECT * FROM matches ORDER BY id DESC LIMIT $1', [
        limit,
      ])
    );
  }

  async listActiveMatches(): Promise<Match[]> {
    return rows(
      await this.db.query(
        'SELECT * FROM matches WHERE status = ANY($1) ORDER BY id',
        [ACTIVE_STATUSES]
      )
    );
  }

  async getMatch(id: number): Promise<Match | null> {
    return one(
      await this.db.query('SELECT * FROM matches WHERE id = $1', [id])
    );
  }

  async createMatch(m: {
    gameId?: string | null;
    alliesAgentId: number | null;
    axisAgentId: number | null;
    options: MatchOptions;
  }): Promise<Match> {
    return one<Match>(
      await this.db.query(
        `INSERT INTO matches (game_id, allies_agent_id, axis_agent_id, options)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [
          m.gameId ?? null,
          m.alliesAgentId,
          m.axisAgentId,
          JSON.stringify(m.options),
        ]
      )
    )!;
  }

  async updateMatch(id: number, m: Partial<Match>): Promise<void> {
    const set = setClause(m, MATCH_COLUMNS, 2);
    if (!set.sql) return;
    await this.db.query(`UPDATE matches SET ${set.sql} WHERE id = $1`, [
      id,
      ...set.values,
    ]);
  }

  /**
   * updateMatch, only while the match is still active. The runner's writes go
   * through here, so a match stopped from the panel meanwhile stays stopped
   * (and is not resumed on the next start). Returns whether it was written.
   */
  async updateActiveMatch(id: number, m: Partial<Match>): Promise<boolean> {
    const set = setClause(m, MATCH_COLUMNS, 3);
    if (!set.sql) return false;
    const r = await this.db.query(
      `UPDATE matches SET ${set.sql} WHERE id = $1 AND status = ANY($2)`,
      [id, ACTIVE_STATUSES, ...set.values]
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Games other active matches have taken, so two matches do not pick the same one. */
  async claimedGameIds(exceptMatchId: number): Promise<string[]> {
    const r = await this.db.query<{ game_id: string }>(
      `SELECT game_id FROM matches
       WHERE status = ANY($1) AND game_id IS NOT NULL AND id <> $2`,
      [ACTIVE_STATUSES, exceptMatchId]
    );
    return r.rows.map((x) => x.game_id);
  }

  async deleteMatch(id: number): Promise<void> {
    await this.db.query('DELETE FROM matches WHERE id = $1', [id]);
  }

  // ── The match log ───────────────────────────────────────────────────

  async lastTurnNo(matchId: number, side: Side): Promise<number> {
    const r = await this.db.query<{ n: number | null }>(
      'SELECT max(turn_no) AS n FROM turns WHERE match_id = $1 AND side = $2',
      [matchId, side]
    );
    return r.rows[0]?.n ?? 0;
  }

  async startTurn(t: {
    matchId: number;
    agentId: number;
    side: Side;
    turnNo: number;
    round: number | null;
    stateText: string;
  }): Promise<number> {
    const r = await this.db.query<{ id: string }>(
      `INSERT INTO turns (match_id, agent_id, side, turn_no, round, state_text)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [t.matchId, t.agentId, t.side, t.turnNo, t.round, t.stateText]
    );
    return Number(r.rows[0].id);
  }

  async endTurn(turnId: number): Promise<void> {
    await this.db.query('UPDATE turns SET ended_at = now() WHERE id = $1', [
      turnId,
    ]);
  }

  /** Ends the turns a stopped or crashed run left open, before the match resumes. */
  async closeOpenTurns(matchId: number): Promise<number> {
    const r = await this.db.query(
      'UPDATE turns SET ended_at = now() WHERE match_id = $1 AND ended_at IS NULL',
      [matchId]
    );
    return r.rowCount ?? 0;
  }

  async addAction(a: {
    matchId: number;
    turnId: number | null;
    agentId: number;
    side: Side;
    actionNo: number | null;
    label: string | null;
    command: Record<string, unknown>;
    accepted: boolean;
    source: 'llm' | 'autopilot';
    events: string[];
    response: string;
    /** How the harness changed the model's choice, if it did. */
    adjusted?: string | null;
  }): Promise<number> {
    const r = await this.db.query<{ id: string }>(
      `INSERT INTO actions (match_id, turn_id, agent_id, side, action_no, label,
         command, accepted, source, events, response, adjusted)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [
        a.matchId,
        a.turnId,
        a.agentId,
        a.side,
        a.actionNo,
        a.label,
        JSON.stringify(a.command),
        a.accepted,
        a.source,
        JSON.stringify(a.events),
        a.response,
        a.adjusted ?? null,
      ]
    );
    return Number(r.rows[0].id);
  }

  async addDiary(d: {
    matchId: number;
    turnId: number | null;
    actionId?: number | null;
    agentId: number;
    side: Side;
    kind: DiaryKind;
    content: string;
  }): Promise<void> {
    const content = d.content.trim();
    if (!content) return;
    await this.db.query(
      `INSERT INTO diary (match_id, turn_id, action_id, agent_id, side, kind, content)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [d.matchId, d.turnId, d.actionId ?? null, d.agentId, d.side, d.kind, content]
    );
  }

  /** The latest plans and reasons of one side, oldest first: the player's memory between turns. */
  async recentDiary(
    matchId: number,
    side: Side,
    limit: number
  ): Promise<{ kind: string; content: string; turnNo: number | null }[]> {
    const r = await this.db.query(
      `SELECT d.kind, d.content, t.turn_no FROM diary d
       LEFT JOIN turns t ON t.id = d.turn_id
       WHERE d.match_id = $1 AND d.side = $2 AND d.kind IN ('plan', 'rationale', 'thought')
       ORDER BY d.id DESC LIMIT $3`,
      [matchId, side, limit]
    );
    return rows<{ kind: string; content: string; turnNo: number | null }>(
      r
    ).reverse();
  }

  async addLlmCall(c: {
    matchId: number | null;
    turnId: number | null;
    agentId: number;
    model: string;
    promptTokens?: number | null;
    completionTokens?: number | null;
    reasoningTokens?: number | null;
    latencyMs: number;
    ok: boolean;
    error?: string | null;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO llm_calls (match_id, turn_id, agent_id, model, prompt_tokens,
         completion_tokens, reasoning_tokens, latency_ms, ok, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        c.matchId,
        c.turnId,
        c.agentId,
        c.model,
        c.promptTokens ?? null,
        c.completionTokens ?? null,
        c.reasoningTokens ?? null,
        c.latencyMs,
        c.ok,
        c.error ?? null,
      ]
    );
  }

  // ── Reading a match back ────────────────────────────────────────────

  /** The log of a match; `after` skips the actions and diary rows the caller already has. */
  async matchLog(
    matchId: number,
    after: { action?: number; diary?: number } = {}
  ) {
    const [turns, actions, diary, usage] = await Promise.all([
      this.db.query(
        `SELECT id, agent_id, side, turn_no, round, started_at, ended_at
         FROM turns WHERE match_id = $1 ORDER BY id`,
        [matchId]
      ),
      this.db.query(
        `SELECT id, turn_id, agent_id, side, action_no, label, command, accepted,
                source, events, adjusted, created_at,
                CASE WHEN accepted THEN '' ELSE left(response, 4000) END AS response
         FROM actions WHERE match_id = $1 AND id > $2 ORDER BY id`,
        [matchId, after.action ?? 0]
      ),
      this.db.query(
        'SELECT * FROM diary WHERE match_id = $1 AND id > $2 ORDER BY id',
        [matchId, after.diary ?? 0]
      ),
      this.db.query(
        `SELECT agent_id, count(*)::int AS calls,
                coalesce(sum(prompt_tokens), 0)::int AS prompt_tokens,
                coalesce(sum(completion_tokens), 0)::int AS completion_tokens,
                coalesce(sum(reasoning_tokens), 0)::int AS reasoning_tokens,
                coalesce(avg(latency_ms), 0)::int AS avg_latency_ms,
                count(*) FILTER (WHERE NOT ok)::int AS failed
         FROM llm_calls WHERE match_id = $1 GROUP BY agent_id`,
        [matchId]
      ),
    ]);
    return {
      turns: rows(turns),
      actions: rows(actions),
      diary: rows(diary),
      usage: rows(usage),
    };
  }

  async turnState(matchId: number, turnId: number): Promise<string | null> {
    const r = await this.db.query<{ state_text: string }>(
      'SELECT state_text FROM turns WHERE match_id = $1 AND id = $2',
      [matchId, turnId]
    );
    return r.rows[0]?.state_text ?? null;
  }

  /** Wins, losses and usage per agent over finished matches. */
  async leaderboard() {
    return rows(
      await this.db.query(`
        WITH seats AS (
          SELECT id, allies_agent_id AS agent_id, 'Allies' AS side, winner, status FROM matches
          UNION ALL
          SELECT id, axis_agent_id, 'Axis', winner, status FROM matches
        ), usage AS (
          SELECT agent_id, coalesce(sum(prompt_tokens), 0)::bigint AS prompt_tokens,
                 coalesce(sum(completion_tokens), 0)::bigint AS completion_tokens,
                 coalesce(avg(latency_ms), 0)::int AS avg_latency_ms
          FROM llm_calls GROUP BY agent_id
        ), refused AS (
          SELECT agent_id, count(*) FILTER (WHERE NOT accepted)::int AS refused,
                 count(*) FILTER (WHERE source = 'autopilot')::int AS autopilot,
                 count(*) FILTER (WHERE adjusted IS NOT NULL)::int AS adjusted,
                 count(*)::int AS actions
          FROM actions GROUP BY agent_id
        )
        SELECT a.id, a.name, a.model,
               count(s.id) FILTER (WHERE s.status = 'finished')::int AS played,
               count(s.id) FILTER (WHERE s.status = 'finished' AND s.winner = s.side)::int AS won,
               count(s.id) FILTER (WHERE s.status = 'finished' AND s.winner IS NOT NULL AND s.winner <> s.side)::int AS lost,
               coalesce(u.prompt_tokens, 0)::bigint AS prompt_tokens,
               coalesce(u.completion_tokens, 0)::bigint AS completion_tokens,
               coalesce(u.avg_latency_ms, 0)::int AS avg_latency_ms,
               coalesce(r.actions, 0)::int AS actions,
               coalesce(r.refused, 0)::int AS refused,
               coalesce(r.autopilot, 0)::int AS autopilot,
               coalesce(r.adjusted, 0)::int AS adjusted
        FROM agents a
        LEFT JOIN seats s ON s.agent_id = a.id
        LEFT JOIN usage u ON u.agent_id = a.id
        LEFT JOIN refused r ON r.agent_id = a.id
        GROUP BY a.id, a.name, a.model, u.prompt_tokens, u.completion_tokens, u.avg_latency_ms,
                 r.actions, r.refused, r.autopilot, r.adjusted
        ORDER BY won DESC, played DESC, a.name`)
    );
  }
}
