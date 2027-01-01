import { describe, expect, it } from 'vitest';

import { DraftSegmenter, type Draft } from '../../src/renderer/recorder/segmenter';

const RATE = 16_000;

/** A tone stands in for speech, faint noise for the room. */
function setup() {
  const drafts: Draft[] = [];
  const segmenter = new DraftSegmenter((draft) => drafts.push(draft));
  const feed = (ms: number, amplitude: number) => {
    for (let sent = 0; sent < (ms * RATE) / 1000; sent += 320) {
      segmenter.append(Float32Array.from({ length: 320 }, (_, index) => amplitude * Math.sin(index / 3) + 0.0005 * Math.sin(index * 7)));
    }
  };
  return { drafts, segmenter, speak: (ms: number) => feed(ms, 0.1), rest: (ms: number) => feed(ms, 0) };
}

const seconds = (draft: Draft) => ((draft.wav?.byteLength ?? 44) - 44) / 2 / RATE;

describe('DraftSegmenter', () => {
  it('drafts once per pause and not before anybody spoke', () => {
    const { drafts, speak, rest } = setup();
    rest(1_000);
    expect(drafts).toHaveLength(0);
    speak(1_000);
    rest(300);
    expect(drafts).toHaveLength(1);
    speak(500);
    rest(60);
    expect(drafts).toHaveLength(1);
    rest(60);
    expect(drafts).toHaveLength(2);
    expect(seconds(drafts[1])).toBeGreaterThan(seconds(drafts[0]));
  });

  it('hands out everything when the key goes up in the middle of a word', () => {
    const { drafts, segmenter, speak } = setup();
    speak(1_000);
    expect(segmenter.quiet).toBe(false);
    segmenter.finish();
    expect(drafts).toMatchObject([{ final: true, segment: 0 }]);
    expect(seconds(drafts[0])).toBeCloseTo(1, 1);
  });

  it('does not repeat audio that was already drafted', () => {
    const { drafts, segmenter, speak, rest } = setup();
    speak(800);
    rest(200);
    segmenter.finish();
    expect(drafts.at(-1)).toEqual({ segment: 0, wav: null, final: true });
    expect(segmenter.complete).toBe(true);
  });

  it('notices a word that arrives after the release', () => {
    const { segmenter, speak, rest } = setup();
    speak(800);
    rest(200);
    segmenter.finish();
    speak(60);
    expect(segmenter.complete).toBe(false);
  });

  it('splits long recordings at a longer pause, after that part was drafted', () => {
    const { drafts, segmenter, speak, rest } = setup();
    speak(9_000);
    rest(500);
    speak(1_000);
    segmenter.finish();
    expect(drafts.map((draft) => draft.segment)).toEqual([0, 1]);
    expect(seconds(drafts[1])).toBeLessThan(1.6);
  });
});
