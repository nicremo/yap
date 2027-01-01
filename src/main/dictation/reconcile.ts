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
    const sign = /^[^\p{L}\p{N}]*[-−]\d/u.test(symbols) ? '-' : '';
    return sign + core
      .replace(/^(\d{1,2})[.:](\d{2})$/, '$1:$2')
      .replace(/(\d)\.(?=\d{3}(?!\d))/g, '$1')
      .replace(/[\s\u202f'-]/g, '');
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
  for (const [, raw, space] of text.trim().matchAll(/(\d[\d.,]*\s[%€]\S*|\S+)(\s*)/g)) {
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
    // Loose enough for what speech models make of names, tight enough to leave everyday words alone.
    const limit = Math.floor(Math.max(key.length, words.length) * 0.34);
    return Math.abs(key.length - words.length) <= limit && distance(key, words) <= limit;
  });
}

/**
 * The model replaced a misheard word with something else, and the final
 * transcript has yet another version. Either the repair is what polishing the
 * final word would have given (heard "reviven", repaired to "reviewen"), or
 * the repair was a guess and the final words replace it.
 */
function judgeRepair(repaired: Token[], words: Token[], level: EnhancementLevel, terms: string[]): 'keep' | 'replace' | 'conflict' {
  const mine = repaired.map((token) => token.key).join('');
  const heard = words.map((token) => token.key).join('');
  if (/\d/.test(mine + heard)) return level === 'none' || level === 'soft' ? 'replace' : 'conflict';
  // Word by word only: in a longer stretch, one wrong short word hardly counts.
  const single = repaired.length === 1 && words.length === 1 && Math.min(mine.length, heard.length) >= 5;
  const apart = mine && heard ? distance(mine, heard) / Math.max(mine.length, heard.length) : 1;
  if (single && apart <= 0.25) {
    if (terms.some((term) => term.split(/\s+/).map(canonical).join('') === mine)) return 'keep';
    // Capitalised could be a name, and names are not for guessing.
    const name = [...repaired, ...words].some((token) => /^\P{L}*\p{Lu}/u.test(token.raw));
    return name ? 'conflict' : 'keep';
  }
  // Alike, but not enough to call it the same word.
  if (apart <= 0.45) return 'conflict';
  // From medium up the model rephrases freely, and the words around the spot may depend on its version.
  return level === 'none' || level === 'soft' ? 'replace' : 'conflict';
}

/** "hab" and "habe", "flieg" and "fliege": the same word, and the draft already has the written form. */
function sameVerb(drafted: string, final: string): boolean {
  return drafted === `${final}e` && final.length >= 3;
}

/**
 * The model reworded something else in the sentence of a misheard word, maybe
 * because of it: heard "um eine Rechnung bitten", said "eine Rechnung
 * bezahlen". Swapping only the word would leave the "um" behind.
 */
function touchesSentence(d: Token[], rewrite: Change, start: number, end: number): boolean {
  if (rewrite.aStart >= start && rewrite.aEnd <= end) return false;
  const [from, to] = rewrite.aEnd <= start ? [rewrite.aEnd, start] : [end, rewrite.aStart];
  return !d.slice(Math.max(0, from - (rewrite.aEnd > rewrite.aStart ? 1 : 0)), to).some((token) => SENTENCE_END.test(token.raw));
}

/**
 * "tätigen" in the draft, "tweetigen" in the final transcript: one of them is
 * a slip, and polishing would repair it in context. Only for plain words. With
 * nouns and names the small differences are real ones, and the final
 * transcript is right about them.
 */
function doubtful(drafted: string, final: Token): boolean {
  if (!/^\p{Ll}/u.test(final.raw) || /\d/.test(final.key)) return false;
  const length = Math.max(drafted.length, final.key.length);
  return Math.min(drafted.length, final.key.length) >= 6 && distance(drafted, final.key) <= Math.ceil(length * 0.34);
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

/**
 * The same merge for punctuation: where the model left the draft's mark alone,
 * the final transcript's mark counts. Small drafting models like to run
 * sentences together with commas. A mark that is missing in the final
 * transcript is no evidence, the model would have put it there.
 */
function adoptPunctuation(d: Token[], p: SpacedToken[], f: Token[], polishedAt: Map<number, number>, finalAt: Map<number, number>): void {
  const mark = (token: Token) => token.raw.match(/[\p{L}%€]([.,!?;:])$/u)?.[1];
  for (let index = 0; index < d.length; index += 1) {
    const inFinal = finalAt.get(index);
    const inPolished = polishedAt.get(index);
    if (inFinal === undefined || inPolished === undefined) continue;
    if (index === d.length - 1) {
      // A draft that stops mid-sentence likes to trail off.
      const trailing = /(?:\.{3}|…)$/u;
      if (inPolished === p.length - 1 && trailing.test(p[inPolished].raw) && !trailing.test(f[inFinal].raw)) {
        p[inPolished] = { ...p[inPolished], raw: p[inPolished].raw.replace(trailing, mark(f[inFinal]) ?? '.') };
      }
      // How it ends: a statement is not a question because the draft thought so.
      const [last, drafted] = [mark(p[inPolished]), mark(d[index])];
      const heard = mark(f[inFinal]);
      if (inFinal === f.length - 1 && inPolished === p.length - 1 && heard && /[.!?]/.test(heard) && last && last === drafted && last !== heard) {
        p[inPolished] = { ...p[inPolished], raw: p[inPolished].raw.slice(0, -1) + heard };
      }
      continue;
    }
    if (finalAt.get(index + 1) !== inFinal + 1 || polishedAt.get(index + 1) !== inPolished + 1) continue;
    const wanted = mark(f[inFinal]);
    const current = mark(p[inPolished]);
    if (!wanted || !current || wanted === current || current !== mark(d[index]) || p[inPolished].space.includes('\n')) continue;

    const next = f[inFinal + 1].raw;
    const capital = /^\P{L}*\p{Lu}/u.test(next);
    const ends = /[.!?]/.test(wanted);
    if (ends && !capital) continue;
    p[inPolished] = { ...p[inPolished], raw: p[inPolished].raw.slice(0, -1) + wanted };
    const following = p[inPolished + 1];
    if (ends) p[inPolished + 1] = { ...following, raw: capitalise(following.raw) };
    else if (!capital) p[inPolished + 1] = { ...following, raw: following.raw.replace(/\p{L}/u, (letter) => letter.toLowerCase()) };
  }
}

/** "fünf" or "5": unless the model chose, the way the final transcript writes it. */
function adoptNumbers(d: Token[], p: SpacedToken[], f: Token[], polishedAt: Map<number, number>, finalAt: Map<number, number>): void {
  const bare = (token: Token) => token.raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLowerCase();
  for (const [inDraft, inPolished] of polishedAt) {
    const final = f[finalAt.get(inDraft) ?? -1];
    if (!final || !/^\d+$/.test(final.key)) continue;
    const [drafted, written, heard] = [bare(d[inDraft]), bare(p[inPolished]), bare(final)];
    if (written === drafted && heard !== written && (/^\p{L}+$/u.test(written) || /^\p{L}+$/u.test(heard))) {
      p[inPolished] = { ...p[inPolished], raw: p[inPolished].raw.replace(/[\p{L}\p{N}]+/u, heard) };
    }
  }
}

/** "xy" in the draft, "XY" in the final transcript: the bigger model knows acronyms better. */
function adoptAcronyms(p: SpacedToken[], f: Token[], polishedAt: Map<number, number>, finalAt: Map<number, number>): void {
  for (const [inDraft, inPolished] of polishedAt) {
    const word = f[finalAt.get(inDraft) ?? -1]?.raw.match(/^\P{L}*(\p{Lu}{2,})\P{L}*$/u)?.[1];
    if (word && p[inPolished].raw.includes(word.toLowerCase())) {
      p[inPolished] = { ...p[inPolished], raw: p[inPolished].raw.replace(word.toLowerCase(), word) };
    }
  }
}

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
  /** The style has its own rule for writing numbers, and the model followed it. */
  numberRule?: boolean;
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
/** More words than that, and grammar is at stake that only the model can judge. */
const MAX_ADDED = 2;

export function reconcile({ draft, polished, final, level, terms, numberRule = false }: ReconcileInput): ReconcileResult {
  const d = tokenize(draft);
  const p = tokenize(polished);
  const f = tokenize(final);
  if (Math.max(d.length, p.length, f.length) > MAX_TOKENS) return { kind: 'conflict', reason: 'too long' };

  const toFinal = align(d, f);
  const edits = changes(d, f, toFinal);
  const finalAt = new Map(toFinal);
  const toPolished = align(d, p);
  const polishedAt = new Map(toPolished);
  const rewrites = changes(d, p, toPolished);
  adoptAcronyms(p, f, polishedAt, finalAt);
  if (level === 'none' || level === 'soft') {
    adoptPunctuation(d, p, f, polishedAt, finalAt);
    if (!numberRule) adoptNumbers(d, p, f, polishedAt, finalAt);
  }
  if (edits.length === 0) return { kind: 'same', text: p.map((token) => token.raw + token.space).join('').trim() };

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

    let pStart = aStart === 0 ? 0 : polishedAt.get(aStart - 1)! + 1;
    let pEnd = aEnd === d.length ? p.length : polishedAt.get(aEnd)!;
    // Words the model added next to the misheard ones ("Kunde bei der X Bank") stay.
    const heard = joined(d, aStart, aEnd);
    const wordForWord = aEnd > aStart && aEnd - aStart === bEnd - bStart;
    for (let from = pStart; wordForWord && from < pEnd; from += 1) {
      const to = from + (aEnd - aStart);
      if (to <= pEnd && joined(p, from, to) === heard) {
        pStart = from;
        pEnd = to;
        break;
      }
    }
    if (pStart < cursor || pEnd < pStart) return { kind: 'conflict', reason: 'order' };

    const inPolished = joined(p, pStart, pEnd);
    const inFinal = joined(f, bStart, bEnd);
    if (inPolished === inFinal) continue; // The model already wrote what was really said.
    if (aEnd - aStart === 1 && bEnd - bStart === 1 && inPolished === heard && sameVerb(heard, inFinal)) continue;
    if (rewrites.some((rewrite) => touchesSentence(d, rewrite, aStart, aEnd))) return { kind: 'conflict', reason: 'sentence rewritten' };

    const words = f.slice(bStart, bEnd);
    if (words.length > MAX_REGION || aEnd - aStart > MAX_REGION || words.length - (aEnd - aStart) > MAX_ADDED) return { kind: 'conflict', reason: 'long difference' };
    if (inPolished !== heard) {
      // The model stumbled over the misheard words itself and repaired them.
      const repair = judgeRepair(p.slice(pStart, pEnd), words, level, terms);
      if (repair === 'keep') continue;
      if (repair === 'conflict') return { kind: 'conflict', reason: 'both changed' };
    }
    if (level !== 'none' && words.some((word) => CUES.has(word.key) || COLLOQUIAL.has(word.key))) {
      return { kind: 'conflict', reason: 'cue word' };
    }
    if (inPolished === heard && words.length === 1 && aEnd - aStart === 1 && doubtful(heard, words[0])) {
      return { kind: 'conflict', reason: 'doubtful word' };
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
    if (level === 'none' || level === 'soft') {
      // Same rule as adoptPunctuation: a mark the model left alone yields to the final transcript's.
      const drafted = d[aEnd - 1]?.raw.match(TRAILING)?.[0];
      const spoken = words.at(-1)!.raw.match(TRAILING)?.[0];
      if (closing && spoken && closing === drafted && spoken !== closing && /[.!?]/.test(spoken + closing)) {
        if (pEnd !== p.length || bEnd !== f.length) return { kind: 'conflict', reason: 'sentence boundary' };
        if (/^[.!?]$/.test(spoken)) ending = spoken;
      }
    }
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
    // "…rechnung, die ist fällig": the comma in front came with the words.
    const comma = level === 'none' || level === 'soft' ? f[bStart - 1]?.raw.match(/\p{L},$/u) : null;
    if (comma && output.length > 0 && /\p{L}$/u.test(previous) && output.at(-1)!.startsWith(previous)) {
      output[output.length - 1] = `${previous},${p[pStart - 1].space}`;
    }
    const lastSpace = replaced.at(-1)?.space ?? (pEnd < p.length ? ' ' : '');
    words.forEach((word, index) => {
      const last = index === words.length - 1;
      let raw = last ? word.raw.replace(TRAILING, '') + ending : word.raw;
      if (index === 0 && startsSentence && !appended) raw = capitalise(raw);
      output.push(raw + (last ? lastSpace : ' '));
    });
    if (replaced.length === 0 && startsSentence && pEnd < p.length && /^\P{L}*\p{Ll}/u.test(f[bEnd]?.raw ?? '')) {
      // No longer the first word of its sentence.
      p[pEnd] = { ...p[pEnd], raw: p[pEnd].raw.replace(/\p{L}/u, (letter) => letter.toLowerCase()) };
    }
    cursor = pEnd;
  }

  if (taken > Math.max(3, Math.ceil(f.length * 0.15))) return { kind: 'conflict', reason: 'too many differences' };
  for (; cursor < p.length; cursor += 1) output.push(p[cursor].raw + p[cursor].space);
  return { kind: 'merged', text: output.join('').trim() };
}
