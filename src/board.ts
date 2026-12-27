/**
 * What the model reads of the game server's answers.
 *
 * The server writes for an LLM that calls its MCP tools itself: every answer
 * names submit_command or wait_for_turn, every legal action carries the
 * command's JSON, and after each command the whole board comes again (about
 * 10 KB). Here the harness makes those calls, so the model gets:
 * - at the start of a turn, the full board with a plain list of actions;
 * - after each action, the result plus only what changes within a turn
 *   (step, card in play, units, medals, the next actions).
 * The harness still parses the server's own text (legal.ts).
 */

import { isListField } from './legal.ts';

const TOOL_HINTS = [
  / ?Pick one and send it with submit_command\./g,
  / ?Call wait_for_turn[^.\n]*\./g,
  / ?Look at the board again with get_game_state\./g,
];

const STILL = '\nIt is still your move.\n';

function dropToolHints(text: string): string {
  return TOOL_HINTS.reduce((t, re) => t.replace(re, ''), text);
}

/**
 * The LEGAL ACTIONS without the command JSON:
 *   3. Move Infantry at b4
 *      fields: toSpaceId = one of [c3, c4]
 */
export function plainActions(section: string): string {
  const out: string[] = [];
  for (const line of section.split('\n')) {
    const body = line.trim();
    if (!body.startsWith('command: ')) {
      out.push(line);
      continue;
    }
    const fields: string[] = [];
    for (const bit of body.split(' · ').slice(1)) {
      let m: RegExpMatchArray | null;
      if ((m = bit.match(/^add "([^"]+)" = (.*)$/))) fields.push(`${m[1]} = ${m[2]}`);
      else if ((m = bit.match(/^optional "([^"]+)" ∈ (.*)$/)))
        fields.push(
          `${m[1]} (optional) = ${isListField(m[1]) ? 'list' : 'one'} of ${m[2]}`
        );
      else fields.push(bit);
    }
    if (fields.length) out.push(`   fields: ${fields.join('; ')}`);
  }
  return out.join('\n');
}

function splitActions(game: string): [string, string] {
  const at = game.lastIndexOf('\nLEGAL ACTIONS:');
  return at < 0 ? [game, ''] : [game.slice(0, at), game.slice(at)];
}

/** The full board (start of a turn, or when the model asks to look again). */
export function boardForModel(game: string): string {
  const [board, actions] = splitActions(dropToolHints(game));
  return (
    board.replace(
      /^>>> IT IS YOUR MOVE\. (\d+) legal action\(s\) are listed at the end\.$/m,
      '>>> IT IS YOUR MOVE. Choose one of the $1 LEGAL ACTIONS at the end.'
    ) + (actions ? `\n${plainActions(actions.slice(1))}` : '')
  );
}

/** Only what changes during a turn: the step, card, medals, units and the next actions. */
export function compactBoard(game: string): string {
  const [board, actions] = splitActions(game);
  const lines = board.split('\n');
  const keep = lines.filter((l) =>
    /^(Time left this turn: |You are |Medals: |Pending: |Card in play: |THE GAME IS OVER)/.test(l)
  );
  const units = board.indexOf('\nYOUR UNITS (');
  const terrain = board.indexOf('\nTERRAIN (');
  if (units >= 0)
    keep.push(board.slice(units, terrain > units ? terrain : undefined).trimEnd());
  return (
    keep.join('\n') + (actions ? `\n${plainActions(actions.slice(1))}` : '')
  );
}

/** A submit_command answer: the result, then the compact board while it is still our move. */
export function stepForModel(text: string): string {
  const still = text.indexOf(STILL);
  if (still >= 0)
    return `${text.slice(0, still)}${STILL}\n${compactBoard(text.slice(still + STILL.length).trim())}`;
  const refused = text.indexOf('Nothing changed.\n');
  if (text.startsWith('REFUSED') && refused >= 0) {
    const head = text.slice(0, refused + 'Nothing changed.'.length);
    return `${head}\n\n${compactBoard(text.slice(refused).trim())}`;
  }
  return dropToolHints(text).trim();
}
