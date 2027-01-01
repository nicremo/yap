import type { EnhancementLevel } from '../../shared/types';

/* Polishing ahead works on a draft transcript, because the final one does not
   exist yet. This module carries the polish over to the final transcript:

     draft D ──polish──▶ P        final transcript F
     where F says the same as D, P is the polish of F
     where F differs from D, F's words win

   It is a three-way merge on words, and it is deliberately timid. Whenever the
   two edits touch the same spot, or a rule would have had a say in a word the
   model never saw, it gives up and the caller polishes F the ordinary way. */

export type ReconcileResult =
  | { kind: 'same' | 'merged'; text: string }
  | { kind: 'conflict'; reason: string };

const UNITS: Record<string, number> = {
  null: 0, zwei: 2, drei: 3, vier: 4, fünf: 5, sechs: 6, sieben: 7, acht: 8, neun: 9, zehn: 10, elf: 11, zwölf: 12,
  sechzehn: 16, siebzehn: 17, zwanzig: 20, dreißig: 30, vierzig: 40, fünfzig: 50, sechzig: 60, siebzig: 70, achtzig: 80, neunzig: 90,
};

/** German number words as speech models write them, up to 999 999. "ein" stays a word: it is mostly the article. */
export function parseNumberWord(word: string): number | null {
  const parse = (part: string): number | null => {
    if (part in UNITS) return UNITS[part];
    if (part === 'ein' || part === 'eins') return 1;
    const thousand = part.indexOf('tausend');
    if (thousand >= 0) {
      const head = thousand === 0 ? 1 : parse(part.slice(0, thousand));
      const tail = part.slice(thousand + 7);
      const rest = tail === '' ? 0 : parse(tail);
      return head === null || rest === null || head > 999 ? null : head * 1000 + rest;
    }
    const hundred = part.indexOf('hundert');
    if (hundred >= 0) {
      const head = hundred === 0 ? 1 : parse(part.slice(0, hundred));
      const tail = part.slice(hundred + 7);
      const rest = tail === '' ? 0 : parse(tail);
      return head === null || rest === null || head > 9 || rest > 99 ? null : head * 100 + rest;
    }
    if (part.endsWith('zehn')) {
      const head = parse(part.slice(0, -4));
      return head !== null && head >= 3 && head <= 9 ? 10 + head : null;
    }
    const and = part.indexOf('und');
    if (and > 0) {
      const unit = parse(part.slice(0, and));
      const ten = UNITS[part.slice(and + 3)];
      return unit !== null && unit >= 1 && unit <= 9 && ten !== undefined && ten >= 20 && ten % 10 === 0 ? ten + unit : null;
    }
    return null;
  };
  return word === 'ein' ? null : parse(word);
}

const ALIASES: Record<string, string> = { dr: 'doktor', '&': 'und', '€': 'euro', '%': 'prozent', okay: 'ok', nr: 'nummer' };

/** What a word says, without how it is written: case, punctuation, hyphens, digits or number words. */
export function canonical(token: string): string {
  const lower = token.toLowerCase().normalize('NFC');
  const symbols = lower.replace(/%/g, 'prozent').replace(/€/g, 'euro');
  if (ALIASES[lower]) return ALIASES[lower];
  const core = symbols.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  if (ALIASES[core]) return ALIASES[core];
  if (/^\d/.test(core)) {
    return core
      .replace(/^(\d{1,2})[.:](\d{2})$/, '$1:$2')
      .replace(/(\d)\.(?=\d{3}(?!\d))/g, '$1')
      .replace(/[\u00a0\u202f'-]/g, '');
  }
  const number = parseNumberWord(core);
  if (number !== null) return String(number);
  return core.replace(/ß/g, 'ss').replace(/[^\p{L}\p{N}]/gu, '');
}

interface Token {
  raw: string;
  key: string;
}

/** Whitespace is kept with the word before it, so lists and paragraphs survive a merge. */
interface SpacedToken extends Token {
  space: string;
}

function tokenize(text: string): SpacedToken[] {
  const tokens: SpacedToken[] = [];
  for (const [, raw, space] of text.trim().matchAll(/(\S+)(\s*)/g)) {
    const key = canonical(raw);
    // A lone dash or bullet says nothing; glue it to the whitespace of the word before.
    if (key === '' && tokens.length > 0) tokens[tokens.length - 1].space += raw + space;
    else if (key === '') tokens.push({ raw, key: '', space });
    else tokens.push({ raw, key, space });
  }
  return tokens;
}

interface Change {
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
}

/** Longest common subsequence over the words; returns the matches as index pairs. */
function align(a: Token[], b: Token[]): Array<[number, number]> {
  const width = b.length + 1;
  const table = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i].key === b[j].key
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const matches: Array<[number, number]> = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i].key === b[j].key) matches.push([i++, j++]);
    else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i += 1;
    else j += 1;
  }
  return matches;
}

const joined = (tokens: Token[], start: number, end: number) =>
  tokens
    .slice(start, end)
    .map((token) => token.key)
    .join('');

/** Where the texts say different things. Spelling variants such as "Pull-Request" and "Pull Request" do not count. */
function changes(a: Token[], b: Token[], matches: Array<[number, number]>): Change[] {
  const found: Change[] = [];
  let i = 0;
  let j = 0;
  for (const [x, y] of [...matches, [a.length, b.length] as [number, number]]) {
    if ((x > i || y > j) && joined(a, i, x) !== joined(b, j, y)) found.push({ aStart: i, aEnd: x, bStart: j, bEnd: y });
    i = x + 1;
    j = y + 1;
  }
  return found;
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

/** The dictionary could apply to these words: they resemble a term without being spelled like it. */
function resemblesTerm(words: string, terms: string[]): boolean {
  if (!words) return false;
  return terms.some((term) => {
    const key = term.split(/\s+/).map(canonical).join('');
    if (!key || key === words) return false;
    const limit = Math.max(key.length, words.length) <= 4 ? 1 : Math.ceil(Math.max(key.length, words.length) * 0.4);
    return Math.abs(key.length - words.length) <= limit && distance(key, words) <= limit;
  });
}

/* Words that polishing removes or acts on. If one is new in the final text, the model has to see it. */
const CUES = new Set([
  'äh', 'ähm', 'öh', 'hm', 'hmm', 'mhm', 'um', 'uh', 'nee', 'nein', 'warte', 'quatsch', 'sorry', 'korrektur', 'beziehungsweise',
  'vielmehr', 'sondern', 'erstens', 'zweitens', 'drittens', 'actually', 'wait', 'no',
]);

/** Spoken forms that every level above "none" may turn into written ones. */
const COLLOQUIAL = new Set(['ne', 'nen', 'nem', 'ner', 'hab', 'is', 'nich', 'grad', 'gonna', 'wanna', 'kinda']);

const TRAILING = /[.,!?;:…]+["“”»)]*$/u;
const SENTENCE_END = /[.!?…:]["“”»)]*$/u;
const capitalise = (word: string) => word.replace(/^(\P{L}*)(\p{L})/u, (_all, lead: string, letter: string) => lead + letter.toUpperCase());

export interface ReconcileInput {
  /** The draft the model polished. */
  draft: string;
  /** What the model made of it. */
  polished: string;
  /** The transcript that counts. */
  final: string;
  level: EnhancementLevel;
  /** Dictionary words and correction targets. */
  terms: string[];
}

/** Whether the final transcript says exactly what the draft said. */
export function saysTheSame(draft: string, final: string): boolean {
  const a = tokenize(draft);
  const b = tokenize(final);
  return changes(a, b, align(a, b)).length === 0;
}

const MAX_TOKENS = 1_500;
/** Longest stretch of words taken over unseen by the model. */
const MAX_REGION = 3;

export function reconcile({ draft, polished, final, level, terms }: ReconcileInput): ReconcileResult {
  const d = tokenize(draft);
  const p = tokenize(polished);
  const f = tokenize(final);
  if (Math.max(d.length, p.length, f.length) > MAX_TOKENS) return { kind: 'conflict', reason: 'too long' };

  const toFinal = align(d, f);
  const edits = changes(d, f, toFinal);
  if (edits.length === 0) return { kind: 'same', text: polished };

  const finalAt = new Map(toFinal);
  const polishedAt = new Map(align(d, p));
  const output: string[] = [];
  let cursor = 0;
  let taken = 0;

  for (const edit of edits) {
    let { aStart, aEnd, bStart, bEnd } = edit;
    // Widen the spot until both neighbours are words that the polish left alone.
    let widened = 0;
    while (aStart > 0 && !(polishedAt.has(aStart - 1) && finalAt.get(aStart - 1) === bStart - 1)) {
      if (!finalAt.has(aStart - 1) || finalAt.get(aStart - 1) !== bStart - 1 || ++widened > 2) return { kind: 'conflict', reason: 'no anchor before' };
      aStart -= 1;
      bStart -= 1;
    }
    while (aEnd < d.length && !(polishedAt.has(aEnd) && finalAt.get(aEnd) === bEnd)) {
      if (!finalAt.has(aEnd) || finalAt.get(aEnd) !== bEnd || ++widened > 2) return { kind: 'conflict', reason: 'no anchor after' };
      aEnd += 1;
      bEnd += 1;
    }

    const pStart = aStart === 0 ? 0 : polishedAt.get(aStart - 1)! + 1;
    const pEnd = aEnd === d.length ? p.length : polishedAt.get(aEnd)!;
    if (pStart < cursor || pEnd < pStart) return { kind: 'conflict', reason: 'order' };

    const inPolished = joined(p, pStart, pEnd);
    const inFinal = joined(f, bStart, bEnd);
    if (inPolished === inFinal) continue; // The model already wrote what was really said.
    if (inPolished !== joined(d, aStart, aEnd)) return { kind: 'conflict', reason: 'both changed' };

    const words = f.slice(bStart, bEnd);
    if (words.length > MAX_REGION || aEnd - aStart > MAX_REGION) return { kind: 'conflict', reason: 'long difference' };
    if (level !== 'none' && words.some((word) => CUES.has(word.key) || COLLOQUIAL.has(word.key))) {
      return { kind: 'conflict', reason: 'cue word' };
    }
    if (words.slice(0, -1).some((word) => SENTENCE_END.test(word.raw))) return { kind: 'conflict', reason: 'sentence boundary' };
    if (words.some((word) => resemblesTerm(word.key, terms)) || resemblesTerm(inFinal, terms)) {
      return { kind: 'conflict', reason: 'dictionary' };
    }
    taken += Math.max(words.length, aEnd - aStart);

    for (; cursor < pStart; cursor += 1) output.push(p[cursor].raw + p[cursor].space);

    const previous = pStart > 0 ? p[pStart - 1].raw : '';
    const startsSentence = pStart === 0 || SENTENCE_END.test(previous) || /\n/.test(p[pStart - 1].space);
    const replaced = p.slice(pStart, pEnd);
    const closing = replaced.at(-1)?.raw.match(TRAILING)?.[0] ?? '';

    if (words.length === 0) {
      // The draft heard something that was not said.
      if (closing && output.length > 0 && !TRAILING.test(previous)) {
        output[output.length - 1] = previous + closing + (replaced.at(-1)?.space ?? '');
      }
      if (startsSentence && pEnd < p.length) p[pEnd] = { ...p[pEnd], raw: capitalise(p[pEnd].raw) };
      cursor = pEnd;
      continue;
    }

    const startsInFinal = bStart === 0 || SENTENCE_END.test(f[bStart - 1].raw);
    if (startsInFinal && !startsSentence && /^\P{L}*\p{Lu}/u.test(words[0].raw)) {
      // Capital because of the sentence or because it is a noun? Only the model can tell.
      return { kind: 'conflict', reason: 'sentence boundary' };
    }

    const appended = replaced.length === 0 && pStart > 0 && pStart === p.length;
    let ending = closing;
    if (replaced.length === 0) {
      // Words the draft missed. At the very end they belong before the full stop.
      const open = previous.match(TRAILING)?.[0] ?? '';
      if (appended) {
        ending = open;
        output[output.length - 1] = previous.slice(0, previous.length - open.length) + ' ';
      } else if (SENTENCE_END.test(previous)) {
        return { kind: 'conflict', reason: 'sentence boundary' };
      }
    }
    const lastSpace = replaced.at(-1)?.space ?? (pEnd < p.length ? ' ' : '');
    words.forEach((word, index) => {
      const last = index === words.length - 1;
      let raw = last ? word.raw.replace(TRAILING, '') + ending : word.raw;
      if (index === 0 && startsSentence && !appended) raw = capitalise(raw);
      output.push(raw + (last ? lastSpace : ' '));
    });
    cursor = pEnd;
  }

  if (taken > Math.max(2, Math.ceil(f.length * 0.12))) return { kind: 'conflict', reason: 'too many differences' };
  for (; cursor < p.length; cursor += 1) output.push(p[cursor].raw + p[cursor].space);
  return { kind: 'merged', text: output.join('').trim() };
}
