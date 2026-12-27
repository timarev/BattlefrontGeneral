-- BattlefrontGeneral: LLM providers, players, matches, the match log and the
-- players' diaries.

-- Key/value settings edited in the admin panel (game server address, defaults)
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- An OpenAI-compatible endpoint: OpenAI, OpenRouter, Ollama, LM Studio, vLLM...
CREATE TABLE providers (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  base_url   TEXT NOT NULL,
  api_key    TEXT NOT NULL DEFAULT '',
  -- Extra HTTP headers sent with every request (e.g. OpenRouter's HTTP-Referer)
  headers    JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A player: one model on one provider, seated in the game with one player key
CREATE TABLE agents (
  id                 SERIAL PRIMARY KEY,
  name               TEXT NOT NULL UNIQUE,
  provider_id        INTEGER NOT NULL REFERENCES providers (id) ON DELETE RESTRICT,
  model              TEXT NOT NULL,
  -- The game server's player API key (bfp_...) and the name it belongs to
  game_player_key    TEXT NOT NULL DEFAULT '',
  game_player_name   TEXT,
  temperature        REAL,
  max_tokens         INTEGER,
  -- 'native': OpenAI function calling; 'json': the model answers with a JSON object
  tool_mode          TEXT NOT NULL DEFAULT 'native' CHECK (tool_mode IN ('native', 'json')),
  -- Merged into every chat request (reasoning_effort, top_p, max_completion_tokens...)
  extra_params       JSONB NOT NULL DEFAULT '{}',
  -- Persona or strategy notes added to the system prompt
  instructions       TEXT NOT NULL DEFAULT '',
  max_steps_per_turn INTEGER NOT NULL DEFAULT 60,
  enabled            BOOLEAN NOT NULL DEFAULT true,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One game on the game server, played by up to two of our agents
CREATE TABLE matches (
  id              SERIAL PRIMARY KEY,
  game_id         TEXT,
  scenario        TEXT,
  -- pending, joining, waiting (for an opponent), running, finished, aborted, stopped, error
  status          TEXT NOT NULL DEFAULT 'pending',
  allies_agent_id INTEGER REFERENCES agents (id) ON DELETE SET NULL,
  axis_agent_id   INTEGER REFERENCES agents (id) ON DELETE SET NULL,
  -- 'Allies', 'Axis' or NULL
  winner          TEXT,
  allies_medals   INTEGER,
  axis_medals     INTEGER,
  end_reason      TEXT,
  error           TEXT,
  options         JSONB NOT NULL DEFAULT '{}',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at      TIMESTAMPTZ,
  finished_at     TIMESTAMPTZ
);
CREATE INDEX matches_status ON matches (status);

-- Each time it became one side's move: the board as that player saw it
CREATE TABLE turns (
  id          BIGSERIAL PRIMARY KEY,
  match_id    INTEGER NOT NULL REFERENCES matches (id) ON DELETE CASCADE,
  agent_id    INTEGER REFERENCES agents (id) ON DELETE SET NULL,
  side        TEXT NOT NULL,
  turn_no     INTEGER NOT NULL,
  round       INTEGER,
  state_text  TEXT NOT NULL,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at    TIMESTAMPTZ
);
CREATE INDEX turns_match ON turns (match_id, id);

-- Every command a player sent, accepted or refused, with the server's answer
CREATE TABLE actions (
  id          BIGSERIAL PRIMARY KEY,
  match_id    INTEGER NOT NULL REFERENCES matches (id) ON DELETE CASCADE,
  turn_id     BIGINT REFERENCES turns (id) ON DELETE CASCADE,
  agent_id    INTEGER REFERENCES agents (id) ON DELETE SET NULL,
  side        TEXT NOT NULL,
  action_no   INTEGER,
  label       TEXT,
  command     JSONB NOT NULL,
  accepted    BOOLEAN NOT NULL,
  -- 'llm' (the model chose it) or 'autopilot' (the harness stepped in)
  source      TEXT NOT NULL DEFAULT 'llm',
  events      JSONB NOT NULL DEFAULT '[]',
  response    TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX actions_match ON actions (match_id, id);

-- The player's diary: plans, the reason for each command, native reasoning,
-- autopilot notes and the reflection after the game
CREATE TABLE diary (
  id          BIGSERIAL PRIMARY KEY,
  match_id    INTEGER NOT NULL REFERENCES matches (id) ON DELETE CASCADE,
  turn_id     BIGINT REFERENCES turns (id) ON DELETE CASCADE,
  action_id   BIGINT REFERENCES actions (id) ON DELETE SET NULL,
  agent_id    INTEGER REFERENCES agents (id) ON DELETE SET NULL,
  side        TEXT NOT NULL,
  -- plan, thought, rationale, reasoning, autopilot, reflection
  kind        TEXT NOT NULL,
  content     TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX diary_match ON diary (match_id, id);

-- Every request to a model, for cost and latency
CREATE TABLE llm_calls (
  id                BIGSERIAL PRIMARY KEY,
  match_id          INTEGER REFERENCES matches (id) ON DELETE CASCADE,
  turn_id           BIGINT REFERENCES turns (id) ON DELETE CASCADE,
  agent_id          INTEGER REFERENCES agents (id) ON DELETE SET NULL,
  model             TEXT NOT NULL,
  prompt_tokens     INTEGER,
  completion_tokens INTEGER,
  reasoning_tokens  INTEGER,
  latency_ms        INTEGER NOT NULL,
  ok                BOOLEAN NOT NULL,
  error             TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX llm_calls_match ON llm_calls (match_id);
CREATE INDEX llm_calls_agent ON llm_calls (agent_id);
