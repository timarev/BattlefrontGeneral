import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isContextOverflow,
  isCutByContext,
  replayableToolCall,
} from '../src/llm.ts';

test('a reply stopped by the end of the context is told from a max_tokens cap', () => {
  const res = (finishReason: string, completionTokens: number, calls = 0) => ({
    finishReason,
    toolCalls: Array.from({ length: calls }, (_, i) => ({
      id: `c${i}`,
      type: 'function' as const,
      function: { name: 'play_action', arguments: '{}' },
    })),
    usage: { promptTokens: 15972, completionTokens, reasoningTokens: null },
  });
  // Live case: 15972 + 412 = n_ctx 16384, no max_tokens set
  assert.ok(isCutByContext(res('length', 412), null));
  assert.ok(isCutByContext(res('length', 412), 2048));
  assert.ok(!isCutByContext(res('length', 2048), 2048));
  assert.ok(!isCutByContext(res('stop', 412), null));
  assert.ok(!isCutByContext(res('length', 412, 1), null));
});

test('a tool call with broken JSON arguments is replayed as {}', () => {
  const call = (args: string) => ({
    id: 'c1',
    type: 'function' as const,
    function: { name: 'play_action', arguments: args },
  });
  // Broken arguments would make llama.cpp answer every later request with HTTP 500
  const broken = replayableToolCall(call('{"action":1,"why":"go'));
  assert.equal(broken.function.arguments, '{}');
  assert.equal(broken.function.name, 'play_action');
  assert.equal(broken.id, 'c1');
  const ok = call('{"action":1}');
  assert.equal(replayableToolCall(ok), ok);
  assert.equal(replayableToolCall(call('')).function.arguments, '');
});

test('context overflow errors from llama.cpp are recognised', () => {
  assert.ok(
    isContextOverflow(
      'HTTP 500: {"error":{"code":500,"message":"Context size has been exceeded.","type":"server_error"}}'
    )
  );
  assert.ok(
    isContextOverflow(
      'HTTP 400: {"error":{"code":400,"message":"request (17787 tokens) exceeds the available context size (16384 tokens), try increasing it","type":"exceed_context_size_error"}}'
    )
  );
  assert.ok(!isContextOverflow('HTTP 500: Failed to parse tool call arguments as JSON'));
});
