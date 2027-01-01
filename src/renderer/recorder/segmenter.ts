import { encodeWav, TARGET_SAMPLE_RATE } from './wav';

const FRAME = TARGET_SAMPLE_RATE / 50; // 20 ms
/** Quiet for this long: probably the end of a phrase, and worth a draft. */
export const PAUSE_MS = 100;
/** A longer pause in a long piece starts a new one, so drafts stay quick to transcribe. */
export const SPLIT_PAUSE_MS = 400;
export const SPLIT_AFTER_MS = 8_000;

export interface Draft {
  segment: number;
  wav: ArrayBuffer | null;
  final: boolean;
}

/**
 * Listens along with a running recording and hands out the audio so far
 * whenever the speaker pauses. Only decides when a draft is worth making: a
 * pause it misses or imagines costs time, never words.
 */
export class DraftSegmenter {
  private samples = new Float32Array(TARGET_SAMPLE_RATE * 10);
  private length = 0;
  private frameStart = 0;
  private noise = 0.01;
  private peak = 0;
  private quietMs = 0;
  /** Speech that no draft covers yet. */
  private unheard = false;
  private spoken = false;
  private segment = 0;
  private finished = false;

  constructor(private readonly onDraft: (draft: Draft) => void) {}

  append(block: Float32Array): void {
    if (this.length + block.length > this.samples.length) {
      const grown = new Float32Array(Math.max(this.samples.length * 2, this.length + block.length));
      grown.set(this.samples.subarray(0, this.length));
      this.samples = grown;
    }
    this.samples.set(block, this.length);
    this.length += block.length;
    while (this.frameStart + FRAME <= this.length) {
      this.frame(this.samples.subarray(this.frameStart, this.frameStart + FRAME));
      this.frameStart += FRAME;
    }
  }

  private frame(samples: Float32Array): void {
    let sum = 0;
    for (let index = 0; index < samples.length; index += 1) sum += samples[index] * samples[index];
    const level = Math.sqrt(sum / samples.length);
    // Drops to the room's noise at once and creeps up slowly; the peak forgets a loud word within seconds.
    this.noise = level < this.noise ? level : Math.min(this.noise * 1.004 + 1e-6, level);
    this.peak = Math.max(level, this.peak * 0.998);

    // Without the cap, someone who talks without a break would pass for noise after a while.
    if (level > Math.max(0.0025, Math.min(this.noise * 2.5, this.peak * 0.25), this.peak * 0.08)) {
      this.quietMs = 0;
      this.unheard = true;
      this.spoken = true;
      return;
    }
    this.quietMs += 20;
    if (!this.spoken) return;
    if (this.unheard && this.quietMs >= PAUSE_MS) {
      this.emit(false);
    } else if (this.quietMs >= SPLIT_PAUSE_MS && this.length >= (SPLIT_AFTER_MS / 1000) * TARGET_SAMPLE_RATE) {
      this.split();
    }
  }

  private emit(final: boolean): void {
    this.unheard = false;
    this.onDraft({ segment: this.segment, wav: encodeWav(this.samples.subarray(0, this.length)), final });
  }

  /** Everything up to here has been drafted. Keeps half the pause as a lead-in for the next piece. */
  private split(): void {
    const from = Math.max(0, this.frameStart - (SPLIT_PAUSE_MS / 2000) * TARGET_SAMPLE_RATE);
    this.samples.copyWithin(0, from, this.length);
    this.length -= from;
    this.frameStart -= from;
    this.segment += 1;
    this.spoken = false;
  }

  /** The speaker is quiet right now, so the last word is already complete. */
  get quiet(): boolean {
    return this.quietMs >= 40;
  }

  /** finish() ran and nothing was said after it. */
  get complete(): boolean {
    return this.finished && !this.unheard;
  }

  finish(): void {
    this.finished = true;
    if (this.unheard) this.emit(true);
    else this.onDraft({ segment: this.segment, wav: null, final: true });
  }
}
