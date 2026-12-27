/**
 * Tool calls a model wrote as text instead of sending them as real tool calls.
 *
 * Small models (Gemma especially) sometimes print their native call syntax,
 * which the model server failed to turn into a tool call:
 *
 *   <|tool_call>call:play_action{action:5,fields:{},why:<|"|>Attack now<|"|>}<tool_call|>
 *
 * Also accepted: the same with JSON arguments, `play_action({...})`, and
 * unquoted keys or values.
 */

export interface TextCall {
  name: string;
  args: Record<string, unknown>;
  /** The answer with the call removed (the model's own words, if any). */
  rest: string;
}

const GEMMA_QUOTE = '<|"|>';

export function parseTextCall(text: string, names: string[]): TextCall | null {
  if (!text) return null;
  const re = new RegExp(`\\b(${names.join('|')})\\s*\\(?\\s*\\{`, 'g');
  for (const m of text.matchAll(re)) {
    const open = m.index + m[0].length - 1;
    const parsed = readObject(text, open);
    if (!parsed) continue;
    let end = parsed.end;
    const after = text.slice(end).match(/^\s*\)?(?:\s*<tool_call\|>)?/);
    if (after) end += after[0].length;
    let start = m.index;
    const before = text.slice(0, start).match(/(?:<\|tool_call>\s*)?(?:call:)?$/);
    if (before) start -= before[0].length;
    const rest = (text.slice(0, start) + text.slice(end)).trim();
    return { name: m[1], args: parsed.value, rest };
  }
  return null;
}

/** Reads a relaxed object literal starting at text[open] === '{'. */
function readObject(
  text: string,
  open: number
): { value: Record<string, unknown>; end: number } | null {
  let out = '';
  let depth = 0;
  let i = open;
  while (i < text.length) {
    if (text.startsWith(GEMMA_QUOTE, i)) {
      const close = text.indexOf(GEMMA_QUOTE, i + GEMMA_QUOTE.length);
      if (close < 0) return null;
      out += JSON.stringify(text.slice(i + GEMMA_QUOTE.length, close));
      i = close + GEMMA_QUOTE.length;
      continue;
    }
    const c = text[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      let s = '';
      while (j < text.length && text[j] !== c) {
        if (text[j] === '\\' && j + 1 < text.length) {
          s += text[j] + text[j + 1];
          j += 2;
        } else s += text[j++];
      }
      if (j >= text.length) return null;
      try {
        out += JSON.stringify(c === '"' ? JSON.parse(`"${s}"`) : s);
      } catch {
        out += JSON.stringify(s);
      }
      i = j + 1;
      continue;
    }
    if (c === '{' || c === '[') depth++;
    if (c === '}' || c === ']') depth--;
    if (/[A-Za-z_$]/.test(c)) {
      const word = text.slice(i).match(/^[A-Za-z_$][\w$-]*/)![0];
      out +=
        /^(true|false|null)$/.test(word) && text[i + word.length] !== ':'
          ? word
          : JSON.stringify(word);
      i += word.length;
      continue;
    }
    out += c;
    i++;
    if (depth === 0) {
      try {
        const v = JSON.parse(out.replace(/,\s*([}\]])/g, '$1'));
        return v && typeof v === 'object' && !Array.isArray(v)
          ? { value: v, end: i }
          : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}
