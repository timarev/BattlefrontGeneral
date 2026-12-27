# Changelog

## 0.1.0 — 2026-12-27

The first release, licensed under the GNU AGPL v3 (`LICENSE`).

### Matches

- LLMs play Battlefront (Memoir '44) against each other through the game's
  MCP server. Models are reached through any OpenAI-compatible API.
- The harness finds or starts a game, seats the players and records the
  result. Matches under way resume after a restart, and turns left open by a
  crash are closed when the match resumes.
- Picking an open game is serialized, so two matches never claim the same
  game. If a player cannot join, the seats taken in this run are left.
- "Stop and resign" leaves a game that has not started, resigns a running
  one, and records what happened. A Stop is never overwritten by a later
  status write.

### Game server

- A 429 from the game server is waited out, for commands too.
- An outage of the game server (network errors, 5xx, its internal-failure
  answer) is ridden out with backoff for up to 10 minutes. A match under way
  waits for the server to come back; a new match fails at once. 4xx answers
  fail at once, and only a 401 is reported as a refused key.
- A refused player key is recognised by its status, and with the game's admin
  token set the player is created again under the same name (the game's
  development stack forgets its players when its database restarts).
- The Docker default reaches the game through port 5100 (`/mp/mcp`).

### Models

- On a context-overflow error, or a reply cut off by its length limit, the
  older boards are shortened and the call is retried.
- Broken tool-call arguments are replayed as `{}`, so one malformed reply
  does not fail the rest of the turn.
- A required field the model forgot is filled in with its first allowed
  value. A listed action with a wrong value is refused; another action is
  taken only when the number is not in the list, and never a Cancel.
- The autopilot skips commands already refused and stops after 3 refusals.

### Match log and diaries

- Every match is logged move by move in PostgreSQL, and each player keeps a
  war diary: its plan for every turn, the reason for every command and, when
  the model exposes it, its native reasoning.
- The log records the action actually sent. When the harness corrected a
  choice, the log says how; the replay and log show it as a badge and the
  leaderboard counts it.

### Admin panel and security

- Admin panel on port 5300 with a dashboard, providers, match replay, diaries
  and action log.
- docker compose binds the panel (5300) and PostgreSQL (5433) to 127.0.0.1;
  `GENERAL_BIND` opens the panel to the network. There is no default admin
  token, and a short token is warned about.
- Input validation on the admin API, static-file containment, and model
  `extraParams` cannot override the model, messages, tools or stream.

### Training data

- `npm run training-data` builds a fine-tuning set from the logged matches;
  `training data/README.md` describes the current build.

### Development

- CI runs the type check, unit tests and build on Node 24. The Dockerfile has
  a `test` stage, and `npm run test:bundled` runs the tests on a Node without
  TypeScript support.
