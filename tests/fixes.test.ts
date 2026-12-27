import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { chat, listModels, safeExtraParams, withCallIds } from '../src/llm.ts';
import { envInt } from '../src/settings.ts';
import { autopilotChoice, parseLegalActions } from '../src/legal.ts';
import { makeAgent, makeProvider, playReply, stubFetch } from './fakes.ts';

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

test('tool calls without an id get one, so each can be answered', async () => {
  const calls = withCallIds([
    { id: '', type: 'function', function: { name: 'play_action', arguments: '{}' } },
    { id: 'keep', type: 'function', function: { name: 'play_action', arguments: '{}' } },
  ]);
  assert.ok(calls[0].id);
  assert.equal(calls[1].id, 'keep');

  restore = stubFetch(() => playReply({ action: 1, why: 'go' }, null));
  const res = await chat(makeProvider(), makeAgent(1), [{ role: 'user', content: 'hi' }], {
    timeoutSec: 10,
  });
  assert.equal(res.toolCalls.length, 1);
  assert.ok(res.toolCalls[0].id);
});

test('extra request parameters cannot replace the fields the harness owns', async () => {
  assert.deepEqual(
    safeExtraParams({ model: 'x', messages: [], tools: [], stream: true, top_p: 0.9 }),
    { top_p: 0.9 }
  );
  let sent: Record<string, unknown> = {};
  restore = stubFetch((_url, body) => {
    sent = body as Record<string, unknown>;
    return playReply({ action: 1, why: 'go' });
  });
  await chat(
    makeProvider(),
    makeAgent(1, { extraParams: { model: 'other', stream: true, reasoning_effort: 'high' } }),
    [{ role: 'user', content: 'hi' }],
    { timeoutSec: 10 }
  );
  assert.equal(sent.model, 'test-model');
  assert.equal(sent.stream, undefined);
  assert.equal(sent.reasoning_effort, 'high');
});

test('a model list that is not JSON gives a clear error', async () => {
  restore = stubFetch(() => new Response('<html>proxy error</html>', { status: 200 }));
  await assert.rejects(listModels(makeProvider()), /not JSON/);
  restore();
  restore = stubFetch(() => ({ data: [{ id: 'b' }, { id: 'a' }, {}] }));
  assert.deepEqual(await listModels(makeProvider()), ['a', 'b']);
});

test('a bad number in the environment falls back to the default', () => {
  assert.equal(envInt(undefined, 600, 10, 3600), 600);
  assert.equal(envInt('', 600, 10, 3600), 600);
  assert.equal(envInt('abc', 600, 10, 3600), 600);
  assert.equal(envInt('5', 600, 10, 3600), 600);
  assert.equal(envInt('120', 600, 10, 3600), 120);
});

test('the autopilot skips commands already refused', () => {
  const acts = parseLegalActions(`
LEGAL ACTIONS:
1. Order a unit
   command: {"kind":"OrderUnit"} · add "unitId" = one of [p1u1, p1u3]
2. Done ordering
   command: {"kind":"FinishOrders"}`);
  const first = autopilotChoice(acts)!;
  assert.equal(first.command.kind, 'FinishOrders');
  const second = autopilotChoice(acts, new Set([JSON.stringify(first.command)]))!;
  assert.deepEqual(second.command, { kind: 'OrderUnit', unitId: 'p1u1' });
  const none = autopilotChoice(
    acts,
    new Set([JSON.stringify(first.command), JSON.stringify(second.command)])
  );
  assert.equal(none, null);
});
