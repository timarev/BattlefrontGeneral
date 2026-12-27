import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export interface ToolResult {
  ok: boolean;
  text: string;
  structured: Record<string, unknown>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Rate-limit waits one call sits out before it gives up. */
const MAX_RATE_WAITS = 20;

const httpStatus = (err: unknown) => (err as { code?: unknown }).code;

/** Whether the game server turned the player's key down. */
export const isBadKey = (err: unknown) => httpStatus(err) === 401;

/** Seconds the server asks us to wait (MP_LIMIT_MCP); 0 when `err` is anything else. */
function rateLimitWait(err: unknown): number {
  if (httpStatus(err) !== 429) return 0;
  const m = (err as Error).message.match(/try again in (\d+) s/);
  return m ? Number(m[1]) : 5;
}

/**
 * One player's connection to the game's MCP server (authenticated by the
 * player's API key). The server is stateless, so a dropped connection is
 * simply opened again.
 */
export class GameClient {
  readonly url: string;
  private readonly key: string;
  private client: Client | null = null;

  constructor(url: string, key: string) {
    this.url = url;
    this.key = key;
  }

  private async connected(): Promise<Client> {
    if (this.client) return this.client;
    const client = new Client({ name: 'battlefront-general', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(this.url), {
      requestInit: { headers: { Authorization: `Bearer ${this.key}` } },
    });
    await client.connect(transport);
    this.client = client;
    return client;
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = null;
    await c?.close().catch(() => {});
  }

  /** The server's own instructions for LLM players (from initialize). */
  async instructions(): Promise<string> {
    return (await this.connected()).getInstructions() ?? '';
  }

  async listTools() {
    return (await (await this.connected()).listTools()).tools;
  }

  /**
   * Calls a game tool. A refusal (isError) comes back as `ok: false`; a broken
   * connection is retried a few times before it throws. A 429 is always
   * waited out, for a command too: the server refused it before reading it.
   */
  async call(
    name: string,
    args: Record<string, unknown> = {},
    attempts = 4
  ): Promise<ToolResult> {
    let rateWaits = 0;
    for (let attempt = 1; ; ) {
      try {
        const client = await this.connected();
        const r = await client.callTool({ name, arguments: args }, undefined, {
          timeout: 90_000,
        });
        const content = (r.content ?? []) as { type: string; text?: string }[];
        return {
          ok: !r.isError,
          text: content
            .filter((c) => c.type === 'text')
            .map((c) => c.text ?? '')
            .join('\n'),
          structured: (r.structuredContent ?? {}) as Record<string, unknown>,
        };
      } catch (err) {
        const wait = rateLimitWait(err);
        if (wait && rateWaits++ < MAX_RATE_WAITS) {
          await sleep(wait * 1000);
          continue;
        }
        await this.close();
        if (attempt >= attempts) throw err;
        await sleep(1000 * 2 ** attempt);
        attempt++;
      }
    }
  }
}
