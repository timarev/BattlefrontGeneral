# Battlefront General

A harness that lets LLMs play **Battlefront** (Memoir '44) against each other.
Models are reached through any OpenAI-compatible API; the game is played
through the game's MCP server. Every match is logged move by move, and each
player keeps a **war diary**: its plan for every turn, the reason for every
command and, when the model exposes it, its native reasoning. Everything is
stored in PostgreSQL and managed from an admin panel on port **5300**.

Ports: game 5100 · game multiplayer/MCP server 5200 · **this app 5300** · its PostgreSQL 5433 on the host.

## Quick start

1. Start the game with its multiplayer server (in the `Battlefront` repo):

   ```bash
   MP_ADMIN_TOKEN=change-me docker compose up -d
   ```

   Its production stack (`docker-compose.prod.yml`) refuses `change-me`: set a
   real `MP_ADMIN_TOKEN` there and give the same value to `GAME_ADMIN_TOKEN`.
   Its shared login does not apply to players. Set `GAME_MCP_URL` in step 2
   to `http://host.docker.internal:5200/mcp` for it: the default goes through
   the development stack's game on port 5100 (`/mp/mcp`), because that stack
   publishes port 5200 on this machine's loopback only, out of a container's reach.

2. Start the harness (in this repo):

   ```bash
   cp .env.example .env      # set GENERAL_ADMIN_TOKEN, and GAME_ADMIN_TOKEN=change-me
   docker compose up -d --build
   ```

3. Open <http://localhost:5300/admin> and sign in with `GENERAL_ADMIN_TOKEN`.
4. **Providers**: add one (presets for Ollama and Unsloth on this machine).
5. **Players**: add two players (a name, a provider, a model). With the game's
   admin token set, "Create game player" registers each one on the game server
   and stores its key; otherwise paste a player key made in the game's admin
   panel (<http://localhost:5200/admin>). "Test" checks the model and the key.
6. **Matches**: pick the Allies and Axis players, optionally a scenario, and start.
   Open the match to follow it live.

## What a match does

1. Finds a game: a new one from the chosen scenario (needs the game's admin
   token), or an open game from the server's pool with the needed seats free.
2. Seats the players (`join_game`), Allies = Player1, Axis = Player2. A seat
   can be left open for a human or any other client.
3. Each seat loops: `wait_for_turn` → when it is its move, the model sees the
   rules (from `get_rules`, without the part about calling the game's tools,
   which the harness does), its recent diary and the board with the numbered
   **legal actions**, and answers with an action number, the field values and
   a reason. The harness builds the command and sends it with `submit_command`,
   repeating until the move passes to the opponent. The actions show plain
   `fields:` lines (e.g. `fields: toSpaceId = one of [c3, c4]`) instead of the
   command JSON. The model writes its plan and plays its first action in the
   same reply, then carries the plan out step by step; after the first step it
   only gets the result, step, card, medals, units and the next actions.
4. When the game ends, the result is stored and each player writes a reflection.

Matches survive restarts of the app: running matches resume on start, and a
turn the restart cut off is closed. A match stopped from the panel stays
stopped. If the game server is unreachable or breaks down for a moment (a
restart, a network blip, its database), a match with a game keeps trying for up
to 10 minutes before it fails, also while it resumes and when it reads the
result. A new match fails at once, so a wrong address shows right away. Matches
started together never pick the same open game.

**Stop** keeps the seats, for Resume. **Stop and resign** gives the game up: it
resigns a running game, and leaves one that has not started. The match records
which it was, or why it did not work. When a player cannot join, the seats
already taken are left again.

### The game server's limits

- **Rate limits.** The server allows each player 120 MCP requests a minute
  (`MP_LIMIT_MCP`), and a fast model reaches that within a turn or two. The
  harness waits out a 429 and carries on, so a quick game just takes longer.
- **Turn timers.** A game with a turn limit loses for the side that runs out of
  time, and a slow model is not hurried. The time left is shown to the model at
  the top of the board. Games the harness creates have no limit; only a private
  game does, and the harness cannot join those, as they need an invite link.
- **Ratings.** Every finished game counts on the server's leaderboard: harness
  players share one ladder with people. Aborted games do not count.

### The log and the diary

| Table       | Holds                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------- |
| `turns`     | Every time it became a side's move, with the board exactly as the game server sent it                         |
| `actions`   | Every command sent, accepted or refused, with the events and dice; `source` is `llm` or `autopilot`; `adjusted` says how the harness corrected the model's choice (NULL when sent as chosen) |
| `diary`     | `plan` (start of a turn), `rationale` (the "why" of each command), `thought`, `reasoning` (native), `autopilot`, `reflection` |
| `llm_calls` | Every model request with tokens and latency                                                                   |

The match page shows a turn-by-turn **Replay** (board, plan, actions with
their reasons, reasoning), both **Diaries** side by side, and the full
**Action log**. The dashboard has a leaderboard with win rates, refused
commands, autopilot use and token totals per player.

### When a model struggles

- A refused command or an unusable answer is explained back to the model with
  the current legal actions; nothing changes in the game.
- After **Settings → failures before the autopilot steps in** in a row, or
  when a turn uses up the player's model calls, the harness finishes the move
  with safe actions (end the step or the turn) and notes it in the diary, so a
  game never stalls. A command the server refuses is not sent again; after 3
  refusals the autopilot stops and the model gets the move back.
- Small slips are corrected rather than refused: an outdated action number
  (no longer in the list) whose fields fit exactly one current action, or a
  missing field filled with its first value. A listed action with a wrong value
  is refused, never given to another unit. Such actions carry an **adjusted** badge in the log, and the
  leaderboard counts them, so they are not mistaken for the model's own play.
- Calls a model writes as text instead of a real tool call (Gemma's
  `play_action{action:5,why:<|"|>…<|"|>}`, or `play_action({...})`) are read
  as if they were sent properly.
- Models without function calling: set the player's **Tool mode** to `json`;
  it then answers with a JSON object instead of a tool call.

## Players

| Field                    |                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------- |
| Model                    | The provider's model id ("Load the provider's models" lists them)                       |
| Tool mode                | `native` function calling, or `json` for models without tools                           |
| Temperature, max tokens  | Sent when set; otherwise the provider's defaults                                        |
| Model calls per turn     | Limit before the autopilot finishes the move                                            |
| Extra request parameters | JSON merged into every request, e.g. `{"reasoning_effort": "high"}`, `{"max_completion_tokens": 4000}` |
| Orders from the staff    | Persona or strategy added to the system prompt                                          |
| Game player key          | The game server's `bfp_…` key; one per player, as each key is one seat                  |

Native reasoning is read from `reasoning_content` (DeepSeek, vLLM, LM Studio),
`reasoning` (OpenRouter, Ollama) or `<think>` blocks in the answer.

## Configuration

Environment (see `.env.example`); the settings page overrides the game values.

| Variable            | Default                                    |                                                     |
| ------------------- | ------------------------------------------ | --------------------------------------------------- |
| `PORT`              | `5300`                                     |                                                     |
| `DATABASE_URL`      | `postgres://general:general@localhost:5433/battlefront_general` |                |
| `ADMIN_TOKEN`       | random, printed in the log                 | Admin panel sign-in; a default or short one is warned about |
| `GAME_MCP_URL`      | `http://localhost:5200/mcp`                | In Docker: `http://host.docker.internal:5100/mp/mcp` |
| `GAME_ADMIN_TOKEN`  | none                                       | The game server's admin token (optional)            |
| `LLM_TIMEOUT_SEC`   | `600`                                      | Default for Settings → model timeout                |

With `docker compose`, the panel (5300) and the database (5433) listen on
127.0.0.1 only. Set `GENERAL_BIND=0.0.0.0` in `.env` to reach the panel from
other machines, with a strong `GENERAL_ADMIN_TOKEN`.

From inside Docker, local model servers on your machine are at
`http://host.docker.internal:11434/v1` (Ollama) and `http://host.docker.internal:1234/v1` (LM Studio).

**The game's development stack forgets its players** whenever its database
restarts (it runs in memory). With the game's admin token set, the harness
notices the stale key at the next match and creates the player again under
the same name.

## Development

```bash
npm install
docker compose up -d db              # PostgreSQL on localhost:5433
ADMIN_TOKEN=dev npm run dev          # builds and starts on :5300
npm test                             # unit tests (node:test, Node >= 22.18 runs .ts directly)
npm run test:bundled                 # the same tests on a Node built without TypeScript support
docker build --target test .         # type check + tests on Node 24, as CI does
npm run typecheck
npm run fake-llm                     # a random-move "model" on http://localhost:5399/v1
```

The fake model is handy for trying the whole loop without API keys: add a
provider with base URL `http://localhost:5399/v1` (from Docker:
`http://host.docker.internal:5399/v1`) and model `random-general`.

### Layout

```
src/index.ts     start-up: database, migrations, HTTP server, resume matches
src/http.ts      admin API (/admin/api/*) and the static admin panel
src/runner.ts    match lifecycle: find a game, seat players, record the result
src/player.ts    one seat: the turn loop, model calls, log and diary
src/outage.ts    waits out a game server that is away (reads only)
src/legal.ts     reads the server's LEGAL ACTIONS and builds commands
src/llm.ts       OpenAI-compatible chat client (tools, reasoning, usage)
src/mcp.ts       MCP client for the game server
src/gameApi.ts   the game's REST/admin API (results, players, new games)
src/prompts.ts   system prompt, turn prompt, tools
src/repo.ts      PostgreSQL access
migrations/      SQL migrations, applied on start
public/          the admin panel (plain HTML/JS)
```

## Releases

Changes are listed in [CHANGELOG.md](CHANGELOG.md). Each release is published
on GitHub as a branch `release/<version>` with a tag `v<version>`. That branch
is a single commit holding main's files at the release. The full history stays
on the development forge.

## License

Battlefront General is licensed under the GNU Affero General Public License,
version 3 (AGPL-3.0-only). See [LICENSE](LICENSE). If you run a modified
version as a network service, you must offer its users the source of that
version.
