import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { GameClient } from '../src/mcp.ts';
import { Seat } from '../src/player.ts';
import type { Repo } from '../src/repo.ts';
import { DEFAULT_SETTINGS } from '../src/settings.ts';
import {
  answer,
  FakeClient,
  FakeRepo,
  httpError,
  makeAgent,
  makeProvider,
  playReply,
  stubFetch,
  type Handler,
} from './fakes.ts';

const STATE = `Round 1 · Allies
>>> IT IS YOUR MOVE. 2 legal action(s) are listed at the end.

LEGAL ACTIONS:
1. Done ordering
   command: {"kind":"FinishOrders"}
2. Order a unit
   command: {"kind":"OrderUnit"} · add "unitId" = one of [p1u1, p1u3]`;

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

function seat(handler: Handler, over: { maxSteps?: number; budgetMs?: number } = {}) {
  const repo = new FakeRepo();
  const client = new FakeClient(handler);
  const logs: string[] = [];
  const s = new Seat({
    repo: repo as unknown as Repo,
    settings: { ...DEFAULT_SETTINGS, diaryMemory: 0 },
    matchId: 1,
    gameId: 'g1',
    side: 'Allies',
    agent: makeAgent(1, { maxStepsPerTurn: over.maxSteps ?? 10 }),
    provider: makeProvider(),
    client: client as unknown as GameClient,
    signal: new AbortController().signal,
    log: (m) => logs.push(m),
    outage: { budgetMs: over.budgetMs ?? 5000, baseMs: 1 },
  });
  return { s, repo, client, logs };
}

/** One move (STATE), then the game is over; `submit` answers the commands. */
const oneMove = (submit: Handler): Handler => {
  let waits = 0;
  return (name, args, attempts) => {
    if (name === 'get_rules') return answer({}, '## Rules');
    if (name === 'wait_for_turn')
      return ++waits === 1
        ? answer({ yourTurn: true }, STATE)
        : answer({ status: 'finished' });
    if (name === 'submit_command') return submit(name, args, attempts);
    if (name === 'get_game_state') return answer({ yourTurn: false });
    throw new Error(`unexpected call ${name}`);
  };
};

test('a game-server outage is waited out instead of failing the match', async () => {
  let failures = 0;
  const { s, client, logs } = seat((name) => {
    if (name === 'wait_for_turn' && failures++ < 3)
      throw new Error('fetch failed: ECONNREFUSED');
    return answer({ status: 'finished' });
  });
  assert.equal(await s.run(), 'finished');
  assert.equal(client.count('wait_for_turn'), 4);
  assert.equal(logs.filter((l) => l.includes('unreachable')).length, 3);
});

test('a rejected player key is not retried', async () => {
  const { s, client } = seat(() => {
    throw httpError(401);
  });
  await assert.rejects(s.run(), /401/);
  assert.equal(client.count('wait_for_turn'), 1);
});

test('an outage longer than the budget still fails', async () => {
  const { s } = seat(
    () => {
      throw new Error('fetch failed');
    },
    { budgetMs: 20 }
  );
  await assert.rejects(s.run(), /fetch failed/);
});

test('the log records the action actually sent and how the harness changed it', async () => {
  // Action 9 does not exist; its fields fit action 2 only
  restore = stubFetch(() =>
    playReply({ action: 9, fields: { unitId: 'p1u3' }, why: 'Advance.' })
  );
  const { s, repo, client } = seat(
    oneMove(() => answer({ yourTurn: false }, 'Accepted.'))
  );
  await s.prepare();
  assert.equal(await s.run(), 'finished');
  const sent = client.calls.find((c) => c.name === 'submit_command')!;
  assert.deepEqual(sent.args.command, { kind: 'OrderUnit', unitId: 'p1u3' });
  assert.equal(repo.actions.length, 1);
  assert.equal(repo.actions[0].actionNo, 2);
  assert.equal(repo.actions[0].label, 'Order a unit');
  assert.match(String(repo.actions[0].adjusted), /took action 2/);
  assert.equal(repo.turns[0].endedAt, 'ended');
});

test('a command sent as the model chose has no adjustment', async () => {
  restore = stubFetch(() =>
    playReply({ action: 2, fields: { unitId: 'p1u1' }, why: 'Advance.' })
  );
  const { s, repo } = seat(oneMove(() => answer({ yourTurn: false }, 'Accepted.')));
  await s.prepare();
  await s.run();
  assert.equal(repo.actions[0].actionNo, 2);
  assert.equal(repo.actions[0].adjusted, null);
});

test('the autopilot stops after a few refused commands instead of repeating one', async () => {
  // No model steps: the autopilot plays at once; the server refuses everything
  // and answers with a longer list, so the cap (not running out) ends it
  const longer = `${STATE}
3. Done commanding
   command: {"kind":"FinishCommands"}
4. End your turn
   command: {"kind":"EndTurn"}`;
  const { s, repo, client, logs } = seat(
    oneMove(() => answer({}, `REFUSED: no.\nNothing changed.\n${longer}`, false)),
    { maxSteps: 0 }
  );
  await s.prepare();
  assert.equal(await s.run(), 'finished');
  const sent = client.calls
    .filter((c) => c.name === 'submit_command')
    .map((c) => JSON.stringify(c.args.command));
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent).size, 3, 'each refused command is tried once');
  assert.ok(repo.actions.every((a) => a.source === 'autopilot'));
  assert.ok(logs.some((l) => l.includes('autopilot gave up after 3')));
});

test('a lost autopilot command is followed by a fresh look at the game', async () => {
  const { s, repo, client } = seat(
    oneMove(() => {
      throw new Error('socket hang up');
    }),
    { maxSteps: 0 }
  );
  await s.prepare();
  assert.equal(await s.run(), 'finished');
  assert.equal(client.count('submit_command'), 1);
  assert.equal(client.count('get_game_state'), 1);
  assert.equal(repo.actions.length, 0, 'an unknown outcome is not logged as sent');
});

test('an internal failure of the game server is waited out like an outage (BFG-2)', async () => {
  let failures = 0;
  const { s, client } = seat((name) =>
    name === 'wait_for_turn' && failures++ < 2
      ? answer({}, 'The server failed to handle that request.', false)
      : answer({ status: 'finished' })
  );
  assert.equal(await s.run(), 'finished');
  assert.equal(client.count('wait_for_turn'), 3);
});

test('a refusal is not retried (BFG-2)', async () => {
  const { s, client } = seat(() => answer({}, 'No such game', false));
  await assert.rejects(s.run(), /No such game/);
  assert.equal(client.count('wait_for_turn'), 1);
});

test('a wrong address is not taken for an outage', async () => {
  const { s, client } = seat(() => {
    throw httpError(404);
  });
  await assert.rejects(s.run(), /404/);
  assert.equal(client.count('wait_for_turn'), 1);
});
