import {
  autopilotChoice,
  buildCommand,
  describeActions,
  exampleCall,
  resolveChoice,
  parseEvents,
  parseLegalActions,
  parseRound,
  type ParsedAction,
} from './legal.ts';
import {
  chat,
  isContextOverflow,
  isCutByContext,
  LlmError,
  replayableToolCall,
  type ChatMessage,
  type ChatResult,
} from './llm.ts';
import type { GameClient, ToolResult } from './mcp.ts';
import {
  callOrThrow,
  sleep,
  throughOutage,
  type Outage,
} from './outage.ts';
import {
  HISTORY_TOOL,
  PLAY_TOOL,
  reflectionPrompt,
  shrinkBoards,
  systemPrompt,
  turnPrompt,
} from './prompts.ts';
import type { Agent, DiaryKind, Provider, Repo, Side } from './repo.ts';
import type { Settings } from './settings.ts';
import { parseTextCall } from './textCall.ts';
import { boardForModel, stepForModel } from './board.ts';

/** Refused autopilot commands in one move before the autopilot gives up. */
const AUTOPILOT_MAX_REFUSED = 3;

/** What the model asked for in one answer. */
type Decision =
  | {
      kind: 'play';
      action: number;
      fields: Record<string, unknown>;
      why: string;
      plan?: string;
      callId?: string;
    }
  | { kind: 'history'; since?: number; callId?: string }
  | { kind: 'none'; problem: string };

function parseJson(text: string): Record<string, unknown> | null {
  const unfenced = text.replace(/```(?:json)?/gi, '');
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(unfenced.slice(start, end + 1));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function asFields(v: unknown): Record<string, unknown> {
  if (typeof v === 'string') v = parseJson(v);
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/** Field values a model put next to "action" instead of inside "fields". */
function withLooseFields(
  fields: Record<string, unknown>,
  o: Record<string, unknown>
): Record<string, unknown> {
  const out = { ...fields };
  for (const [k, v] of Object.entries(o))
    if (!['action', 'fields', 'why', 'plan'].includes(k) && !(k in out))
      out[k] = v;
  return out;
}

/** A play decision from a JSON object ({action, fields, why, plan}). */
function playFrom(
  o: Record<string, unknown>,
  callId?: string
): Decision | null {
  const n = Number(o.action);
  if (!Number.isInteger(n)) return null;
  return {
    kind: 'play',
    action: n,
    fields: withLooseFields(asFields(o.fields), o),
    why: typeof o.why === 'string' ? o.why : '',
    plan: typeof o.plan === 'string' ? o.plan : undefined,
    callId,
  };
}

/** A decision from a tool call, real or written as text. */
function callDecision(
  name: string,
  args: Record<string, unknown>,
  callId?: string
): Decision {
  if (name === 'read_history')
    return {
      kind: 'history',
      since: Number.isInteger(args.since) ? (args.since as number) : undefined,
      callId,
    };
  if (name === 'play_action')
    return (
      playFrom(args, callId) ?? {
        kind: 'none',
        problem: 'play_action needs "action": the number of a legal action.',
      }
    );
  return {
    kind: 'none',
    problem: `There is no tool called ${name}. Use play_action.`,
  };
}

export interface SeatOptions {
  repo: Repo;
  settings: Settings;
  matchId: number;
  gameId: string;
  side: Side;
  agent: Agent;
  provider: Provider;
  client: GameClient;
  signal: AbortSignal;
  log: (msg: string) => void;
  /** Called on the first turn this seat plays (the game is running). */
  onFirstTurn?: () => Promise<void>;
  /** Outage budget for game calls (tests shorten it); DEFAULT_OUTAGE otherwise. */
  outage?: Outage;
}

/**
 * One harness player in one game: waits for its move, asks its model which
 * legal action to play, sends it, and writes every command and every reason
 * to the match log and its diary.
 */
export class Seat {
  private readonly o: SeatOptions;
  private system = '';
  private turnNo = 0;
  private started = false;

  constructor(o: SeatOptions) {
    this.o = o;
  }

  private get native() {
    return this.o.agent.toolMode === 'native';
  }

  private diary(
    turnId: number | null,
    kind: DiaryKind,
    content: string,
    actionId?: number
  ) {
    return this.o.repo.addDiary({
      matchId: this.o.matchId,
      turnId,
      actionId,
      agentId: this.o.agent.id,
      side: this.o.side,
      kind,
      content,
    });
  }

  /**
   * A game call that changes nothing (state, rules, waiting, history), retried
   * through a game-server outage. A refusal comes back as `ok: false` and is
   * not retried. Commands never go through here.
   */
  private readGame(
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<ToolResult> {
    const { client, signal, log, outage } = this.o;
    return throughOutage(() => callOrThrow(client, name, args), {
      what: name,
      signal,
      log,
      outage,
    });
  }

  /** Reads the rules once and builds the system prompt. */
  async prepare(): Promise<void> {
    // The server's own instructions are for players that call its tools
    // themselves; the system prompt explains the harness instead.
    const rules = await this.readGame('get_rules');
    this.system = systemPrompt({
      agent: this.o.agent,
      side: this.o.side,
      rules: rules.text,
    });
    this.turnNo = await this.o.repo.lastTurnNo(this.o.matchId, this.o.side);
  }

  /** Plays until the game ends (resolves 'finished' / 'aborted') or the match is stopped. */
  async run(): Promise<'finished' | 'aborted' | 'stopped'> {
    const { gameId, signal } = this.o;
    while (!signal.aborted) {
      const r = await this.readGame('wait_for_turn', {
        gameId,
        timeoutSeconds: 25,
      });
      if (!r.ok) throw new Error(`wait_for_turn: ${r.text}`);
      const s = r.structured;
      if (s.waiting) continue;
      if (s.status === 'finished') return 'finished';
      if (s.status === 'aborted') return 'aborted';
      if (s.yourTurn) {
        if (!this.started) {
          this.started = true;
          await this.o.onFirstTurn?.();
        }
        await this.playTurn(r.text);
      } else {
        await sleep(1000);
      }
    }
    return 'stopped';
  }

  private async callModel(
    messages: ChatMessage[],
    turnId: number | null,
    withTools: boolean
  ): Promise<ChatResult> {
    const { repo, agent, provider, settings, matchId, signal } = this.o;
    try {
      const res = await chat(provider, agent, messages, {
        tools: withTools && this.native ? [PLAY_TOOL, HISTORY_TOOL] : undefined,
        timeoutSec: settings.llmTimeoutSec,
        signal,
      });
      await repo.addLlmCall({
        matchId,
        turnId,
        agentId: agent.id,
        model: agent.model,
        ...res.usage,
        latencyMs: res.latencyMs,
        ok: true,
      });
      return res;
    } catch (err) {
      const e = err as Error;
      await repo.addLlmCall({
        matchId,
        turnId,
        agentId: agent.id,
        model: agent.model,
        latencyMs: err instanceof LlmError ? err.latencyMs : 0,
        ok: false,
        error: e.message.slice(0, 1000),
      });
      throw err;
    }
  }

  private decide(res: ChatResult): {
    decision: Decision;
    others: string[];
    /** The model's own words, without a call it wrote as text. */
    words: string;
  } {
    if (this.native && res.toolCalls.length) {
      const [first, ...rest] = res.toolCalls;
      const others = rest.map((c) => c.id);
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(first.function.arguments || '{}');
      } catch {
        return {
          decision: {
            kind: 'none',
            problem: `The arguments of ${first.function.name} are not valid JSON.`,
          },
          others,
          words: res.content,
        };
      }
      return {
        decision: callDecision(first.function.name, args, first.id),
        others,
        words: res.content,
      };
    }
    // A model that wrote its call as text (e.g. Gemma's play_action{...} syntax)
    const call = parseTextCall(res.content, ['play_action', 'read_history']);
    if (call)
      return {
        decision: callDecision(call.name, call.args),
        others: [],
        words: call.rest,
      };
    // JSON mode
    const o = parseJson(res.content);
    const d = o ? playFrom(o) : null;
    if (d) return { decision: d, others: [], words: res.content };
    return {
      decision: {
        kind: 'none',
        problem: this.native
          ? 'You did not choose an action. Call play_action with the number of a legal action.'
          : 'Answer with one JSON object: {"action": <number>, "fields": {...}, "why": "..."}.',
      },
      others: [],
      words: res.content,
    };
  }

  /** One of our moves: from "it is your move" until the move passes to the opponent. */
  private async playTurn(stateText: string): Promise<void> {
    const { repo, settings, agent, client, gameId, signal, matchId, side } =
      this.o;
    this.turnNo++;
    const turnId = await repo.startTurn({
      matchId,
      agentId: agent.id,
      side,
      turnNo: this.turnNo,
      round: parseRound(stateText),
      stateText,
    });
    const memory = settings.diaryMemory
      ? await repo.recentDiary(matchId, side, settings.diaryMemory)
      : [];
    const messages: ChatMessage[] = [
      { role: 'system', content: this.system },
      {
        role: 'user',
        content: turnPrompt({ turnNo: this.turnNo, stateText, diary: memory }),
      },
    ];
    // Messages that carry a full board. The conversation only grows, so the
    // model server can reuse what it has already read (prompt caching makes a
    // local model's next step take seconds instead of minutes); only past
    // SHRINK_AT characters are the older boards shortened, all at once.
    const boards: number[] = [1];
    const answer = (callId: string | undefined, content: string) => {
      if (this.native && callId)
        messages.push({ role: 'tool', tool_call_id: callId, content });
      else messages.push({ role: 'user', content });
    };

    let actions: ParsedAction[] = parseLegalActions(stateText);
    let errors = 0;
    let lastRefused = '';
    let steps = 0;
    let planned = false;
    try {
      while (!signal.aborted) {
        if (!actions.length) {
          // No list in the last answer: look at the game again
          const st = await this.readGame('get_game_state', { gameId });
          if (!st.structured.yourTurn) return;
          actions = parseLegalActions(st.text);
          if (!actions.length) return;
          messages.push({ role: 'user', content: boardForModel(st.text) });
          boards.push(messages.length - 1);
          shrinkBoards(messages, boards);
        }
        if (
          errors >= settings.maxTurnErrors ||
          steps >= agent.maxStepsPerTurn
        ) {
          await this.autopilot(
            turnId,
            actions,
            errors >= settings.maxTurnErrors
              ? `the model failed ${errors} times in a row`
              : `the model used all ${agent.maxStepsPerTurn} steps of this turn`
          );
          return;
        }
        steps++;
        let res: ChatResult;
        try {
          res = await this.callModel(messages, turnId, true);
        } catch (err) {
          if (signal.aborted) return;
          const message = (err as Error).message;
          if (isContextOverflow(message)) {
            // The same request would overflow again: shorten the older boards
            // and retry at once. With nothing left to shorten, a retry cannot
            // succeed, so the autopilot takes the move now, not after
            // maxTurnErrors identical failures and minutes of backoff.
            if (shrinkBoards(messages, boards, true)) {
              this.o.log('context full: shortened the older boards');
              continue;
            }
            errors = settings.maxTurnErrors;
            this.o.log(`model error (context full, nothing to shorten): ${message}`);
            continue;
          }
          errors++;
          this.o.log(`model error (${errors}): ${message}`);
          await sleep(Math.min(30_000, 2000 * 2 ** errors), signal);
          continue;
        }
        if (res.reasoning) await this.diary(turnId, 'reasoning', res.reasoning);
        if (isCutByContext(res, agent.maxTokens)) {
          // llama.cpp stops a reply at the end of its context with
          // finish_reason "length", not an error: the model is cut off
          // mid-thought before its call. Shorten and retry without keeping
          // the cut reply; with nothing to shorten, every retry is cut the same.
          if (shrinkBoards(messages, boards, true)) {
            this.o.log('reply cut off, context full: shortened the older boards');
            continue;
          }
          errors = settings.maxTurnErrors;
          this.o.log('reply cut off, context full, nothing to shorten');
          continue;
        }
        const { decision, others, words } = this.decide(res);

        if (this.native) {
          if (words)
            await this.diary(turnId, planned ? 'thought' : 'plan', words);
          messages.push({
            role: 'assistant',
            content: res.content || null,
            ...(res.toolCalls.length
              ? { tool_calls: res.toolCalls.map(replayableToolCall) }
              : {}),
          });
        } else {
          if (decision.kind === 'play' && decision.plan)
            await this.diary(turnId, 'plan', decision.plan);
          messages.push({ role: 'assistant', content: res.content });
        }
        const wasPlanned = planned;
        if (res.content || (decision.kind === 'play' && decision.plan))
          planned = true;

        if (
          decision.kind === 'none' &&
          this.native &&
          !wasPlanned &&
          words &&
          !res.toolCalls.length
        ) {
          // Only the plan came: not a failure, but the turn has not started
          answer(undefined, 'Plan noted. Now call play_action for your first step.');
          continue;
        }
        if (decision.kind === 'none') {
          errors++;
          this.o.log(`unusable answer (${errors}): ${decision.problem}`);
          const callId = res.toolCalls[0]?.id;
          answer(callId, decision.problem);
          for (const id of others) answer(id, 'Ignored.');
          continue;
        }
        if (decision.kind === 'history') {
          const h = await this.readGame('get_game_history', {
            gameId,
            ...(decision.since !== undefined ? { since: decision.since } : {}),
          });
          answer(decision.callId, h.text.slice(-6000));
          for (const id of others) answer(id, 'Ignored: one call per reply.');
          continue;
        }

        const built = resolveChoice(actions, decision.action, decision.fields);
        if (!built.ok) {
          // The same refused choice again counts double: the autopilot comes sooner
          const attempt = JSON.stringify([decision.action, decision.fields]);
          errors += attempt === lastRefused ? 2 : 1;
          lastRefused = attempt;
          this.o.log(`action not sent (${errors}): ${built.error}`);
          const chosen = actions.find((a) => a.index === decision.action);
          answer(
            decision.callId,
            `Not sent: ${built.error}\n\nThe current LEGAL ACTIONS:\n${describeActions(actions)}\n\n` +
              `Pick a number from THIS list. For example, action ${(chosen ?? actions[0]).index} is sent as: ${exampleCall(chosen ?? actions[0])}`
          );
          for (const id of others) answer(id, 'Ignored: one action per reply.');
          continue;
        }
        if (built.note) this.o.log(`model's choice adjusted: ${built.note}`);
        let r: ToolResult;
        try {
          // Not retried: the first attempt may have reached the server
          r = await client.call(
            'submit_command',
            { gameId, command: built.command },
            1
          );
        } catch (err) {
          errors++;
          answer(
            decision.callId,
            `The game server did not answer (${(err as Error).message}). Look at the board again.`
          );
          for (const id of others) answer(id, 'Ignored.');
          actions = [];
          continue;
        }
        const actionId = await repo.addAction({
          matchId,
          turnId,
          agentId: agent.id,
          side,
          // The action actually sent: resolveChoice may have taken another
          // one than the number the model gave
          actionNo: built.action.index,
          label: built.action.label,
          command: built.command,
          accepted: r.ok,
          source: 'llm',
          events: parseEvents(r.text),
          response: r.text,
          adjusted: built.note ?? null,
        });
        await this.diary(
          turnId,
          'rationale',
          decision.why || '(no reason given)',
          actionId
        );
        answer(decision.callId, stepForModel(r.text));
        for (const id of others)
          answer(id, 'Ignored: one action per reply. Look at the new list.');
        boards.push(messages.length - 1 - others.length);
        shrinkBoards(messages, boards);

        if (!r.ok) {
          errors++;
          actions = parseLegalActions(r.text);
          continue;
        }
        // A command the server accepted breaks the failure streak: the
        // counter is "failures in a row" (see the README and the diary note),
        // not a per-turn budget. Without this, a few scattered early mistakes
        // carry across the whole move and trip the autopilot on a model that
        // is actually playing fine (0 refused commands in 47h of matches).
        errors = 0;
        if (r.structured.status === 'finished' || r.structured.yourTurn !== true)
          return;
        actions = parseLegalActions(r.text);
      }
    } finally {
      await repo.endTurn(turnId);
    }
  }

  /** Plays the rest of the move without the model, so the game goes on. */
  private async autopilot(
    turnId: number,
    actions: ParsedAction[],
    reason: string
  ): Promise<void> {
    const { repo, client, gameId, agent, side, matchId } = this.o;
    await this.diary(
      turnId,
      'autopilot',
      `The harness took over the rest of this move because ${reason}.`
    );
    const refused = new Set<string>();
    let refusals = 0;
    for (let i = 0; i < 80 && !this.o.signal.aborted; i++) {
      const pick = autopilotChoice(actions, refused);
      if (!pick) return;
      let r: ToolResult;
      try {
        // Not retried: the first attempt may have reached the server
        r = await client.call(
          'submit_command',
          { gameId, command: pick.command },
          1
        );
      } catch (err) {
        // Whether it landed is unknown: read the game again and go on from there
        this.o.log(`autopilot command lost: ${(err as Error).message}`);
        const st = await this.readGame('get_game_state', { gameId });
        if (!st.structured.yourTurn) return;
        actions = parseLegalActions(st.text);
        continue;
      }
      await repo.addAction({
        matchId,
        turnId,
        agentId: agent.id,
        side,
        actionNo: pick.action.index,
        label: pick.action.label,
        command: pick.command,
        accepted: r.ok,
        source: 'autopilot',
        events: parseEvents(r.text),
        response: r.text,
      });
      if (!r.ok) {
        // Skip this command from now on; a few refusals in a row end the
        // autopilot's move instead of repeating them
        refused.add(JSON.stringify(pick.command));
        if (++refusals >= AUTOPILOT_MAX_REFUSED) {
          this.o.log(`autopilot gave up after ${refusals} refused commands`);
          return;
        }
        const next = parseLegalActions(r.text);
        if (next.length) actions = next;
        continue;
      }
      refusals = 0;
      refused.clear();
      if (r.structured.status === 'finished' || r.structured.yourTurn !== true)
        return;
      actions = parseLegalActions(r.text);
    }
  }

  /** The last diary entry: the model looks back on the game. */
  async reflect(result: string): Promise<void> {
    const messages: ChatMessage[] = [
      { role: 'system', content: this.system },
      { role: 'user', content: reflectionPrompt(result) },
    ];
    try {
      const res = await this.callModel(messages, null, false);
      if (res.reasoning) await this.diary(null, 'reasoning', res.reasoning);
      const text =
        this.o.agent.toolMode === 'json'
          ? (() => {
              const o = parseJson(res.content);
              return typeof o?.why === 'string'
                ? o.why
                : typeof o?.reflection === 'string'
                  ? o.reflection
                  : res.content;
            })()
          : res.content;
      await this.diary(null, 'reflection', text);
    } catch (err) {
      this.o.log(`reflection failed: ${(err as Error).message}`);
    }
  }
}
