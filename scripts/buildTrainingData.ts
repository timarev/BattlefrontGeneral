/**
 * Generates the tool-calling fine-tuning set in `training data/`.
 *
 *   npm run training-data -- [--games 12] [--keep 0.3] [--recovery 0.15]
 *
 * Needs the game's multiplayer server with its admin token (the Battlefront
 * repo: `MP_ADMIN_TOKEN=change-me docker compose up -d`). The script creates
 * two throwaway players and plays fresh games against itself through the
 * game's MCP, with a scripted player that picks legal actions at random. It
 * teaches how to USE the harness, not how to win: every example is a correct
 * play_action call built exactly as the harness would see it:
 * - the number taken from the LATEST list, never an earlier one;
 * - every field the action asks for, with a value from its list (including
 *   the Red Army's commitCardId), and no fields when it asks for none;
 * - the plan and the first call in the same reply at the start of a turn,
 *   only the call afterwards;
 * - recovery: after the harness's "Not sent: ..." answer to a stale number, a
 *   missing field or a wrong value, or after a reply with no call, the right
 *   call from the list it sends back.
 * No match from the database is used.
 *
 * One line per decision, in TRL's conversational prompt/completion format,
 * so the loss falls on the answer only:
 *   {"prompt": [messages], "completion": [assistant message], "tools": [...], "meta": {...}}
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { boardForModel, stepForModel } from '../src/board.ts';
import {
  adminCreateGame,
  adminCreatePlayer,
  adminScenarios,
} from '../src/gameApi.ts';
import {
  buildCommand,
  describeActions,
  exampleCall,
  parseLegalActions,
  resolveChoice,
  type ParsedAction,
} from '../src/legal.ts';
import type { ChatMessage, ToolCall } from '../src/llm.ts';
import { GameClient } from '../src/mcp.ts';
import {
  HISTORY_TOOL,
  PLAY_TOOL,
  shrinkBoards,
  systemPrompt,
  turnPrompt,
} from '../src/prompts.ts';
import type { Agent, Side } from '../src/repo.ts';
import { DEFAULT_SETTINGS } from '../src/settings.ts';
import { reasonFor } from './reasons.ts';

const NAMES = ['Hans', 'John', 'Renee', 'Vlad', 'Kammler', 'Patton', 'Yamamoto', 'Hermes', 'Ivan', 'Monty'];

interface Options {
  game: string;
  adminToken: string;
  out: string;
  games: number;
  maxTurns: number;
  scenarios: RegExp | null;
  keep: number;
  recovery: number;
  valid: number;
  maxPromptChars: number;
  seed: number;
}

function options(argv: string[]): Options {
  const o: Options = {
    game: (process.env.GAME_MCP_URL ?? 'http://localhost:5200/mcp').replace(/\/mcp\/?$/, ''),
    adminToken: process.env.GAME_ADMIN_TOKEN ?? 'change-me',
    out: 'training data',
    games: 12,
    maxTurns: 20,
    scenarios: null,
    keep: 0.3,
    recovery: 0.15,
    valid: 0.1,
    // About 16k tokens
    maxPromptChars: 56_000,
    seed: 1,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--game') o.game = next().replace(/\/mcp\/?$/, '');
    else if (a === '--admin-token') o.adminToken = next();
    else if (a === '--out') o.out = next();
    else if (a === '--games') o.games = Number(next());
    else if (a === '--max-turns') o.maxTurns = Number(next());
    else if (a === '--scenarios') o.scenarios = new RegExp(next(), 'i');
    else if (a === '--keep') o.keep = Number(next());
    else if (a === '--recovery') o.recovery = Number(next());
    else if (a === '--valid') o.valid = Number(next());
    else if (a === '--max-prompt-chars') o.maxPromptChars = Number(next());
    else if (a === '--seed') o.seed = Number(next());
    else throw new Error(`Unknown option ${a}`);
  }
  return o;
}

// A small seeded random generator, so the choices of a build can be repeated
let state = 1;
const rand = () => {
  state = (state * 1664525 + 1013904223) >>> 0;
  return state / 0x100000000;
};
const pickOne = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
function pickWeighted<T>(xs: { item: T; w: number }[]): T | null {
  const total = xs.reduce((n, x) => n + x.w, 0);
  if (total <= 0) return null;
  let r = rand() * total;
  for (const x of xs) if ((r -= x.w) <= 0) return x.item;
  return xs.at(-1)!.item;
}

/** How willing the scripted player is to take an action: it plays, but not well. */
function weight(a: ParsedAction, list: ParsedAction[]): number {
  const kind = String(a.command.kind ?? '');
  const has = (k: string) => list.some((x) => x.command.kind === k);
  if (/^Cancel/i.test(a.label)) return 0;
  switch (kind) {
    case 'PlayCard':
      return /air attack|pontoon|reinforcement/i.test(a.label) ? 0.3 : 1;
    case 'OrderUnit':
      return 6;
    case 'FinishOrders':
      return has('OrderUnit') ? 0.3 : 1;
    case 'MoveUnit':
      return 3;
    case 'FinishMoves':
      return has('MoveUnit') ? 0.6 : 1;
    case 'Attack':
      return 6;
    case 'EndTurn':
    case 'FinishCommands':
      return list.length > 1 ? 0.3 : 1;
    default:
      return 1;
  }
}

/** Values for the action's fields, from its own lists. */
function fieldsFor(a: ParsedAction): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [k, values] of Object.entries(a.choose)) fields[k] = pickOne(values);
  for (const [k, spec] of Object.entries(a.chooseMany)) {
    const n = rand() < 0.7 ? spec.max : spec.min + Math.floor(rand() * (spec.max - spec.min + 1));
    fields[k] = [...spec.from].sort(() => rand() - 0.5).slice(0, Math.max(Math.min(n, spec.from.length), spec.min));
  }
  for (const [k, values] of Object.entries(a.optional))
    if (rand() < 0.15 && values.length) fields[k] = k.endsWith('Ids') ? [pickOne(values)] : pickOne(values);
  return fields;
}

/** One step the scripted player took, as the harness would see it. */
type Play = {
  kind: 'play';
  list: ParsedAction[];
  prev: ParsedAction[] | null;
  action: ParsedAction;
  fields: Record<string, unknown>;
  why: string;
  response: string;
};
type Event = Play | { kind: 'board'; text: string };

interface TurnLog {
  side: Side;
  name: string;
  turnNo: number;
  stateText: string;
  events: Event[];
  plan: string;
  memory: { kind: string; content: string; turnNo: number | null }[];
  scenario: string;
}

/** The plan written at the start of the turn: what the player went on to do. */
function planFor(events: Event[]): string {
  const plays = events.filter((e): e is Play => e.kind === 'play');
  const card = plays.find((p) => p.action.command.kind === 'PlayCard');
  const ordered = plays.filter((p) => p.action.command.kind === 'OrderUnit').map((p) => String(p.fields.unitId));
  const moves = plays.filter((p) => p.action.command.kind === 'MoveUnit').length;
  const attacks = [...new Set(plays.filter((p) => p.action.command.kind === 'Attack').map((p) => String(p.fields.defenderSpaceId)))];
  const parts: string[] = [];
  if (card) parts.push(`I play ${card.action.label.replace(/^Play /, '')}${ordered.length ? ` and order ${ordered.join(', ')}` : ''}.`);
  else if (plays[0]) parts.push(`First: ${plays[0].action.label}.`);
  if (moves) parts.push(`${moves === 1 ? 'One unit moves' : `${moves} units move`}${attacks.length ? `, then I battle ${attacks.join(', ')}` : ''}.`);
  else if (attacks.length) parts.push(`Then I battle ${attacks.join(', ')}.`);
  parts.push('I will play each step from the latest list.');
  return parts.join(' ');
}

let refusals = 0;

/** Plays one side's move with the scripted player. */
async function playTurn(
  client: GameClient,
  gameId: string,
  stateText: string
): Promise<{ events: Event[]; over: boolean }> {
  const events: Event[] = [];
  let list = parseLegalActions(stateText);
  let prev: ParsedAction[] | null = null;
  for (let step = 0; step < 80; step++) {
    if (!list.length) {
      // As the harness does: no list in the last answer, look at the game again
      const st = await client.call('get_game_state', { gameId });
      if (!st.structured.yourTurn) return { events, over: st.structured.status !== 'playing' };
      list = parseLegalActions(st.text);
      if (!list.length) return { events, over: false };
      events.push({ kind: 'board', text: st.text });
    }
    const closing = (a: ParsedAction) => /^(EndTurn|Finish)/.test(String(a.command.kind));
    const action =
      pickWeighted(list.map((a) => ({ item: a, w: step > 60 ? (closing(a) ? 1 : 0) : weight(a, list) }))) ?? list[0];
    let fields = fieldsFor(action);
    let built = buildCommand(list, action.index, fields);
    if (!built.ok) {
      fields = {};
      built = buildCommand(list, action.index, fields);
      if (!built.ok) throw new Error(built.error);
    }
    const r = await client.call('submit_command', { gameId, command: built.command }, 1);
    if (!r.ok) {
      // Refused by the referee (nothing changed): not an example, choose again
      refusals++;
      const again = parseLegalActions(r.text);
      list = (again.length ? again : list).filter((a) => a.label !== action.label);
      if (!list.length) list = again;
      continue;
    }
    events.push({ kind: 'play', list, prev, action, fields, why: reasonFor(action, fields), response: r.text });
    prev = list;
    if (r.structured.status === 'finished') return { events, over: true };
    if (r.structured.yourTurn !== true) return { events, over: false };
    list = parseLegalActions(r.text);
  }
  return { events, over: false };
}

interface Example {
  prompt: ChatMessage[];
  completion: ChatMessage[];
  meta: { scenario: string; side: Side; turnNo: number; step: number; kind: string; tags: string[] };
}

let callNo = 0;
const call = (args: Record<string, unknown>): ToolCall =>
  ({
    id: `call_${++callNo}`,
    type: 'function',
    // A dict, as Hugging Face chat templates expect
    function: { name: 'play_action', arguments: args },
  }) as unknown as ToolCall;

const argsOf = (a: ParsedAction, fields: Record<string, unknown>, why: string) => ({
  action: a.index,
  ...(Object.keys(fields).length ? { fields } : {}),
  why,
});

const toolAnswer = (id: string, content: string) =>
  ({ role: 'tool', tool_call_id: id, name: 'play_action', content }) as ChatMessage;

/** Tags that mark what the example teaches. */
function tagsFor(e: Play): string[] {
  const tags: string[] = [];
  if (Object.keys(e.action.choose).length || Object.keys(e.action.chooseMany).length) tags.push('needs_fields');
  else tags.push('no_fields');
  if ('commitCardId' in e.fields) tags.push('commissar');
  if (e.prev) {
    const before = e.prev.find((p) => p.label === e.action.label);
    const atIndex = e.prev.find((p) => p.index === e.action.index);
    if ((before && before.index !== e.action.index) || (atIndex && atIndex.label !== e.action.label)) tags.push('renumbered');
  }
  return tags;
}

/** A wrong call a small model makes here, and the harness's answer to it. */
function mistake(e: Play): { args: Record<string, unknown>; reply: string; tag: string } | null {
  const { list, action, fields } = e;
  const tries: { action: number; fields: Record<string, unknown>; tag: string }[] = [];
  if (e.prev) {
    // The number this unit or card had in the previous list
    const old = e.prev.find((p) => p.label === action.label);
    if (old && old.index !== action.index) tries.push({ action: old.index, fields, tag: 'fix_stale_number' });
    // A number past the end of the new, shorter list
    tries.push({ action: list.length + 1 + Math.floor(rand() * 3), fields: {}, tag: 'fix_stale_number' });
  }
  // A required field left out, or a value that is not in the list
  const required = [
    ...Object.keys(action.choose).filter((k) => action.choose[k].length > 1),
    ...Object.keys(action.chooseMany),
  ];
  if (required.length) {
    // The Commissar card is the one small models forget most
    const k = required.includes('commitCardId') && rand() < 0.7 ? 'commitCardId' : pickOne(required);
    const without = { ...fields };
    delete without[k];
    tries.push({ action: action.index, fields: without, tag: k === 'commitCardId' ? 'fix_missing_commissar' : 'fix_missing_field' });
    tries.push({ action: action.index, fields: { ...fields, [k]: k in action.choose ? 'z9' : ['z9'] }, tag: 'fix_wrong_value' });
  }
  if (!tries.length) return null;
  const commissar = tries.find((x) => x.tag === 'fix_missing_commissar');
  const t = commissar && rand() < 0.6 ? commissar : pickOne(tries);
  // The harness forgives some mistakes; those get no "Not sent" answer
  const res = resolveChoice(list, t.action, t.fields);
  if (res.ok) return null;
  const chosen = list.find((a) => a.index === t.action);
  return {
    args: { action: t.action, ...(Object.keys(t.fields).length ? { fields: t.fields } : {}), why: e.why },
    reply:
      `Not sent: ${res.error}\n\nThe current LEGAL ACTIONS:\n${describeActions(list)}\n\n` +
      `Pick a number from THIS list. For example, action ${(chosen ?? list[0]).index} is sent as: ${exampleCall(chosen ?? list[0])}`,
    tag: t.tag,
  };
}

/** The harness's conversation for one turn, and the examples taken from it. */
function examplesFor(t: TurnLog, rules: string, o: Options): Example[] {
  const agent = { name: t.name, instructions: '', toolMode: 'native' } as Agent;
  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt({ agent, side: t.side, rules }) },
    { role: 'user', content: turnPrompt({ turnNo: t.turnNo, stateText: t.stateText, diary: t.memory }) },
  ];
  // As in player.ts: past SHRINK_AT characters the older boards are shortened
  const boards: number[] = [1];

  const out: Example[] = [];
  let step = 0;
  const meta = (kind: string, tags: string[]) => ({ scenario: t.scenario, side: t.side, turnNo: t.turnNo, step, kind, tags });
  const fixed = (e: Play): ChatMessage[] => [
    { role: 'assistant', content: '', tool_calls: [call(argsOf(e.action, e.fields, e.why))] },
  ];
  for (const e of t.events) {
    if (e.kind === 'board') {
      messages.push({ role: 'user', content: boardForModel(e.text) });
      boards.push(messages.length - 1);
      shrinkBoards(messages, boards);
      continue;
    }
    const first = step === 0;
    const good = call(argsOf(e.action, e.fields, e.why));
    const answer: ChatMessage = { role: 'assistant', content: first ? t.plan : '', tool_calls: [good] };
    const tags = tagsFor(e);
    // Always the first step and the Commissar cards; the other steps sampled
    if (first || tags.includes('commissar') || rand() < o.keep)
      out.push({ prompt: structuredClone(messages), completion: [answer], meta: meta('play', tags) });

    if (rand() < (tags.includes('commissar') ? 0.5 : o.recovery)) {
      const m = mistake(e);
      if (m) {
        const bad = call(m.args);
        out.push({
          prompt: [
            ...structuredClone(messages),
            { role: 'assistant', content: first ? t.plan : '', tool_calls: [bad] },
            toolAnswer(bad.id, m.reply),
          ],
          completion: fixed(e),
          meta: meta('recovery', [...tags, m.tag]),
        });
      } else if (first) {
        // A plan without a call: the harness asks for the call
        out.push({
          prompt: [
            ...structuredClone(messages),
            { role: 'assistant', content: t.plan },
            { role: 'user', content: 'Plan noted. Now call play_action for your first step.' },
          ],
          completion: fixed(e),
          meta: meta('recovery', [...tags, 'fix_plan_without_call']),
        });
      } else {
        // Words and no call
        out.push({
          prompt: [
            ...structuredClone(messages),
            { role: 'assistant', content: 'I will continue with my plan.' },
            { role: 'user', content: 'You did not choose an action. Call play_action with the number of a legal action.' },
          ],
          completion: fixed(e),
          meta: meta('recovery', [...tags, 'fix_no_call']),
        });
      }
    }

    messages.push(answer, toolAnswer(good.id, stepForModel(e.response)));
    boards.push(messages.length - 1);
    shrinkBoards(messages, boards);
    step++;
  }
  return out.filter((x) => x.prompt.reduce((n, m) => n + (m.content?.length ?? 0), 0) <= o.maxPromptChars);
}

async function main() {
  const o = options(process.argv.slice(2));
  state = o.seed >>> 0 || 1;
  const scenarios = (await adminScenarios(o.game, o.adminToken)).filter(
    (s) => s.enabled && (!o.scenarios || o.scenarios.test(`${s.id} ${s.name}`))
  );
  if (!scenarios.length) throw new Error('No scenario matches');
  // Every other game on the Eastern Front: the Red Army's cards need commitCardId
  const eastern = scenarios.filter((s) => /^eastern/i.test(s.id));
  const stamp = Date.now().toString(36);
  const players = await Promise.all(
    ['Allies', 'Axis'].map((s) => adminCreatePlayer(o.game, o.adminToken, `${s === 'Allies' ? 'Bradley' : 'Rommel'}-${stamp.slice(-4)}`))
  );
  const clients = players.map((p) => new GameClient(`${o.game}/mcp`, p.apiKey));
  const rules = (await clients[0].call('get_rules')).text;

  const train: string[] = [];
  const valid: string[] = [];
  const kinds: Record<string, number> = {};
  const tags: Record<string, number> = {};
  const tools = [PLAY_TOOL, HISTORY_TOOL];
  let chars = 0;

  for (let g = 0; g < o.games; g++) {
    const scenario = g % 2 === 0 && eastern.length ? pickOne(eastern) : pickOne(scenarios);
    const game = await adminCreateGame(o.game, o.adminToken, scenario.id);
    await clients[0].call('join_game', { gameId: game.id, side: 'Player1' });
    await clients[1].call('join_game', { gameId: game.id, side: 'Player2' });
    const names: Record<Side, string> = { Allies: pickOne(NAMES), Axis: pickOne(NAMES) };
    const diary: Record<Side, { kind: string; content: string; turnNo: number | null }[]> = { Allies: [], Axis: [] };
    const turnNo: Record<Side, number> = { Allies: 0, Axis: 0 };
    // The last games go to validation, whole, so no position is in both files
    const toValid = g >= o.games - Math.ceil(o.games * o.valid);
    let over = false;
    let idle = 0;
    let made = 0;
    while (!over && turnNo.Allies + turnNo.Axis < o.maxTurns * 2 && idle < 20) {
      let played = false;
      for (const [i, side] of (['Allies', 'Axis'] as Side[]).entries()) {
        const w = await clients[i].call('wait_for_turn', { gameId: game.id, timeoutSeconds: 1 });
        if (w.structured.status === 'finished' || w.structured.status === 'aborted') {
          over = true;
          break;
        }
        if (!w.structured.yourTurn) continue;
        played = true;
        turnNo[side]++;
        const r = await playTurn(clients[i], game.id, w.text);
        const log: TurnLog = {
          side,
          name: names[side],
          turnNo: turnNo[side],
          stateText: w.text,
          events: r.events,
          plan: planFor(r.events),
          memory: diary[side].slice(-DEFAULT_SETTINGS.diaryMemory),
          scenario: scenario.name,
        };
        diary[side].push({ kind: 'plan', content: log.plan, turnNo: log.turnNo });
        for (const e of r.events)
          if (e.kind === 'play') diary[side].push({ kind: 'rationale', content: e.why, turnNo: log.turnNo });
        for (const ex of examplesFor(log, rules, o)) {
          const line = JSON.stringify({ ...ex, tools });
          chars += line.length;
          (toValid ? valid : train).push(line);
          kinds[ex.meta.kind] = (kinds[ex.meta.kind] ?? 0) + 1;
          for (const tag of ex.meta.tags) tags[tag] = (tags[tag] ?? 0) + 1;
          made++;
        }
        if (r.over) over = true;
        if (over) break;
      }
      idle = played ? 0 : idle + 1;
    }
    await clients[0].call('resign_game', { gameId: game.id }).catch(() => null);
    console.log(
      `game ${g + 1}/${o.games}: ${scenario.name}, ${turnNo.Allies + turnNo.Axis} turns, ${made} examples${toValid ? ' (valid)' : ''}`
    );
  }
  await Promise.all(clients.map((c) => c.close()));

  await mkdir(o.out, { recursive: true });
  await writeFile(join(o.out, 'train.jsonl'), train.join('\n') + '\n');
  await writeFile(join(o.out, 'valid.jsonl'), valid.join('\n') + '\n');
  const summary = {
    builtAt: new Date().toISOString(),
    games: o.games,
    seed: o.seed,
    keep: o.keep,
    recovery: o.recovery,
    train: train.length,
    valid: valid.length,
    kinds,
    tags,
    refusedAndRetried: refusals,
    approxTokens: Math.round(chars / 4),
  };
  await writeFile(join(o.out, 'stats.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
}

await main();
