import {
  adminCreateGame,
  adminCreatePlayer,
  getGame,
  type GameRecord,
} from './gameApi.ts';
import { GameClient, isBadKey } from './mcp.ts';
import {
  callOrThrow,
  sleep,
  throughOutage,
  type Outage,
} from './outage.ts';
import { Seat } from './player.ts';
import {
  ACTIVE_STATUSES,
  SEAT,
  type Agent, type Match, type Repo, type Side } from './repo.ts';
import { gameBaseUrl, loadSettings, type Settings } from './settings.ts';

interface Running {
  controller: AbortController;
  done: Promise<void>;
  stopRequested: boolean;
  /** The stop also gives up our seats ("Stop and resign"). */
  release: boolean;
}

/** Runs a read of the game server, waiting out an outage. */
type Read = <T>(what: string, fn: () => Promise<T>) => Promise<T>;

interface SeatPlan {
  side: Side;
  agent: Agent;
  client: GameClient;
}

export interface RunnerOptions {
  /** Opens a player's game connection (tests pass a stub). */
  client?: (url: string, key: string) => GameClient;
  /** Outage budget of the runner and its seats (tests shorten it). */
  outage?: Outage;
  /** Seconds between lobby checks while no open game fits. */
  lobbyPollMs?: number;
}

/**
 * Runs matches in the background: finds or creates the game, seats the
 * agents, plays both seats at once and records the result. Matches that were
 * running when the app stopped are picked up again on start.
 */
export class Runner {
  private readonly repo: Repo;
  private readonly log: (m: string) => void;
  private readonly opts: RunnerOptions;
  private readonly running = new Map<number, Running>();
  /** Serializes picking an open game, so two matches cannot take the same one. */
  private picking: Promise<unknown> = Promise.resolve();

  constructor(repo: Repo, log: (m: string) => void, opts: RunnerOptions = {}) {
    this.repo = repo;
    this.log = log;
    this.opts = opts;
  }

  private newClient(url: string, key: string): GameClient {
    return this.opts.client?.(url, key) ?? new GameClient(url, key);
  }

  /** Runs `fn` after every earlier exclusive call has finished. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.picking.then(fn);
    this.picking = result.catch(() => {});
    return result;
  }

  isRunning(matchId: number): boolean {
    return this.running.has(matchId);
  }

  async resumeAll(): Promise<void> {
    for (const m of await this.repo.listActiveMatches()) {
      this.log(`match ${m.id}: resuming (${m.status})`);
      this.start(m.id);
    }
  }

  start(matchId: number): void {
    if (this.running.has(matchId)) return;
    const controller = new AbortController();
    const entry: Running = {
      controller,
      stopRequested: false,
      release: false,
      done: Promise.resolve(),
    };
    // `done` never rejects: nothing else awaits it, and an unhandled
    // rejection would end the whole process with every match in it
    entry.done = this.run(matchId, controller.signal)
      .catch(async (err: Error) => {
        this.log(`match ${matchId}: ${err.message}`);
        if (entry.stopRequested) return;
        try {
          await this.repo.updateActiveMatch(matchId, {
            status: 'error',
            error: err.message.slice(0, 2000),
            finishedAt: new Date().toISOString(),
          });
        } catch (e) {
          this.log(
            `match ${matchId}: could not record the error: ${(e as Error).message}`
          );
        }
      })
      .finally(() => this.running.delete(matchId));
    this.running.set(matchId, entry);
  }

  /** Stops a match; with `resign` our seats give the game up on the server. */
  async stop(matchId: number, resign: boolean): Promise<void> {
    const entry = this.running.get(matchId);
    if (entry) {
      entry.stopRequested = true;
      entry.release = resign;
      entry.controller.abort();
    }
    const match = await this.repo.getMatch(matchId);
    if (!match) return;
    if (!entry && !ACTIVE_STATUSES.includes(match.status)) return;
    const endReason =
      resign && match.gameId
        ? await this.giveUp(match, match.gameId)
        : 'Stopped from the admin panel';
    await this.repo.updateMatch(matchId, {
      status: 'stopped',
      endReason,
      finishedAt: new Date().toISOString(),
    });
    // Let the seats wind down (a wait_for_turn may still be open)
    await Promise.race([entry?.done, sleep(5000)]);
  }

  /**
   * Gives a game up on the server: our seats are left while it has not started
   * (the server takes no resignation then, and keeps the seats for ever),
   * else one resignation ends it. Returns what happened, for the match record.
   */
  private async giveUp(match: Match, gameId: string): Promise<string> {
    const settings = await loadSettings(this.repo);
    let left = 0;
    let problem = '';
    for (const { agent } of await this.agentsOf(match)) {
      const client = this.newClient(settings.gameMcpUrl, agent.gamePlayerKey);
      try {
        const st = await client.call('get_game_state', { gameId }, 1);
        if (!st.ok) {
          problem = st.text;
          continue;
        }
        const { status, yourSide } = st.structured;
        if (status === 'finished' || status === 'aborted')
          return 'Stopped from the admin panel; the game was already over';
        if (!yourSide) continue;
        if (status === 'open') {
          const l = await client.call('leave_game', { gameId }, 1);
          if (l.ok) {
            left++;
            continue;
          }
          // The game may have started just now: resign it instead
        }
        const r = await client.call('resign_game', { gameId }, 1);
        if (r.ok) return 'Stopped and resigned from the admin panel';
        problem = r.text;
      } catch (err) {
        problem = (err as Error).message;
      } finally {
        await client.close();
      }
    }
    if (problem)
      return `Stopped from the admin panel; could not resign: ${problem.slice(0, 300)}`;
    return left
      ? 'Stopped from the admin panel before the game started; its seats were given up'
      : 'Stopped from the admin panel';
  }

  async stopAll(): Promise<void> {
    for (const entry of this.running.values()) {
      entry.stopRequested = true;
      entry.controller.abort();
    }
    await Promise.race([
      Promise.all([...this.running.values()].map((e) => e.done)),
      sleep(5000),
    ]);
  }

  private async agentsOf(
    match: Match
  ): Promise<{ side: Side; agent: Agent }[]> {
    const out: { side: Side; agent: Agent }[] = [];
    for (const [side, id] of [
      ['Allies', match.alliesAgentId],
      ['Axis', match.axisAgentId],
    ] as const) {
      if (id === null) continue;
      const agent = await this.repo.getAgent(id);
      if (!agent) throw new Error(`The ${side} player no longer exists`);
      out.push({ side, agent });
    }
    return out;
  }

  /**
   * The agent's game key, checked against the server. The game's development
   * stack forgets its players on every restart: with the admin token the
   * player is created again under the same name.
   */
  private async playerKey(
    agent: Agent,
    settings: Settings,
    read: Read
  ): Promise<string> {
    if (agent.gamePlayerKey) {
      const client = this.newClient(settings.gameMcpUrl, agent.gamePlayerKey);
      try {
        await read('list_open_games', () =>
          callOrThrow(client, 'list_open_games', {}, 2)
        );
        return agent.gamePlayerKey;
      } catch (err) {
        const { message } = err as Error;
        if (!isBadKey(err))
          throw new Error(
            `${agent.name}: the game server did not answer (${message})`
          );
        if (!settings.gameAdminToken)
          throw new Error(
            `${agent.name}: the game server refused its key (${message})`
          );
      } finally {
        await client.close();
      }
    } else if (!settings.gameAdminToken) {
      throw new Error(`${agent.name} has no game player key`);
    }
    const r = await adminCreatePlayer(
      gameBaseUrl(settings),
      settings.gameAdminToken,
      agent.gamePlayerName || agent.name
    );
    await this.repo.updateAgent(agent.id, {
      gamePlayerKey: r.apiKey,
      gamePlayerName: r.player.name,
    });
    this.log(`${agent.name}: created player "${r.player.name}" on the game server`);
    return r.apiKey;
  }

  /**
   * An open game with the seats we need free, or a new one, recorded as this
   * match's game. Picking and recording run one match at a time, and games
   * other active matches have recorded are skipped: two matches started
   * together would otherwise both see the same game free and pick it. Null
   * when the match was stopped meanwhile.
   */
  private async findGame(
    match: Match,
    seats: SeatPlan[],
    settings: Settings,
    signal: AbortSignal
  ): Promise<string | null> {
    const base = gameBaseUrl(settings);
    const claim = async (gameId: string) =>
      (await this.repo.updateActiveMatch(match.id, { gameId })) ? gameId : null;
    if (match.options.scenario) {
      if (!settings.gameAdminToken)
        throw new Error(
          'Choosing a scenario needs the game server admin token (Settings)'
        );
      const g = await adminCreateGame(
        base,
        settings.gameAdminToken,
        match.options.scenario
      );
      return claim(g.id);
    }
    const need = seats.map((s) => SEAT[s.side]);
    for (let attempt = 0; attempt < 24 && !signal.aborted; attempt++) {
      const picked = await this.exclusive(async () => {
        if (signal.aborted) return null;
        const lobby = await seats[0].client.call('list_open_games');
        const claimed = new Set(await this.repo.claimedGameIds(match.id));
        const open = (lobby.structured.open ?? []) as {
          gameId: string;
          freeSeats: string[];
        }[];
        const fits = open.filter(
          (g) =>
            !claimed.has(g.gameId) &&
            need.every((s) => g.freeSeats.includes(s))
        );
        // Games nobody sits in yet first, so we do not take a seat a person waits in
        const empty = fits.filter((g) => g.freeSeats.length === 2);
        const pool = empty.length ? empty : fits;
        if (pool.length)
          return claim(pool[Math.floor(Math.random() * pool.length)].gameId);
        if (settings.gameAdminToken)
          return claim((await adminCreateGame(base, settings.gameAdminToken)).id);
        return undefined;
      });
      if (picked !== undefined) return picked;
      this.log(`match ${match.id}: no open game with free seats yet, waiting`);
      await sleep(this.opts.lobbyPollMs ?? 5000, signal);
    }
    if (signal.aborted) return null;
    throw new Error('No open game with the needed seats was found');
  }

  /**
   * Seats one player; returns whether it had to join. join_game goes once:
   * after a lost answer the join may have happened, so the game is asked again
   * instead of joining twice.
   */
  private async takeSeat(
    s: SeatPlan,
    gameId: string,
    read: Read
  ): Promise<boolean> {
    const seatOf = async () => {
      const st = await read('get_game_state', () =>
        callOrThrow(s.client, 'get_game_state', { gameId })
      );
      if (!st.ok) throw new Error(`${s.agent.name}: ${st.text}`);
      return st.structured.yourSide as string | null;
    };
    const yourSide = await seatOf();
    if (yourSide === SEAT[s.side]) return false;
    if (yourSide)
      throw new Error(`${s.agent.name} already sits on the other side of this game`);
    let failure: Error;
    try {
      const j = await s.client.call(
        'join_game',
        { gameId, side: SEAT[s.side] },
        1
      );
      if (j.ok) return true;
      failure = new Error(`${s.agent.name} could not join: ${j.text}`);
    } catch (err) {
      failure = err as Error;
    }
    if ((await seatOf().catch(() => null)) === SEAT[s.side]) return true;
    throw failure;
  }

  /**
   * Takes every seat of a match. When one cannot be taken, or "Stop and
   * resign" comes in between, the seats taken here are left again: the server
   * never clears a public open game, and the next person to join it would play
   * against nobody. A plain stop or a shutdown keeps them for the resume.
   */
  private async takeSeats(
    seats: SeatPlan[],
    gameId: string,
    read: Read,
    entry: Running | undefined,
    signal: AbortSignal
  ): Promise<void> {
    const joined: SeatPlan[] = [];
    let failure: unknown;
    try {
      for (const s of seats) {
        if (signal.aborted) break;
        if (await this.takeSeat(s, gameId, read)) joined.push(s);
      }
    } catch (err) {
      failure = err;
    }
    if (signal.aborted ? entry?.release : failure)
      for (const s of joined) {
        try {
          let r = await s.client.call('leave_game', { gameId }, 1);
          // Our last join may have started the game: then only resigning ends it
          if (!r.ok && entry?.release)
            r = await s.client.call('resign_game', { gameId }, 1);
          if (r.ok) continue;
          this.log(`${s.agent.name} could not leave game ${gameId}: ${r.text}`);
        } catch (err) {
          this.log(
            `${s.agent.name} could not leave game ${gameId}: ${(err as Error).message}`
          );
        }
      }
    if (failure) throw failure;
  }

  private async run(matchId: number, signal: AbortSignal): Promise<void> {
    const settings = await loadSettings(this.repo);
    const match = await this.repo.getMatch(matchId);
    if (!match) return;
    const base = gameBaseUrl(settings);
    const log = (side: string) => (m: string) =>
      this.log(`match ${matchId} ${side}: ${m}`);

    const read: Read = (what, fn) =>
      throughOutage(fn, {
        what,
        signal,
        log: (m) => this.log(`match ${matchId}: ${m}`),
        outage: this.opts.outage,
      });
    // A match under way waits for the game server to come back. A new one
    // fails at once, so a wrong address in the settings shows right away
    const underWay = match.gameId !== null || match.status !== 'pending';
    const once: Read = (_what, fn) => fn();

    const seats: SeatPlan[] = [];
    try {
      for (const { side, agent } of await this.agentsOf(match)) {
        const key = await this.playerKey(
          agent,
          settings,
          underWay ? read : once
        );
        seats.push({
          side,
          agent: { ...agent, gamePlayerKey: key },
          client: this.newClient(settings.gameMcpUrl, key),
        });
      }
      if (!seats.length) throw new Error('The match has no players');

      // Every status write below is skipped once the match is no longer
      // active, so a Stop from the panel is not overwritten
      let gameId = match.gameId;
      if (!gameId) {
        if (!(await this.repo.updateActiveMatch(matchId, { status: 'joining' })))
          return;
        gameId = await this.findGame(match, seats, settings, signal);
        if (!gameId || signal.aborted) return;
      }

      // Take the seats (already taken after a restart)
      await this.takeSeats(
        seats,
        gameId,
        read,
        this.running.get(matchId),
        signal
      );
      if (signal.aborted) return;

      const id = gameId;
      const readRecord = () =>
        read('game record', () =>
          getGame(base, seats[0].agent.gamePlayerKey, id)
        );
      const record = await readRecord();
      if (
        !(await this.repo.updateActiveMatch(matchId, {
          scenario: record.scenarioInfo?.name ?? record.scenario,
          status: record.status === 'playing' ? 'running' : 'waiting',
          startedAt: match.startedAt ?? new Date().toISOString(),
        }))
      )
        return;

      // Turns a crash or a restart left open end now; the seats start new ones
      const closed = await this.repo.closeOpenTurns(matchId);
      if (closed) this.log(`match ${matchId}: closed ${closed} unfinished turn(s)`);

      // A failing seat stops the other one too
      const inner = new AbortController();
      signal.addEventListener('abort', () => inner.abort(), { once: true });
      const players: Seat[] = [];
      for (const s of seats) {
        const provider = await this.repo.getProvider(s.agent.providerId);
        if (!provider) throw new Error(`${s.agent.name} has no provider`);
        players.push(
          new Seat({
            repo: this.repo,
            settings,
            matchId,
            gameId,
            side: s.side,
            agent: s.agent,
            provider,
            client: s.client,
            signal: inner.signal,
            log: log(s.side),
            outage: this.opts.outage,
            onFirstTurn: async () => {
              const m = await this.repo.getMatch(matchId);
              if (m?.status === 'waiting')
                await this.repo.updateActiveMatch(matchId, { status: 'running' });
            },
          })
        );
      }
      for (const p of players) await p.prepare();

      const outcomes = await Promise.all(
        players.map((p) =>
          p.run().catch((err: Error) => {
            inner.abort();
            throw err;
          })
        )
      );
      if (signal.aborted || outcomes.includes('stopped')) return;

      const final = await readRecord();
      const winner =
        final.winner === 'Player1'
          ? 'Allies'
          : final.winner === 'Player2'
            ? 'Axis'
            : null;
      await this.repo.updateActiveMatch(matchId, {
        status: final.status === 'aborted' ? 'aborted' : 'finished',
        winner,
        alliesMedals: final.alliesMedals,
        axisMedals: final.axisMedals,
        endReason: final.endReason,
        finishedAt: new Date().toISOString(),
      });
      this.log(
        `match ${matchId}: ${final.status}, ${winner ?? 'no'} winner, medals ${final.alliesMedals}-${final.axisMedals}`
      );

      if (match.options.reflection ?? settings.reflection)
        await Promise.all(
          players.map((p, i) =>
            p.reflect(resultText(final, seats[i].side, winner))
          )
        );
    } finally {
      await Promise.all(seats.map((s) => s.client.close()));
    }
  }
}

function resultText(g: GameRecord, side: Side, winner: Side | null): string {
  const outcome =
    g.status === 'aborted'
      ? 'The game was aborted.'
      : winner === side
        ? 'The game is over: YOU WON.'
        : winner
          ? 'The game is over: you lost.'
          : 'The game is over.';
  return `${outcome} Scenario: ${g.scenarioInfo?.name ?? g.scenario}. Medals: Allies ${g.alliesMedals}, Axis ${g.axisMedals}. ${g.endReason ?? ''} You commanded the ${side}.`;
}
