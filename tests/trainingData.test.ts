import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reasonFor } from '../scripts/reasons.ts';
import { parseLegalActions } from '../src/legal.ts';
import type { ChatMessage } from '../src/llm.ts';
import { SHRINK_AT, shrinkBoards } from '../src/prompts.ts';

// As the game server prints a retreat (mp-server/src/mcp/legal.ts)
const [retreat] = parseLegalActions(`
LEGAL ACTIONS:
1. Retreat Infantry at c4
   command: {"kind":"Retreat"} · add "spaceId" = one of [b4, c5]
   b4; c5`);

test('the reason of a retreat names the hex (BFG-7)', () => {
  assert.equal(
    reasonFor(retreat, { spaceId: 'b4' }),
    'Retreats the Infantry at c4 to b4.'
  );
});

test('a reason with a missing value stops the build (BFG-7)', () => {
  assert.throws(() => reasonFor(retreat, { toSpaceId: 'b4' }), /spaceId/);
});

/** A turn's conversation: the first board, then `steps` answers of `size` characters. */
function conversation(steps: number, size: number) {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'rules' },
    { role: 'user', content: `YOUR TURN 1.\n\nGAME g1 ${'x'.repeat(size)}` },
  ];
  const boards = [1];
  for (let i = 0; i < steps; i++) {
    messages.push({
      role: 'tool',
      tool_call_id: `c${i}`,
      content: `Accepted: ${i}.\n\nIt is still your move.\n\n${'x'.repeat(size)}`,
    });
    boards.push(messages.length - 1);
  }
  return { messages, boards };
}

test('older boards are shortened past SHRINK_AT, all but the latest (BFG-9)', () => {
  const small = conversation(2, 1000);
  assert.equal(shrinkBoards(small.messages, small.boards), false);
  assert.deepEqual(small.boards, [1, 2, 3]);

  const big = conversation(2, SHRINK_AT / 2);
  assert.equal(shrinkBoards(big.messages, big.boards), true);
  assert.deepEqual(big.boards, [3]);
  assert.match(String(big.messages[1].content), /^YOUR TURN 1\.\n\n\(The board/);
  assert.equal(big.messages[2].content, 'Accepted: 0.\n');
  assert.ok(String(big.messages[3].content).length > SHRINK_AT / 2);
});

test('a full context shortens whatever the size, while an older board is left (BFG-9)', () => {
  const c = conversation(1, 100);
  assert.equal(shrinkBoards(c.messages, c.boards, true), true);
  assert.equal(shrinkBoards(c.messages, c.boards, true), false);
});
