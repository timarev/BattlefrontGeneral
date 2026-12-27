import type { Agent, Provider } from './repo.ts';

/** OpenAI chat messages, as far as the harness uses them. */
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: ToolCall[];
    }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/**
 * A tool call fit to send back in the history. Model servers (llama.cpp)
 * parse the arguments of every past call; one the model wrote as broken JSON
 * makes each later request of the turn fail with the same HTTP 500, so its
 * arguments are replaced with "{}".
 */
export function replayableToolCall(call: ToolCall): ToolCall {
  try {
    JSON.parse(call.function.arguments || '{}');
    return call;
  } catch {
    return { ...call, function: { ...call.function, arguments: '{}' } };
  }
}

/** The server refused the request because it does not fit its context window. */
export function isContextOverflow(message: string): boolean {
  return /context size|exceed_context_size/i.test(message);
}

/**
 * The reply stopped because the context ran out, before any tool call: a
 * "length" stop that is not the agent's own max_tokens cap.
 */
export function isCutByContext(
  res: Pick<ChatResult, 'finishReason' | 'toolCalls' | 'usage'>,
  maxTokens: number | null
): boolean {
  if (res.finishReason !== 'length' || res.toolCalls.length) return false;
  return !maxTokens || (res.usage.completionTokens ?? 0) < maxTokens;
}

export interface ToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatResult {
  content: string;
  /** Native reasoning when the provider returns it (reasoning_content, reasoning, <think>). */
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage: {
    promptTokens: number | null;
    completionTokens: number | null;
    reasoningTokens: number | null;
  };
  latencyMs: number;
}

export class LlmError extends Error {
  readonly status: number | null;
  readonly latencyMs: number;
  constructor(message: string, status: number | null, latencyMs: number) {
    super(message);
    this.status = status;
    this.latencyMs = latencyMs;
  }
}

const endpoint = (base: string, path: string) =>
  `${base.replace(/\/+$/, '')}/${path}`;

function headers(p: Provider): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(p.apiKey ? { Authorization: `Bearer ${p.apiKey}` } : {}),
    ...p.headers,
  };
}

/** Pulls `<think>…</think>` out of the content (models served without a reasoning parser). */
export function splitThink(content: string): {
  content: string;
  think: string;
} {
  const think: string[] = [];
  let rest = content.replace(/<think>([\s\S]*?)<\/think>/g, (_, t: string) => {
    think.push(t.trim());
    return '';
  });
  // An unclosed block at the start: everything up to </think>
  const open = rest.indexOf('</think>');
  if (open >= 0) {
    think.push(rest.slice(0, open).replace('<think>', '').trim());
    rest = rest.slice(open + '</think>'.length);
  }
  return { content: rest.trim(), think: think.filter(Boolean).join('\n\n') };
}

/**
 * Request fields the harness owns: extra parameters cannot replace them (a
 * stray "messages" or "stream": true would break every request of the agent).
 */
const RESERVED_PARAMS = ['model', 'messages', 'tools', 'stream'];

/** The agent's extra request parameters without the reserved fields. */
export function safeExtraParams(
  params: Record<string, unknown>
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(params ?? {}).filter(([k]) => !RESERVED_PARAMS.includes(k))
  );
}

/**
 * Tool calls with an id each. Every call in the history needs a tool reply
 * with its id; a server that leaves ids out would otherwise get the next
 * request of the turn refused.
 */
export function withCallIds(calls: ToolCall[]): ToolCall[] {
  return calls.map((c, i) =>
    c.id ? c : { ...c, id: `call_${i}_${Date.now().toString(36)}`, type: 'function' }
  );
}

/** One chat completion against an OpenAI-compatible endpoint. */
export async function chat(
  provider: Provider,
  agent: Agent,
  messages: ChatMessage[],
  opts: { tools?: ToolSpec[]; timeoutSec: number; signal?: AbortSignal }
): Promise<ChatResult> {
  const body: Record<string, unknown> = {
    model: agent.model,
    messages,
    ...(agent.temperature !== null ? { temperature: agent.temperature } : {}),
    ...(agent.maxTokens ? { max_tokens: agent.maxTokens } : {}),
    ...(opts.tools?.length ? { tools: opts.tools, tool_choice: 'auto' } : {}),
    ...safeExtraParams(agent.extraParams),
  };
  const started = Date.now();
  const timeout = AbortSignal.timeout(opts.timeoutSec * 1000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(endpoint(provider.baseUrl, 'chat/completions'), {
      method: 'POST',
      headers: headers(provider),
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    const e = err as Error;
    throw new LlmError(
      e.name === 'TimeoutError'
        ? `No answer within ${opts.timeoutSec} s`
        : `Request failed: ${e.message}`,
      null,
      Date.now() - started
    );
  }
  const raw = await res.text();
  const latencyMs = Date.now() - started;
  if (!res.ok)
    throw new LlmError(
      `HTTP ${res.status}: ${raw.slice(0, 500)}`,
      res.status,
      latencyMs
    );
  let data: {
    choices?: {
      message?: {
        content?: string | null;
        reasoning_content?: string | null;
        reasoning?: string | null;
        tool_calls?: ToolCall[];
      };
      finish_reason?: string | null;
    }[];
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      completion_tokens_details?: { reasoning_tokens?: number };
    };
    error?: { message?: string };
  };
  try {
    data = JSON.parse(raw);
  } catch {
    throw new LlmError(`Not JSON: ${raw.slice(0, 300)}`, res.status, latencyMs);
  }
  if (data.error)
    throw new LlmError(
      data.error.message ?? 'Provider error',
      res.status,
      latencyMs
    );
  const choice = data.choices?.[0];
  if (!choice?.message)
    throw new LlmError('The answer has no message', res.status, latencyMs);
  const m = choice.message;
  const split = splitThink(m.content ?? '');
  const reasoning = [m.reasoning_content, m.reasoning, split.think]
    .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    .join('\n\n');
  return {
    content: split.content,
    reasoning,
    toolCalls: withCallIds((m.tool_calls ?? []).filter((t) => t?.function?.name)),
    finishReason: choice.finish_reason ?? null,
    usage: {
      promptTokens: data.usage?.prompt_tokens ?? null,
      completionTokens: data.usage?.completion_tokens ?? null,
      reasoningTokens:
        data.usage?.completion_tokens_details?.reasoning_tokens ?? null,
    },
    latencyMs,
  };
}

/** The models a provider offers (GET /models), for the admin panel. */
export async function listModels(provider: Provider): Promise<string[]> {
  const res = await fetch(endpoint(provider.baseUrl, 'models'), {
    headers: headers(provider),
    signal: AbortSignal.timeout(15_000),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 300)}`);
  let data: { data?: { id: string }[] };
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`The model list is not JSON: ${raw.slice(0, 300)}`);
  }
  if (!Array.isArray(data?.data))
    throw new Error('The model list has no "data" array');
  return data.data
    .map((m) => m?.id)
    .filter((id): id is string => typeof id === 'string')
    .sort();
}
