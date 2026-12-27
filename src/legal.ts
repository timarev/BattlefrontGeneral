/**
 * Reads the numbered LEGAL ACTIONS that the game's get_game_state prints and
 * turns a choice ("action 3, toSpaceId c4") into the command the server
 * expects. The format is the game server's `describeAction`:
 *
 *   3. Move Infantry at b4
 *      command: {"kind":"MoveUnit","unitId":"p1u2"} · add "toSpaceId" = one of [c3, c4]
 *      (optional info line)
 */

export interface ParsedAction {
  index: number;
  label: string;
  command: Record<string, unknown>;
  choose: Record<string, string[]>;
  chooseMany: Record<string, { from: string[]; min: number; max: number }>;
  optional: Record<string, string[]>;
  /** What the server adds about a field, e.g. how a list must be made up. */
  notes?: Record<string, string>;
  info?: string;
}

const list = (s: string) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

/** Keeps the server's note about a field, when it has one. */
function addNote(a: ParsedAction, field: string, note: string | undefined) {
  if (note) a.notes = { ...a.notes, [field]: note };
}

/** Parses the LEGAL ACTIONS section; [] when the text has none. */
export function parseLegalActions(text: string): ParsedAction[] {
  const at = text.lastIndexOf('\nLEGAL ACTIONS:');
  if (at < 0) return [];
  const lines = text.slice(at + 1).split('\n').slice(1);
  const out: ParsedAction[] = [];
  let cur: ParsedAction | null = null;
  for (const line of lines) {
    const head = line.match(/^(\d+)\. (.*)$/);
    if (head) {
      cur = {
        index: Number(head[1]),
        label: head[2].trim(),
        command: {},
        choose: {},
        chooseMany: {},
        optional: {},
      };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    const body = line.trim();
    if (body.startsWith('command: ')) {
      for (const bit of body.split(' · ')) {
        let m: RegExpMatchArray | null;
        if (bit.startsWith('command: ')) {
          try {
            cur.command = JSON.parse(bit.slice('command: '.length));
          } catch {
            cur.command = {};
          }
        } else if ((m = bit.match(/^add "([^"]+)" = one of \[(.*)\]$/))) {
          cur.choose[m[1]] = list(m[2]);
        } else if (
          (m = bit.match(/^add "([^"]+)" = list of (\d+)-(\d+) of \[([^\]]*)\](?: \((.*)\))?$/))
        ) {
          cur.chooseMany[m[1]] = {
            min: Number(m[2]),
            max: Number(m[3]),
            from: list(m[4]),
          };
          addNote(cur, m[1], m[5]);
        } else if (
          (m = bit.match(/^optional "([^"]+)" ∈ \[([^\]]*)\](?: \((.*)\))?$/))
        ) {
          cur.optional[m[1]] = list(m[2]);
          addNote(cur, m[1], m[3]);
        }
      }
    } else if (body.startsWith('fields: ')) {
      // The harness's own plain list (board.ts), as the model sees it
      for (const bit of body.slice('fields: '.length).split('; ')) {
        let m: RegExpMatchArray | null;
        if ((m = bit.match(/^(\S+) = one of \[(.*)\]$/))) {
          cur.choose[m[1]] = list(m[2]);
        } else if (
          (m = bit.match(/^(\S+) = list of (\d+)-(\d+) of \[([^\]]*)\](?: \((.*)\))?$/))
        ) {
          cur.chooseMany[m[1]] = {
            min: Number(m[2]),
            max: Number(m[3]),
            from: list(m[4]),
          };
          addNote(cur, m[1], m[5]);
        } else if (
          (m = bit.match(
            /^(\S+) \(optional\) = (?:one|list) of \[([^\]]*)\](?: \((.*)\))?$/
          ))
        ) {
          cur.optional[m[1]] = list(m[2]);
          addNote(cur, m[1], m[3]);
        }
      }
    } else if (body) {
      cur.info = cur.info ? `${cur.info} ${body}` : body;
    }
  }
  return out;
}

/** Whether an optional field takes a list; the server's names for those end in "Ids". */
export const isListField = (name: string) => name.endsWith('Ids');

export type Built =
  | { ok: true; command: Record<string, unknown>; action: ParsedAction }
  | { ok: false; error: string };

/**
 * Completes legal action `index` with the values the player picked. A field
 * with a single possible value is filled in automatically.
 */
export function buildCommand(
  actions: ParsedAction[],
  index: number,
  fields: Record<string, unknown> = {}
): Built {
  const action = actions.find((a) => a.index === index);
  if (!action)
    return {
      ok: false,
      error: `There is no legal action number ${index}. Choose a number from 1 to ${actions.length}.`,
    };
  const command: Record<string, unknown> = { ...action.command };
  const problems: string[] = [];
  for (const [k, values] of Object.entries(action.choose)) {
    let v = fields[k];
    if (v === undefined && values.length === 1) v = values[0];
    if (Array.isArray(v) && v.length === 1) v = v[0];
    if (typeof v !== 'string' || !values.includes(v))
      problems.push(`"${k}" must be one of [${values.join(', ')}]`);
    else command[k] = v;
  }
  for (const [k, spec] of Object.entries(action.chooseMany)) {
    let v = fields[k];
    if (typeof v === 'string') v = [v];
    if (
      !Array.isArray(v) ||
      v.length < spec.min ||
      v.length > spec.max ||
      !v.every((x) => typeof x === 'string' && spec.from.includes(x))
    )
      problems.push(
        `"${k}" must be a list of ${spec.min}-${spec.max} values from [${spec.from.join(', ')}]`
      );
    else command[k] = v;
  }
  for (const [k, options] of Object.entries(action.optional)) {
    const v = fields[k];
    if (v === undefined || v === null || v === '') continue;
    const values = Array.isArray(v) ? v : [v];
    if (!values.every((x) => typeof x === 'string' && options.includes(x)))
      problems.push(`optional "${k}" must come from [${options.join(', ')}]`);
    // A field the server takes as a list stays a list
    else command[k] = Array.isArray(v) || isListField(k) ? values : v;
  }
  if (problems.length)
    return {
      ok: false,
      error: `Action ${index} (${action.label}) needs: ${problems.join('; ')}.`,
    };
  return { ok: true, command, action };
}

export type Resolved = Built & { note?: string };

/**
 * buildCommand, forgiving the mistakes small models make most: a number from
 * an earlier, longer list. When that number is no longer there and the fields
 * name exactly one current action, or only one action is left and it needs
 * nothing, that action is taken. A number that is in the list stands: with a
 * wrong value it is refused, never given to another unit. Cancelling an order
 * is never guessed either.
 */
export function resolveChoice(
  actions: ParsedAction[],
  index: number,
  fields: Record<string, unknown> = {}
): Resolved {
  const built = buildCommand(actions, index, fields);
  if (built.ok) return built;
  const outOfRange = !actions.some((a) => a.index === index);
  if (outOfRange) {
    const given = Object.keys(fields);
    const named = actions.filter(
      (a) =>
        !/^Cancel /.test(a.label) &&
        given.some((k) => k in a.choose || k in a.chooseMany) &&
        buildCommand(actions, a.index, fields).ok
    );
    if (named.length === 1) {
      const b = buildCommand(actions, named[0].index, fields);
      return { ...b, note: `took action ${named[0].index}, the one these fields fit` };
    }
    if (actions.length === 1) {
      const b = buildCommand(actions, actions[0].index, {});
      if (b.ok) return { ...b, note: 'took the only legal action' };
    }
  }
  // The model chose a real action but left a required field out. Take its
  // action and fill the blank with the field's first allowed value, so a
  // forgotten "unitId" does not stall the move. A value the model gave that
  // is wrong, and a multi-unit list it left short, are left as refusals:
  // those are mistakes worth a retry, not something to invent.
  if (!outOfRange) {
    const action = actions.find((a) => a.index === index) as ParsedAction;
    const filled = { ...fields };
    for (const [k, values] of Object.entries(action.choose))
      if (filled[k] === undefined) filled[k] = values[0];
    const b = buildCommand(actions, index, filled);
    if (b.ok) return { ...b, note: 'filled in the missing field' };
  }
  return built;
}

/** The current actions as the model sees them (board.ts format). */
export function describeActions(actions: ParsedAction[]): string {
  return actions
    .map((a) => {
      const note = (k: string) => (a.notes?.[k] ? ` (${a.notes[k]})` : '');
      const f = [
        ...Object.entries(a.choose).map(([k, v]) => `${k} = one of [${v.join(', ')}]`),
        ...Object.entries(a.chooseMany).map(
          ([k, v]) => `${k} = list of ${v.min}-${v.max} of [${v.from.join(', ')}]${note(k)}`
        ),
        ...Object.entries(a.optional).map(
          ([k, v]) =>
            `${k} (optional) = ${isListField(k) ? 'list' : 'one'} of [${v.join(', ')}]${note(k)}`
        ),
      ];
      return [
        `${a.index}. ${a.label}`,
        ...(f.length ? [`   fields: ${f.join('; ')}`] : []),
        ...(a.info ? [`   ${a.info}`] : []),
      ].join('\n');
    })
    .join('\n');
}

/** A ready-to-send example for an action: its first allowed values. */
export function exampleCall(a: ParsedAction): string {
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a.choose)) fields[k] = v[0];
  for (const [k, v] of Object.entries(a.chooseMany))
    fields[k] = v.from.slice(0, Math.max(1, v.min));
  return JSON.stringify({
    action: a.index,
    ...(Object.keys(fields).length ? { fields } : {}),
  });
}

/** Command kinds that close a step without risk, preferred by the autopilot. */
const SAFE_KINDS = [
  'EndTurn',
  'FinishMoves',
  'FinishOrders',
  'FinishCommands',
];

/**
 * What the autopilot plays when the model cannot: a step-closing action when
 * there is one, otherwise the first action with its first values. Commands in
 * `refused` (JSON) were turned down already and are skipped, so a refusal
 * moves on to the next candidate instead of sending the same command again.
 */
export function autopilotChoice(
  actions: ParsedAction[],
  refused: ReadonlySet<string> = new Set()
): { command: Record<string, unknown>; action: ParsedAction } | null {
  const safe = SAFE_KINDS.map((k) =>
    actions.find((a) => a.command.kind === k)
  ).filter((a): a is ParsedAction => Boolean(a));
  for (const pick of [...safe, ...actions.filter((a) => !safe.includes(a))]) {
    const fields: Record<string, unknown> = {};
    for (const [k, values] of Object.entries(pick.choose)) fields[k] = values[0];
    for (const [k, spec] of Object.entries(pick.chooseMany))
      fields[k] = spec.from.slice(0, Math.max(spec.min, 1));
    const built = buildCommand(actions, pick.index, fields);
    if (built.ok && !refused.has(JSON.stringify(built.command)))
      return { command: built.command, action: pick };
  }
  return null;
}

/** "Round 3" from a game state text. */
export function parseRound(text: string): number | null {
  const m = text.match(/· Round (\d+) ·/);
  return m ? Number(m[1]) : null;
}

/** The "Events:" lines of a submit_command answer. */
export function parseEvents(text: string): string[] {
  const out: string[] = [];
  let inside = false;
  for (const line of text.split('\n')) {
    if (line === 'Events:' || line === 'Dice:') {
      inside = true;
      continue;
    }
    if (inside && line.startsWith('  - ')) out.push(line.slice(4));
    else if (inside) inside = false;
  }
  return out;
}
