import type { ParsedAction } from '../src/legal.ts';

/** A short, neutral reason for the move (the set teaches the call, not the tactics). */
export function reasonFor(a: ParsedAction, fields: Record<string, unknown>): string {
  const kind = String(a.command.kind ?? '');
  const where = a.label.replace(/^(Move|Battle with|Retreat|Recover figures:) /, '').replace(/ again.*$/, '');
  // A missing value means the game renamed a field: stop, or "undefined" ends
  // up in the training set
  const v = (k: string) => {
    if (fields[k] === undefined) throw new Error(`${a.label}: no value for "${k}"`);
    return Array.isArray(fields[k]) ? (fields[k] as string[]).join(', ') : String(fields[k]);
  };
  switch (kind) {
    case 'PlayCard':
      return `Plays ${a.label.replace(/^Play /, '')}, the card my plan uses.`;
    case 'OrderUnit':
      return `Orders ${v('unitId')}, one of the units in my plan.`;
    case 'FinishOrders':
      return 'The units I want are ordered; on to the moves.';
    case 'MoveUnit':
      return `Moves the ${where} to ${v('toSpaceId')}.`;
    case 'FinishMoves':
      return 'Moves are done; on to the battles.';
    case 'Attack':
      return `The ${where} battles the enemy at ${v('defenderSpaceId')}.`;
    case 'EndTurn':
      return 'Nothing left to do this turn.';
    case 'Retreat':
      return `Retreats the ${where} to ${v('spaceId')}.`;
    case 'KeepCard':
      return `Keeps ${v('cardId')}.`;
    case 'TakeGround':
      return 'Decides whether to take the ground just cleared.';
    default:
      return `${a.label}.`;
  }
}
