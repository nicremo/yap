import { describe, expect, it, vi } from 'vitest';

import type { ResolvedStyle } from '../../src/main/app-rules';
import type { PolishOutcome } from '../../src/main/dictation/pipeline';
import { HEDGE_AFTER_MS, isDraftAudio, MAX_EARLY_REQUESTS, PolishAhead } from '../../src/main/dictation/polish-ahead';

const STYLE: ResolvedStyle = { styleMode: 'conversation', enhancementLevel: 'none', polish: true };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const tidy = (text: string) => `${text[0].toUpperCase()}${text.slice(1)}.`;

/** Clips are their own transcript, and the "model" capitalises and adds a full stop. */
function setup(overrides: { polish?: (text: string, signal: AbortSignal) => Promise<PolishOutcome>; style?: () => ResolvedStyle; wanted?: () => boolean; transcribe?: (text: string) => Promise<string> } = {}) {
  const sent: string[] = [];
  const signals: AbortSignal[] = [];
  const lanes: number[] = [];
  const ahead = new PolishAhead({
    transcribe: async (wav) => {
      const text = new TextDecoder().decode(wav);
      return overrides.transcribe ? overrides.transcribe(text) : text;
    },
    wanted: () => overrides.wanted?.() ?? true,
    correct: (text) => text.replace(/jilmaz/g, 'Yilmaz'),
    polish: async (text, _style, signal, lane) => {
      lanes.push(lane);
      sent.push(text);
      signals.push(signal);
      return overrides.polish ? overrides.polish(text, signal) : { text: tidy(text), durationMs: 1 };
    },
    currentStyle: async () => overrides.style?.() ?? STYLE,
    terms: ['Yilmaz'],
  });
  const say = async (text: string | null, { segment = 0, final = false } = {}) => {
    ahead.add({ sessionId: 1, segment, wav: text === null ? null : bytes(text), final });
    await settle();
  };
  return { ahead, sent, signals, lanes, say };
}

describe('isDraftAudio', () => {
  const audio = { sessionId: 1, segment: 0, wav: new ArrayBuffer(4), final: false };

  it('only lets through what the recorder sends', () => {
    expect(isDraftAudio(audio)).toBe(true);
    expect(isDraftAudio({ ...audio, wav: null, final: true })).toBe(true);
    for (const segment of [-1, 0.5, 2 ** 31, '0', undefined]) expect(isDraftAudio({ ...audio, segment })).toBe(false);
    expect(isDraftAudio({ ...audio, wav: 'RIFF' })).toBe(false);
    expect(isDraftAudio(null)).toBe(false);
  });
});

describe('PolishAhead', () => {
  it('has the polish ready when the final transcript arrives', async () => {
    const { ahead, sent, say } = setup();
    await say('wir sehen uns morgen');
    await say(null, { final: true });
    const result = await ahead.finish('Wir sehen uns morgen', STYLE);
    expect(result).toMatchObject({ text: 'Wir sehen uns morgen.', ahead: 'same', requests: 1 });
    expect(sent).toEqual(['wir sehen uns morgen']);
  });

  it('lets the final transcript correct a misheard word and calls off the second request', async () => {
    const { ahead, signals, say } = setup();
    await say('wir sehen uns montag', { final: true });
    const result = await ahead.finish('Wir sehen uns Mittwoch', STYLE);
    expect(result).toMatchObject({ text: 'Wir sehen uns Mittwoch.', ahead: 'merged' });
    expect(signals.at(-1)?.aborted).toBe(true);
  });

  it('polishes the final transcript itself when the draft was something else', async () => {
    const { ahead, say } = setup();
    await say('ganz andere worte als gesagt', { final: true });
    const result = await ahead.finish('das hier wurde wirklich diktiert heute', STYLE);
    expect(result).toMatchObject({ text: 'Das hier wurde wirklich diktiert heute.', ahead: 'repolished' });
  });

  it('polishes the final transcript when there was no draft at all', async () => {
    const { ahead } = setup();
    expect(await ahead.finish('kurzer satz', STYLE)).toMatchObject({ text: 'Kurzer satz.', ahead: 'missed' });
  });

  it('starts over when the focus moved to an app with another rule', async () => {
    const { ahead, sent, say } = setup();
    await say('wir sehen uns', { final: true });
    const result = await ahead.finish('wir sehen uns', { ...STYLE, styleMode: 'vibe-coding' });
    expect(result.ahead).toBe('missed');
    expect(sent).toHaveLength(2);
  });

  it('sends nothing ahead while an app is in front whose rule is off', async () => {
    const { sent, say } = setup({ style: () => ({ ...STYLE, polish: false }) });
    await say('geheim', { final: true });
    expect(sent).toEqual([]);
  });

  it('asks for the app rule after drafting, not before', async () => {
    let style = STYLE;
    let drafted!: (text: string) => void;
    const { sent, say } = setup({ style: () => style, transcribe: () => new Promise((resolve) => (drafted = resolve)) });
    await say('geheim');
    style = { ...STYLE, polish: false };
    drafted('geheim');
    await settle();
    expect(sent).toEqual([]);
  });

  it('sends nothing more once the user changed the settings', async () => {
    let wanted = true;
    const { ahead, sent, say } = setup({ wanted: () => wanted });
    await say('eins');
    wanted = false;
    await say('eins zwei', { final: true });
    expect(sent).toEqual(['eins']);
    await expect(ahead.finish('eins zwei', STYLE)).rejects.toThrow();
    expect(sent).toEqual(['eins']);
  });

  it('does not repeat a failed request before the release', async () => {
    const { ahead, lanes, say } = setup({ polish: async (text) => ({ text, durationMs: 1, notice: 'offline' }) });
    await say('wir sehen uns');
    expect(lanes).toEqual([0]);
    await say(null, { final: true });
    expect(lanes).toEqual([0, 1]);
    ahead.dispose();
  });

  it('never passes an unpolished draft off as polished', async () => {
    let calls = 0;
    const { ahead, say } = setup({
      polish: async (text) => (++calls <= 2 ? { text, durationMs: 1, notice: 'timed out' } : { text: tidy(text), durationMs: 1 }),
    });
    await say('wir sehen uns', { final: true });
    expect(await ahead.finish('wir sehen uns', STYLE)).toMatchObject({ text: 'Wir sehen uns.', ahead: 'repolished' });
  });

  it('overtakes a slow request with a second one', async () => {
    let calls = 0;
    const { ahead, lanes, say } = setup({
      polish: (text) => (++calls === 1 ? new Promise(() => undefined) : Promise.resolve({ text: tidy(text), durationMs: 1 })),
    });
    await say('wir sehen uns', { final: true });
    const startedAt = Date.now();
    expect(await ahead.finish('wir sehen uns', STYLE)).toMatchObject({ text: 'Wir sehen uns.', ahead: 'same', requests: 2 });
    expect(lanes).toEqual([0, 1]);
    expect(Date.now() - startedAt).toBeLessThan(HEDGE_AFTER_MS + 100);
  });

  it('sends no second request while the user is still speaking', async () => {
    const { ahead, sent, say } = setup({ polish: () => new Promise(() => undefined) });
    await say('wir sehen uns');
    await new Promise((resolve) => setTimeout(resolve, HEDGE_AFTER_MS + 50));
    expect(sent).toHaveLength(1);
    await say(null, { final: true });
    expect(sent).toHaveLength(2);
    ahead.dispose();
  });

  it('hands back the transcript with a notice when every attempt failed', async () => {
    const { ahead, say } = setup({ polish: async (text) => ({ text, durationMs: 1, notice: 'offline' }) });
    await say('wir sehen uns', { final: true });
    expect(await ahead.finish('Wir sehen uns', STYLE)).toMatchObject({ text: 'Wir sehen uns', notice: 'offline', ahead: 'repolished' });
  });

  it('takes the fresh polish when it is faster than a stuck draft', async () => {
    let calls = 0;
    const { ahead, say } = setup({
      polish: (text) => (++calls === 1 ? new Promise(() => undefined) : Promise.resolve({ text: tidy(text), durationMs: 1 })),
    });
    await say('wir sehen uns norgen', { final: true });
    expect(await ahead.finish('wir sehen uns morgen', STYLE)).toMatchObject({ text: 'Wir sehen uns morgen.', ahead: 'repolished' });
  });

  it('joins the pieces of a long recording and applies corrections', async () => {
    const { ahead, sent, say } = setup();
    await say('erst frau jilmaz', { segment: 0 });
    await say('dann der rest', { segment: 1, final: true });
    expect(sent.at(-1)).toBe('erst frau Yilmaz dann der rest');
    expect((await ahead.finish('Erst Frau Yilmaz dann der Rest', STYLE)).ahead).toBe('same');
  });

  it('caps what a dictation with many pauses can spend before the release', async () => {
    const { sent, say } = setup();
    for (let index = 1; index <= 12; index += 1) await say(Array.from({ length: index }, () => 'wort').join(' '));
    expect(sent).toHaveLength(MAX_EARLY_REQUESTS);
    await say(null, { final: true });
    expect(sent).toHaveLength(MAX_EARLY_REQUESTS + 1);
    expect(sent.at(-1)?.split(' ')).toHaveLength(12);
  });

  it('calls off an outdated request, and everything on cancel', async () => {
    const never = vi.fn((_text: string, _signal: AbortSignal) => new Promise<PolishOutcome>(() => undefined));
    const { ahead, signals, say } = setup({ polish: never });
    await say('eins');
    await say('eins zwei');
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    ahead.dispose();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });
});
