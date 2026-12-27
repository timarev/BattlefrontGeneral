import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boardForModel, stepForModel } from '../src/board.ts';
import { parseLegalActions } from '../src/legal.ts';

const GAME = `GAME g1 — Test · PLAYING
You are the Axis (Player2) · Round 1 · Axis' turn · step: Order
Medals: you 0 — enemy 0 (first to 6 wins; held objectives count)
>>> IT IS YOUR MOVE. 2 legal action(s) are listed at the end. Pick one and send it with submit_command.
Card in play: Attack · Center — Order 3 units
Briefing: A long story.

MAP
  0  a1 ..

YOUR UNITS (1):
  p2u1: Infantry 4/4 at a1 (Countryside) · touches a2
ENEMY UNITS (1):
  p1u1: Infantry 4/4 at c3 (Countryside)

TERRAIN (hex ids by type; every hex not listed is Countryside):
  Forest: b2

LEGAL ACTIONS:
1. Move Infantry at a1
   command: {"kind":"MoveUnit","unitId":"p2u1"} · add "toSpaceId" = one of [a2, b1] · optional "via" ∈ [x, y]
2. Done ordering: continue to the Move step
   command: {"kind":"FinishOrders"}
   0 of 3 units ordered`;

test('the full board loses the command JSON and tool names', () => {
  const b = boardForModel(GAME);
  assert.doesNotMatch(b, /submit_command|"kind"/);
  assert.match(b, /Choose one of the 2 LEGAL ACTIONS/);
  assert.match(b, /fields: toSpaceId = one of \[a2, b1\]; via \(optional\) = one of \[x, y\]/);
  assert.match(b, /MAP/);
});

test('a step answer keeps only what changes in a turn', () => {
  const s = stepForModel(`Accepted: OrderUnit.\n\nIt is still your move.\n\n${GAME}`);
  assert.match(s, /^Accepted: OrderUnit\./);
  assert.match(s, /Card in play/);
  assert.match(s, /YOUR UNITS[\s\S]*ENEMY UNITS/);
  assert.doesNotMatch(s, /MAP|Briefing|TERRAIN|"kind"/);
  assert.match(s, /2\. Done ordering/);
});

test('the turn clock stays in view during a timed turn', () => {
  const timed = `Time left this turn: 240 s; the side to move loses when it runs out.\n\n${GAME}`;
  assert.match(boardForModel(timed), /^Time left this turn: 240 s/);
  const s = stepForModel(`Accepted: OrderUnit.\n\nIt is still your move.\n\n${timed}`);
  assert.match(s, /Time left this turn: 240 s/);
});

test('refusals and the end of the turn', () => {
  const r = stepForModel(`REFUSED (400): Not your unit. Nothing changed.\n\n${GAME}`);
  assert.match(r, /^REFUSED \(400\): Not your unit\. Nothing changed\.\n\nYou are/);
  assert.doesNotMatch(r, /MAP/);
  assert.equal(
    stepForModel("Accepted: EndTurn.\n\nIt is now the Allies's move. Call wait_for_turn."),
    "Accepted: EndTurn.\n\nIt is now the Allies's move."
  );
});

test('the plain list still parses', () => {
  const [a] = parseLegalActions(boardForModel(GAME));
  assert.deepEqual(a.choose, { toSpaceId: ['a2', 'b1'] });
  assert.deepEqual(a.optional, { via: ['x', 'y'] });
});
