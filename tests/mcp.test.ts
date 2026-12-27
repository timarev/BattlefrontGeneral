import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { GameClient, isBadKey } from '../src/mcp.ts';

/** A stateless MCP endpoint; `refuse` answers a tool call with a status instead. */
async function server(refuse: (toolCall: number) => [number, string] | null) {
  let calls = 0;
  const http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (msg.method === 'initialize')
      return reply(200, {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'test', version: '1' },
        },
      });
    if (msg.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const refused = refuse(++calls);
    if (refused)
      return reply(refused[0], {
        jsonrpc: '2.0',
        error: { code: -32000, message: refused[1] },
        id: null,
      });
    reply(200, {
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: 'done' }] },
    });
  });
  await new Promise<void>((r) => http.listen(0, r));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => http.close(),
    calls: () => calls,
  };
}

test('a rate-limited command is waited out and sent again', async () => {
  const s = await server((n) =>
    n === 1 ? [429, 'Too many requests; try again in 1 s'] : null
  );
  const client = new GameClient(s.url, 'key');
  // One attempt only, as for submit_command: a 429 does not use it up
  const r = await client.call('submit_command', {}, 1);
  assert.equal(r.text, 'done');
  assert.equal(s.calls(), 2);
  await client.close();
  s.close();
});

test('a refused key is told apart from other failures', async () => {
  const s = await server(() => [401, 'Missing or invalid API key']);
  const client = new GameClient(s.url, 'stale');
  await assert.rejects(client.call('list_open_games', {}, 1), isBadKey);
  await client.close();
  s.close();
});
