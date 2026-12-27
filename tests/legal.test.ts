import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  autopilotChoice,
  buildCommand,
  parseEvents,
  parseLegalActions,
  parseRound,
} from '../src/legal.ts';
import { splitThink } from '../src/llm.ts';
import { shrinkToolText } from '../src/prompts.ts';

// The shape the game server's get_game_state prints (mp-server/src/mcp/view.ts)
const STATE = `GAME 6a50 — Le Dézert – Act II · PLAYING
You are the Axis (Player2) · Round 3 · Axis' turn · step: Battle
>>> IT IS YOUR MOVE. 4 legal action(s) are listed at the end.

LEGAL ACTIONS:
1. Move Special Forces at d3 again (after battling)
   command: {"kind":"MoveUnit","unitId":"p2u2"} · add "toSpaceId" = one of [d4, c1]
2. Air Power on the enemy
   command: {"kind":"PlayCard","cardId":"AirPower-1"} · add "targetSpaceId" = one of [e5, e6] · optional "airTargetSpaceIds" ∈ [e6, e7] (List of further enemy hexes)
3. Choose units to recover
   command: {"kind":"Recover"} · add "unitIds" = list of 1-2 of [p2u1, p2u3] (each one figure)
4. End your turn (discard the card and draw a new one)
   command: {"kind":"EndTurn"}
   Units that have not battled give up their battle`;

test('parses the numbered legal actions', () => {
  const a = parseLegalActions(STATE);
  assert.equal(a.length, 4);
  assert.deepEqual(a[0].command, { kind: 'MoveUnit', unitId: 'p2u2' });
  assert.deepEqual(a[0].choose, { toSpaceId: ['d4', 'c1'] });
  assert.deepEqual(a[1].optional, { airTargetSpaceIds: ['e6', 'e7'] });
  assert.deepEqual(a[2].chooseMany.unitIds, {
    min: 1,
    max: 2,
    from: ['p2u1', 'p2u3'],
  });
  assert.equal(a[3].info, 'Units that have not battled give up their battle');
  assert.deepEqual(parseLegalActions('GAME x\nno list here'), []);
});

test('builds commands from a choice and checks the values', () => {
  const a = parseLegalActions(STATE);
  assert.deepEqual(buildCommand(a, 1, { toSpaceId: 'c1' }), {
    ok: true,
    command: { kind: 'MoveUnit', unitId: 'p2u2', toSpaceId: 'c1' },
    action: a[0],
  });
  const wrong = buildCommand(a, 1, { toSpaceId: 'z9' });
  assert.equal(wrong.ok, false);
  assert.equal(buildCommand(a, 9).ok, false);
  const air = buildCommand(a, 2, {
    targetSpaceId: 'e5',
    airTargetSpaceIds: 'e6',
  });
  assert.ok(air.ok);
  assert.deepEqual(air.ok && air.command.airTargetSpaceIds, ['e6']);
  const many = buildCommand(a, 3, { unitIds: 'p2u1' });
  assert.ok(many.ok);
  assert.deepEqual(many.ok && many.command.unitIds, ['p2u1']);
  assert.equal(buildCommand(a, 3, { unitIds: [] }).ok, false);
});

test('the autopilot prefers closing the step', () => {
  const pick = autopilotChoice(parseLegalActions(STATE));
  assert.deepEqual(pick?.command, { kind: 'EndTurn' });
  assert.equal(autopilotChoice([]), null);
});

test('reads round, events and reasoning', () => {
  assert.equal(parseRound(STATE), 3);
  assert.deepEqual(
    parseEvents(
      'Accepted: Attack.\nEvents:\n  - Infantry hit\nDice:\n  - p1u1 → e5: dice [Grenade]\n\nIt is still your move.'
    ),
    ['Infantry hit', 'p1u1 → e5: dice [Grenade]']
  );
  assert.deepEqual(splitThink('<think>hmm</think>{"action":1}'), {
    content: '{"action":1}',
    think: 'hmm',
  });
  assert.equal(
    shrinkToolText(`Accepted: X.\n\nIt is still your move.\n\n${STATE}`),
    'Accepted: X.\n'
  );
});

test('resolveChoice forgives an out-of-date number', async () => {
  const { resolveChoice, exampleCall, describeActions } = await import('../src/legal.ts');
  const acts = parseLegalActions(`
LEGAL ACTIONS:
1. Order a unit
   command: {"kind":"OrderUnit"} · add "unitId" = one of [p1u1, p1u13]
2. Done ordering: continue to the Move step
   command: {"kind":"FinishOrders"}`);
  const byFields = resolveChoice(acts, 3, { unitId: 'p1u13' });
  assert.ok(byFields.ok && byFields.command.unitId === 'p1u13' && byFields.note);
  assert.equal(resolveChoice(acts, 1, { unitId: 'p1u2' }).ok, false);
  const r = parseLegalActions(`
LEGAL ACTIONS:
1. End your turn (discard the card and draw a new one)
   command: {"kind":"EndTurn"}`);
  const rr = resolveChoice(r, 4, {});
  assert.ok(rr.ok && rr.command.kind === 'EndTurn');
  // A valid action with a required field left out is taken, the blank filled
  // with the field's first value, rather than refused.
  const order = parseLegalActions(`
LEGAL ACTIONS:
1. Order a unit
   command: {"kind":"OrderUnit"} · add "unitId" = one of [p1u1, p1u3]
2. Done ordering
   command: {"kind":"FinishOrders"}`);
  const filled = resolveChoice(order, 1, {});
  assert.ok(filled.ok && filled.command.unitId === 'p1u1' && filled.note === 'filled in the missing field');
  // A wrong value or a short multi-unit list is still refused, not invented.
  assert.equal(resolveChoice(order, 1, { unitId: 'z9' }).ok, false);
  const rec = parseLegalActions(`
LEGAL ACTIONS:
1. Choose units to recover
   command: {"kind":"Recover"} · add "unitIds" = list of 2-3 of [p1u1, p1u3]
2. Done
   command: {"kind":"FinishOrders"}`);
  assert.equal(resolveChoice(rec, 1, { unitIds: 'p1u1' }).ok, false);
  assert.equal(exampleCall(acts[0]), '{"action":1,"fields":{"unitId":"p1u1"}}');
  assert.match(describeActions(acts), /1\. Order a unit\n   fields: unitId = one of \[p1u1, p1u13\]\n2\. Done ordering/);
});

test('a valid number with a wrong value is refused, not given to another unit (BFG-1)', async () => {
  const { resolveChoice } = await import('../src/legal.ts');
  const moves = parseLegalActions(`
LEGAL ACTIONS:
1. Move Infantry at f8
   command: {"kind":"MoveUnit","unitId":"p2u7"} · add "toSpaceId" = one of [f7, g8]
2. Move Infantry at j8
   command: {"kind":"MoveUnit","unitId":"p2u8"} · add "toSpaceId" = one of [j7, j9]`);
  const r = resolveChoice(moves, 1, { toSpaceId: 'j9' });
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.error : '', /must be one of \[f7, g8\]/);
  // A number that is not in the list still finds the action its fields fit
  const stale = resolveChoice(moves, 7, { toSpaceId: 'j9' });
  assert.ok(stale.ok && stale.command.unitId === 'p2u8');
});

test('no slip ever turns into cancelling an order (BFG-1)', async () => {
  const { resolveChoice } = await import('../src/legal.ts');
  const orders = parseLegalActions(`
LEGAL ACTIONS:
1. Order a unit
   command: {"kind":"OrderUnit"} · add "unitId" = one of [p1u1, p1u3]
2. Cancel the order given to a unit
   command: {"kind":"OrderUnit"} · add "unitId" = one of [p1u5]
3. Done ordering: continue to the Move step
   command: {"kind":"FinishOrders"}`);
  assert.equal(resolveChoice(orders, 1, { unitId: 'p1u5' }).ok, false);
  assert.equal(resolveChoice(orders, 9, { unitId: 'p1u5' }).ok, false);
  // Chosen on purpose it still works
  assert.ok(resolveChoice(orders, 2, { unitId: 'p1u5' }).ok);
});

test('an optional list is described as a list, with its note (BFG-10)', async () => {
  const { describeActions } = await import('../src/legal.ts');
  const { boardForModel } = await import('../src/board.ts');
  const line =
    'airTargetSpaceIds (optional) = list of [e6, e7] (List of further enemy hexes)';
  const shown = boardForModel(STATE);
  assert.ok(shown.includes(line), shown);
  // What the model reads parses back to the same action, note included
  const [, air] = parseLegalActions(shown);
  assert.deepEqual(air.optional, { airTargetSpaceIds: ['e6', 'e7'] });
  assert.ok(describeActions([air]).includes(line));
  assert.ok(describeActions(parseLegalActions(STATE)).includes(line));
});
