import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { GameClient } from '../src/mcp.ts';
import type { Repo } from '../src/repo.ts';
import { Runner } from '../src/runner.ts';
import {
  answer,
  FakeClient,
  FakeRepo,
  httpError,
  makeAgent,
  makeMatch,
  stubFetch,
  until,
  type Handler,
} from './fakes.ts';

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

/** The game's REST answer for getGame (the runner reads the scenario and result there). */
function stubGameApi(status: 'playing' | 'finished' = 'finished') {
  restore = stubFetch((url) => {
    const id = decodeURIComponent(url.split('/api/games/')[1] ?? '');
    return {
      game: {
        id,
        scenario: 'pegasus',
        scenarioInfo: { name: 'Pegasus Bridge' },
        status,
        player1Name: null,
        player2Name: null,
        moveCount: 0,
        round: 1,
        winner: null,
        alliesMedals: 0,
        axisMedals: 0,
        endReason: null,
      },
    };
  });
}

function runner(repo: FakeRepo, handler: Handler) {
  const clients: FakeClient[] = [];
  const logs: string[] = [];
  const r = new Runner(repo as unknown as Repo, (m) => logs.push(m), {
    client: () => {
      const c = new FakeClient(handler);
      clients.push(c);
      return c as unknown as GameClient;
    },
    outage: { budgetMs: 1000, baseMs: 1 },
    lobbyPollMs: 1,
  });
  const calls = (name: string) =>
    clients.flatMap((c) => c.calls).filter((c) => c.name === name);
  return { r, logs, calls };
}

test('a database failure while recording a match error is logged, not fatal', async () => {
  const repo = new FakeRepo();
  repo.matches.set(1, makeMatch(1));
  repo.getSettings = async () => {
    throw new Error('db down');
  };
  repo.updateActiveMatch = async () => {
    throw new Error('db still down');
  };
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  try {
    const { r, logs } = runner(repo, () => answer());
    r.start(1);
    await until(() => !r.isRunning(1));
    await new Promise((res) => setTimeout(res, 20));
    assert.deepEqual(rejections, []);
    assert.ok(logs.some((l) => l.includes('could not record the error: db still down')));
  } finally {
    process.off('unhandledRejection', onRejection);
  }
});

test('a match stopped while it takes its seats stays stopped', async () => {
  stubGameApi('playing');
  const repo = new FakeRepo();
  repo.matches.set(1, makeMatch(1, { gameId: 'g1' }));
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { r, calls } = runner(repo, async (name) => {
    if (name === 'get_game_state') {
      await gate;
      return answer({ yourSide: 'Player1' });
    }
    // Reached only if the stop is ignored: the game ends at once, so such a
    // regression shows as a wrong status instead of a hang
    if (name === 'wait_for_turn') return answer({ status: 'finished' });
    return answer();
  });
  r.start(1);
  await until(() => calls('get_game_state').length > 0);
  const stopping = r.stop(1, false);
  await until(() => repo.matches.get(1)!.status === 'stopped');
  release();
  await stopping;
  await until(() => !r.isRunning(1));
  assert.equal(repo.matches.get(1)!.status, 'stopped');
  assert.equal(calls('wait_for_turn').length, 0);
});

test('a match stopped elsewhere is not written back to running', async () => {
  // The status changes under the runner (another instance, or SQL): no abort signal
  stubGameApi('playing');
  const repo = new FakeRepo();
  repo.matches.set(1, makeMatch(1, { gameId: 'g1' }));
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { r, calls } = runner(repo, async (name) => {
    if (name === 'get_game_state') {
      await gate;
      return answer({ yourSide: 'Player1' });
    }
    // Reached only if the stop is ignored: the game ends at once, so such a
    // regression shows as a wrong status instead of a hang
    if (name === 'wait_for_turn') return answer({ status: 'finished' });
    return answer();
  });
  r.start(1);
  await until(() => calls('get_game_state').length > 0);
  repo.matches.get(1)!.status = 'stopped';
  release();
  await until(() => !r.isRunning(1));
  assert.equal(repo.matches.get(1)!.status, 'stopped');
  assert.equal(repo.closeOpenTurnsCalls, 0);
  assert.equal(calls('wait_for_turn').length, 0);
});

test('two matches started together do not take the same open game', async () => {
  stubGameApi('finished');
  const repo = new FakeRepo();
  repo.matches.set(1, makeMatch(1));
  repo.matches.set(2, makeMatch(2));
  // The lobby keeps listing G1 as free (it lags behind the joins): only the
  // claim in the database keeps the second match off it. The first match
  // stays in its game (wait_for_turn blocks) while the second one searches.
  const joined = new Set<string>();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { r, calls } = runner(repo, async (name, args) => {
    const gameId = String(args.gameId ?? '');
    if (name === 'list_open_games')
      return answer({ open: [{ gameId: 'G1', freeSeats: ['Player1', 'Player2'] }] });
    if (name === 'get_game_state')
      return answer({ yourSide: joined.has(gameId) ? 'Player1' : null });
    if (name === 'join_game') {
      joined.add(gameId);
      return answer();
    }
    if (name === 'wait_for_turn') {
      await gate;
      return answer({ status: 'finished' });
    }
    return answer({}, '## Rules');
  });
  r.start(1);
  r.start(2);
  await until(() => [...repo.matches.values()].some((m) => m.status === 'error'));
  release();
  await until(() => !r.isRunning(1) && !r.isRunning(2));
  const ms = [repo.matches.get(1)!, repo.matches.get(2)!];
  const won = ms.filter((m) => m.gameId === 'G1');
  const lost = ms.filter((m) => m.gameId !== 'G1');
  assert.equal(won.length, 1);
  assert.equal(won[0].status, 'finished');
  assert.equal(lost[0].status, 'error');
  assert.match(String(lost[0].error), /No open game/);
  // join_game is sent once: a retry after a lost answer could join twice
  assert.deepEqual(
    calls('join_game').map((c) => c.attempts),
    [1]
  );
  // The winner closed turns a crash may have left open before playing
  assert.equal(repo.closeOpenTurnsCalls, 1);
});

test('a join whose answer was lost counts when the seat is taken', async () => {
  stubGameApi('finished');
  const repo = new FakeRepo();
  repo.matches.set(1, makeMatch(1, { gameId: 'g1' }));
  let joined = false;
  const { r } = runner(repo, (name) => {
    if (name === 'get_game_state') return answer({ yourSide: joined ? 'Player1' : null });
    if (name === 'join_game') {
      joined = true; // it reached the server, but the answer did not come back
      throw new Error('socket hang up');
    }
    if (name === 'wait_for_turn') return answer({ status: 'finished' });
    return answer({}, '## Rules');
  });
  r.start(1);
  await until(() => !r.isRunning(1));
  assert.equal(repo.matches.get(1)!.status, 'finished');
});

test('a match with a game waits for the game server to come up (BFG-3)', async () => {
  stubGameApi('finished');
  const repo = new FakeRepo();
  repo.matches.set(1, makeMatch(1, { gameId: 'g1', status: 'running' }));
  let down = 4;
  const { r } = runner(repo, (name) => {
    if (down-- > 0) throw new Error('fetch failed');
    if (name === 'get_game_state') return answer({ yourSide: 'Player1' });
    if (name === 'wait_for_turn') return answer({ status: 'finished' });
    return answer({}, '## Rules');
  });
  await r.resumeAll();
  await until(() => !r.isRunning(1));
  assert.equal(repo.matches.get(1)!.status, 'finished');
});

test('a new match fails at once when nothing answers, and does not blame the key (BFG-3)', async () => {
  const repo = new FakeRepo();
  repo.matches.set(1, makeMatch(1));
  const { r, calls } = runner(repo, () => {
    throw new Error('fetch failed');
  });
  r.start(1);
  await until(() => !r.isRunning(1));
  const m = repo.matches.get(1)!;
  assert.equal(m.status, 'error');
  assert.match(String(m.error), /did not answer \(fetch failed\)/);
  assert.equal(calls('list_open_games').length, 1);
});

test('a rejected key is still reported as one (BFG-3)', async () => {
  const repo = new FakeRepo();
  repo.matches.set(1, makeMatch(1, { gameId: 'g1', status: 'running' }));
  const { r, calls } = runner(repo, () => {
    throw httpError(401);
  });
  r.start(1);
  await until(() => !r.isRunning(1));
  assert.match(String(repo.matches.get(1)!.error), /refused its key/);
  assert.equal(calls('list_open_games').length, 1);
});

/** The REST answer for one game that has finished with an Axis win. */
const finishedGame = () =>
  new Response(
    JSON.stringify({
      game: { id: 'g1', scenario: 's', status: 'finished', winner: 'Player2', alliesMedals: 2, axisMedals: 6, endReason: 'victory' },
    })
  );

const playedOut: Handler = (name) => {
  if (name === 'get_game_state') return answer({ yourSide: 'Player1' });
  if (name === 'wait_for_turn') return answer({ status: 'finished' });
  return answer({}, '## Rules');
};

test('the final result is read again after a failure (BFG-4)', async () => {
  let reads = 0;
  // Read 1 is the scenario when the match starts, 2 and 3 are the result
  restore = stubFetch(() => {
    reads++;
    if (reads === 2) return new Response('{"error":"Internal error"}', { status: 500 });
    if (reads === 3) throw new TypeError('fetch failed');
    return finishedGame();
  });
  const repo = new FakeRepo();
  repo.matches.set(1, makeMatch(1, { gameId: 'g1' }));
  const { r } = runner(repo, playedOut);
  r.start(1);
  await until(() => !r.isRunning(1));
  const m = repo.matches.get(1)!;
  assert.equal(m.status, 'finished');
  assert.equal(m.winner, 'Axis');
  assert.equal(reads, 4);
});

test('a result the server refuses to give is not asked for again (BFG-4)', async () => {
  let reads = 0;
  restore = stubFetch(() => {
    reads++;
    return new Response('{"error":"No such game"}', { status: 404 });
  });
  const repo = new FakeRepo();
  repo.matches.set(1, makeMatch(1, { gameId: 'g1' }));
  const { r } = runner(repo, playedOut);
  r.start(1);
  await until(() => !r.isRunning(1));
  assert.match(String(repo.matches.get(1)!.error), /No such game/);
  assert.equal(reads, 1);
});

/** A repo with two seated players and one match over game g1. */
function twoSeats() {
  const repo = new FakeRepo();
  repo.agents.set(2, makeAgent(2));
  repo.matches.set(1, makeMatch(1, { gameId: 'g1', status: 'waiting', axisAgentId: 2 }));
  return repo;
}

test('"Stop and resign" leaves a game that has not started (BFG-5)', async () => {
  const repo = twoSeats();
  const { r, calls } = runner(repo, (name) =>
    name === 'get_game_state'
      ? answer({ status: 'open', yourSide: 'Player1' })
      : answer()
  );
  await r.stop(1, true);
  assert.equal(calls('leave_game').length, 2, 'both seats are given up');
  assert.equal(calls('resign_game').length, 0);
  const m = repo.matches.get(1)!;
  assert.equal(m.status, 'stopped');
  assert.match(String(m.endReason), /before the game started/);
});

test('"Stop and resign" resigns a running game once (BFG-5)', async () => {
  const repo = twoSeats();
  const { r, calls } = runner(repo, (name) =>
    name === 'get_game_state'
      ? answer({ status: 'playing', yourSide: 'Player1' })
      : answer()
  );
  await r.stop(1, true);
  assert.equal(calls('resign_game').length, 1);
  assert.equal(calls('leave_game').length, 0);
  assert.match(String(repo.matches.get(1)!.endReason), /resigned/);
});

test('a resignation that did not go through is not recorded as one (BFG-5)', async () => {
  const repo = twoSeats();
  const { r } = runner(repo, () => {
    throw new Error('fetch failed');
  });
  await r.stop(1, true);
  const m = repo.matches.get(1)!;
  assert.equal(m.status, 'stopped');
  assert.match(String(m.endReason), /could not resign: fetch failed/);
});

test('a plain Stop keeps the seat (BFG-5)', async () => {
  const repo = twoSeats();
  const { r, calls } = runner(repo, () => answer({ status: 'open', yourSide: 'Player1' }));
  await r.stop(1, false);
  assert.equal(calls('leave_game').length, 0);
});

test('when the second player cannot join, the first one leaves the game (BFG-6)', async () => {
  const repo = twoSeats();
  const { r, calls } = runner(repo, (name, args) => {
    if (name === 'get_game_state') return answer({ status: 'open', yourSide: null });
    if (name === 'join_game' && args.side === 'Player2')
      return answer({}, 'You are already in 1 unfinished game(s)', false);
    return answer();
  });
  r.start(1);
  await until(() => !r.isRunning(1));
  assert.equal(repo.matches.get(1)!.status, 'error');
  assert.match(String(repo.matches.get(1)!.error), /could not join: You are already/);
  assert.equal(calls('leave_game').length, 1);
});

test('a seat held from before is kept when the other one cannot join (BFG-6)', async () => {
  const repo = twoSeats();
  let looks = 0;
  const { r, calls } = runner(repo, (name) => {
    // The first look is the Allies': already seated
    if (name === 'get_game_state')
      return answer({ status: 'open', yourSide: ++looks === 1 ? 'Player1' : null });
    if (name === 'join_game') return answer({}, 'refused', false);
    return answer();
  });
  r.start(1);
  await until(() => !r.isRunning(1));
  assert.equal(calls('leave_game').length, 0);
});

test('"Stop and resign" while the seats are being taken gives them up (BFG-5)', async () => {
  const repo = twoSeats();
  let release!: () => void;
  const gate = new Promise<void>((res) => (release = res));
  let joined = false;
  const { r, calls } = runner(repo, async (name) => {
    if (name === 'get_game_state')
      return answer({ status: 'open', yourSide: joined ? 'Player1' : null });
    if (name === 'join_game') {
      await gate;
      joined = true;
    }
    return answer();
  });
  r.start(1);
  await until(() => calls('join_game').length === 1);
  const stopping = r.stop(1, true);
  await until(() => repo.matches.get(1)!.status === 'stopped');
  release();
  await stopping;
  assert.equal(calls('join_game').length, 1, 'the second player does not join');
  assert.equal(calls('leave_game').length, 1);
});

test('"Stop and resign" during the join that starts the game resigns it (BFG-5)', async () => {
  const repo = twoSeats();
  let release!: () => void;
  const gate = new Promise<void>((res) => (release = res));
  let joins = 0;
  const { r, calls } = runner(repo, async (name) => {
    if (name === 'get_game_state') return answer({ status: 'open', yourSide: null });
    if (name === 'join_game' && ++joins === 2) await gate;
    if (name === 'leave_game') return answer({}, 'The game has started', false);
    return answer();
  });
  r.start(1);
  await until(() => calls('join_game').length === 2);
  const stopping = r.stop(1, true);
  await until(() => repo.matches.get(1)!.status === 'stopped');
  release();
  await stopping;
  assert.ok(calls('resign_game').length >= 1);
});
