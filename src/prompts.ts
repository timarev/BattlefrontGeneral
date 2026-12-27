import type { ChatMessage, ToolSpec } from './llm.ts';
import type { Agent, Side } from './repo.ts';
import { boardForModel } from './board.ts';

export const PLAY_TOOL: ToolSpec = {
  type: 'function',
  function: {
    name: 'play_action',
    description:
      'Plays ONE action from the latest LEGAL ACTIONS list. Example: {"action": 3, "fields": {"toSpaceId": "c4"}, "why": "The forest gives cover."}',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'integer',
          description: 'The number of the action in the latest list',
        },
        fields: {
          type: 'object',
          description:
            'The values the action\'s "fields:" line asks for, e.g. {"unitId": "p2u5"}. A "list of" field takes an array. Leave out when the action has no fields.',
          additionalProperties: true,
        },
        why: {
          type: 'string',
          description: 'One short sentence: why this action.',
        },
      },
      required: ['action', 'why'],
    },
  },
};

export const HISTORY_TOOL: ToolSpec = {
  type: 'function',
  function: {
    name: 'read_history',
    description:
      'Reads older moves of this game (events and dice). Rarely needed: recent events are already on the board.',
    parameters: {
      type: 'object',
      properties: {
        since: {
          type: 'integer',
          description: 'Only moves after this move number',
        },
      },
    },
  },
};

const FIELDS = `Reading an action:
  3. Move Special Forces at d4
     fields: toSpaceId = one of [d5, c3, e5]
means: action 3, and "fields" must hold {"toSpaceId": <one of d5, c3, e5>}.
- "x = list of 1-3 of [...]" takes an array, e.g. {"x": ["p2u5", "p2u7"]}.
- "x (optional) = ..." may be left out; "x (optional) = list of [...]" takes an array.
- No "fields:" line: send no fields.
Use only numbers and values from the LATEST list; it changes after every action.`;

const TOOL_FORMAT = `## How to play
The harness plays the game server for you. You see the board and a numbered list of LEGAL ACTIONS, and you answer by calling the play_action tool with:
- "action": the number of one action,
- "fields": the values that action asks for,
- "why": one short sentence.
You get the result (dice, hits, events) and the next list, until your turn ends.

${FIELDS}

Example arguments for play_action: {"action": 3, "fields": {"toSpaceId": "c3"}, "why": "Closes in on the artillery at g3."}
Make play_action a real tool call, one per reply. Do not type the call into your answer as text, and do not use any other tool names.`;

const JSON_FORMAT = `## How to play
The harness plays the game server for you. You see the board and a numbered list of LEGAL ACTIONS, and you answer with ONE JSON object and nothing else:
{"action": <number>, "fields": {<values the action asks for>}, "why": "<one short sentence>"}
On the first action of a turn add "plan": "<2-3 sentences>".
You get the result (dice, hits, events) and the next list, until your turn ends.

${FIELDS}

Example: {"action": 3, "fields": {"toSpaceId": "c3"}, "why": "Closes in on the artillery at g3."}`;

const THINK_ONCE = `## Think once, then act
- At the first step of a turn, study the board and decide the whole turn: which card, which units it orders, where each moves and what each attacks.
- Later steps follow that plan: find the matching action in the new list and play it at once. Think again only when something unexpected happens (a refused action, dice that change the picture, a retreat).
- Do not work out distances or neighbours from the map: each of your units lists the hexes it touches and its nearest enemy, and the actions list every allowed destination and target.
- After the first step you get a short board: the result, step, card, medals, units and the next actions. The map, terrain and your hand do not change during your turn.`;

const DIARY_TOOL = `## Your war diary
- At the first step of a turn, write your plan in 2-3 sentences (what you see, what you intend) AND call play_action in the same reply. A reply with only a plan plays nothing.
- At later steps, reply with the call only. Do not restate the board or the list.`;

const DIARY_JSON = `## Your war diary
- Put your plan for the turn (2-3 sentences) in "plan" on the first action of a turn only.
- Do not restate the board or the list.`;

/**
 * The game server's primer without its part on calling the MCP tools, which
 * the harness does for the model (it would only tempt it to call them).
 */
export function rulesForModel(primer: string): string {
  return primer
    .split(/\n(?=## )/)
    .filter((sec) => !/^## How to play through the tools/.test(sec))
    .join('\n')
    .split('\n')
    .filter((l) => !/wait_for_turn|submit_command|get_game_state|one command per call/.test(l))
    .join('\n')
    .trim();
}

export function systemPrompt(opts: {
  agent: Agent;
  side: Side;
  rules: string;
}): string {
  const { agent, side } = opts;
  const json = agent.toolMode === 'json';
  return [
    `You are ${agent.name}, an AI general commanding the ${side} in Battlefront, a digital Memoir '44. You play to win.`,
    `## The rules\n${rulesForModel(opts.rules)}`,
    agent.instructions.trim()
      ? `## Your orders from the staff\n${agent.instructions.trim()}`
      : '',
    json ? JSON_FORMAT : TOOL_FORMAT,
    THINK_ONCE,
    json ? DIARY_JSON : DIARY_TOOL,
  ]
    .filter(Boolean)
    .join('\n\n');
}

const DIARY_LABEL: Record<string, string> = {
  plan: 'your plan',
  thought: 'a thought',
  rationale: 'why you acted',
  autopilot: 'note',
  reflection: 'reflection',
};

export function turnPrompt(opts: {
  turnNo: number;
  stateText: string;
  diary: { kind: string; content: string; turnNo: number | null }[];
}): string {
  const memory = opts.diary.length
    ? `WHAT YOU WROTE IN EARLIER TURNS (latest last):\n${opts.diary
        .map(
          (d) =>
            `Turn ${d.turnNo ?? '?'}, ${DIARY_LABEL[d.kind] ?? d.kind}: ${d.content.replace(/\s+/g, ' ').slice(0, 400)}`
        )
        .join('\n')}\n\n`
    : '';
  return `${memory}YOUR TURN ${opts.turnNo}. Decide the whole turn: write your plan in 2-3 sentences and play your first action in the same reply.\n\n${boardForModel(opts.stateText)}`;
}

export function reflectionPrompt(result: string): string {
  return `${result}\n\nWrite the last entry of your war diary: in a short paragraph, what decided the game, what worked, and what you would do differently. Answer with plain text only, no JSON and no tool calls.`;
}

/** Shortens an earlier game answer so the conversation of one turn stays small. */
export function shrinkToolText(text: string): string {
  const cut = text.indexOf('\nIt is still your move.');
  const head = cut >= 0 ? text.slice(0, cut) : text;
  const refused = head.indexOf('Nothing changed.');
  const short = refused >= 0 ? head.slice(0, refused + 16) : head;
  return short.length > 1500 ? `${short.slice(0, 1500)}…` : short;
}

/** Conversation size (characters, about 4 per token) before older boards are shortened. */
export const SHRINK_AT = 50_000;

/**
 * Shortens every board but the latest once the conversation passes SHRINK_AT.
 * `boards` holds the indexes of the messages that carry a full board and is
 * cut down to the latest. `force`: shorten whatever the size (the model server
 * said the context is full). Returns false when nothing was shortened.
 */
export function shrinkBoards(
  messages: ChatMessage[],
  boards: number[],
  force = false
): boolean {
  const size = messages.reduce(
    (n, m) => n + (typeof m.content === 'string' ? m.content.length : 0),
    0
  );
  if (boards.length < 2 || (!force && size < SHRINK_AT)) return false;
  for (const i of boards.slice(0, -1)) {
    const m = messages[i];
    if (i === 1 && m.role === 'user')
      m.content = `${m.content.split('\n\nGAME ')[0]}\n\n(The board at the start of your turn was here; the latest board is further down.)`;
    else if (m.role === 'tool' || m.role === 'user')
      m.content = shrinkToolText(m.content);
  }
  boards.splice(0, boards.length - 1);
  return true;
}
