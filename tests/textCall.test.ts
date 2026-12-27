import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTextCall } from '../src/textCall.ts';

const NAMES = ['play_action', 'read_history'];

test('reads Gemma text calls', () => {
  const c = parseTextCall(
    'play_action{action:5,fields:{},why:<|"|>I want to use Counter-Attack, now: {go}<|"|>}',
    NAMES
  );
  assert.deepEqual(c, {
    name: 'play_action',
    args: { action: 5, fields: {}, why: 'I want to use Counter-Attack, now: {go}' },
    rest: '',
  });
});

test('reads wrapped calls with fields and keeps the words', () => {
  const c = parseTextCall(
    'Flank left.\n<|tool_call>call:play_action{action:2,fields:{unit:<|"|>U3<|"|>,hex:B4,ids:[1,2]},why:<|"|>x<|"|>}<tool_call|>',
    NAMES
  );
  assert.equal(c?.rest, 'Flank left.');
  assert.deepEqual(c?.args, { action: 2, fields: { unit: 'U3', hex: 'B4', ids: [1, 2] }, why: 'x' });
});

test('reads JSON and parenthesised calls', () => {
  assert.deepEqual(
    parseTextCall('play_action({"action": 3, "why": "it\'s fine",})', NAMES)?.args,
    { action: 3, why: "it's fine" }
  );
  assert.equal(parseTextCall('read_history{since:4}', NAMES)?.name, 'read_history');
});

test('ignores plain text', () => {
  assert.equal(parseTextCall('I will call play_action next.', NAMES), null);
  assert.equal(parseTextCall('play_action{action:', NAMES), null);
});
