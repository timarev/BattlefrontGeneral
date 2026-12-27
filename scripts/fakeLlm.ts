/**
 * A stand-in for a real model, for trying the harness without API keys: an
 * OpenAI-compatible endpoint that answers every turn with a random legal
 * action. With tools in the request it calls play_action; without, it answers
 * JSON. It also returns `reasoning_content`, like reasoning models do.
 *
 *   node scripts/fakeLlm.ts            # http://localhost:5399/v1
 *   PORT=5400 node scripts/fakeLlm.ts
 */
import { createServer } from 'node:http';
import { parseLegalActions } from '../src/legal.ts';

/** Share of answers with an out-of-date action number (FAKE_MISTAKES=0.3), to exercise the harness's forgiveness. */
const MISTAKES = Number(process.env.FAKE_MISTAKES ?? 0);

const port = Number(process.env.PORT ?? 5399);
const pick = <T>(xs: T[]): T => xs[Math.floor(Math.random() * xs.length)];
let calls = 0;

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.url?.endsWith('/models'))
    return send(200, { data: [{ id: 'random-general' }] });
  if (!req.url?.endsWith('/chat/completions')) return send(404, { error: { message: 'not found' } });
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  const messages = body.messages as { role: string; content: string | null }[];
  calls++;

  // The latest list of legal actions in the conversation
  let actions: ReturnType<typeof parseLegalActions> = [];
  for (let i = messages.length - 1; i >= 0 && !actions.length; i--)
    actions = parseLegalActions(messages[i].content ?? '');

  const usage = { prompt_tokens: JSON.stringify(messages).length >> 2, completion_tokens: 40 };
  if (!actions.length)
    return send(200, {
      choices: [{ message: { role: 'assistant', content: 'A hard-fought game. My artillery decided it.' }, finish_reason: 'stop' }],
      usage,
    });

  // Prefer doing something over finishing early, but not always
  const busy = actions.filter((a) => !/^(Done |End your turn|Finish)/.test(a.label));
  const a = busy.length && Math.random() < 0.8 ? pick(busy) : pick(actions);
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a.choose)) fields[k] = pick(v);
  for (const [k, v] of Object.entries(a.chooseMany)) fields[k] = v.from.slice(0, Math.max(1, v.min));
  const why = `I chose "${a.label}" because it keeps the pressure on.`;
  const firstOfTurn = messages[messages.length - 1].role === 'user' && /YOUR TURN \d+/.test(messages[messages.length - 1].content ?? '');
  const reasoning_content = `Looking at ${actions.length} legal actions; ${a.label} looks best.`;

  if (body.tools?.length)
    return send(200, {
      choices: [
        {
          message: {
            role: 'assistant',
            content: firstOfTurn ? 'Plan: probe the enemy flank and keep my units together.' : null,
            reasoning_content,
            tool_calls: [
              {
                id: `call_${calls}`,
                type: 'function',
                function: { name: 'play_action', arguments: JSON.stringify({ action: a.index + (Math.random() < MISTAKES ? 7 : 0), fields, why }) },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage,
    });
  return send(200, {
    choices: [
      {
        message: {
          role: 'assistant',
          content: JSON.stringify({
            ...(firstOfTurn ? { plan: 'Hold the line and wait for a good card.' } : {}),
            action: a.index,
            fields,
            why,
          }),
          reasoning_content,
        },
        finish_reason: 'stop',
      },
    ],
    usage,
  });
}).listen(port, () => console.log(`fake LLM on http://localhost:${port}/v1`));
