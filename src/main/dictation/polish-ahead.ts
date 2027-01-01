import type { DraftAudio } from '../../shared/types';
import type { ResolvedStyle } from '../app-rules';
import type { PolishOutcome } from './pipeline';
import { reconcile, saysTheSame } from './reconcile';

/* Polishing used to wait for the final transcript. Nearly all of the text is
   known long before that: the local model drafts it while the user speaks, and
   the polish of that draft overlaps with the final transcription.

   Nothing unpolished slips through. The final transcript decides every word;
   if the draft's polish cannot be carried over to it, it is polished itself. */

export interface PolishAheadDeps {
  /** Runs on this computer. The audio never goes anywhere for a draft. */
  transcribe(wav: Uint8Array): Promise<string>;
  /** Dictionary corrections, as the final transcript gets them. */
  correct(text: string): string;
  polish(text: string, style: ResolvedStyle, signal: AbortSignal, lane: 0 | 1): Promise<PolishOutcome>;
  /** The style for the app in front right now. */
  currentStyle(): Promise<ResolvedStyle>;
  terms: string[];
}

export type AheadResult = 'same' | 'merged' | 'repolished' | 'missed';

export interface AheadOutcome extends PolishOutcome {
  ahead: AheadResult;
  /** Polishing requests spent on this dictation. */
  requests: number;
  reason?: string;
}

interface Job {
  draft: string;
  styleKey: string;
  outcome: Promise<PolishOutcome | null>;
  controller: AbortController;
}

/** Requests before the key is up. After that, drafts wait for the release. */
export const MAX_EARLY_REQUESTS = 5;
/** Early polishing of long texts is mostly thrown away, and the longer transcription leaves time after the release. */
export const MAX_EARLY_CHARS = 450;
/**
 * Two out of three answers are there by now. The rest mostly sit in a queue or
 * behind a lost packet, and a second request on another connection overtakes
 * them. Only once the key is up: before that, nobody is waiting.
 */
export const HEDGE_AFTER_MS = 450;
/** A draft that is still not there this long after the final transcript is not worth waiting for. */
const DRAFT_GRACE_MS = 40;

/** The transcript came back as it was: too slow, refused or cut off. */
class Unpolished extends Error {
  constructor(readonly outcome: PolishOutcome) {
    super(outcome.notice);
  }
}

const styleKey = (style: ResolvedStyle) => `${style.styleMode}/${style.enhancementLevel}/${style.polish}`;
const settled = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class PolishAhead {
  private readonly pieces: string[] = [];
  /** Newest audio per piece that the local model has not seen yet. */
  private readonly queue = new Map<number, ArrayBuffer>();
  private job: Job | null = null;
  private working: Promise<void> | null = null;
  private requests = 0;
  private released = false;
  private release!: () => void;
  private readonly whenReleased = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  private closed = false;

  constructor(private readonly deps: PolishAheadDeps) {}

  /** A newer draft of a piece replaces one that is still waiting for the local model. */
  add(audio: DraftAudio): void {
    if (this.closed) return;
    if (audio.wav) this.queue.set(audio.segment, audio.wav);
    if (audio.final) this.markReleased();
    this.working ??= this.work().finally(() => {
      this.working = null;
    });
  }

  private markReleased(): void {
    this.released = true;
    this.release();
  }

  private async work(): Promise<void> {
    try {
      for (let released: boolean | null = null; released !== this.released || this.queue.size > 0; ) {
        released = this.released;
        const style = this.deps.currentStyle();
        style.catch(() => undefined);
        while (this.queue.size > 0) {
          const segment = Math.min(...this.queue.keys());
          const wav = this.queue.get(segment)!;
          this.queue.delete(segment);
          this.pieces[segment] = (await this.deps.transcribe(new Uint8Array(wav))).trim();
          if (this.closed) return;
        }
        const text = this.deps.correct(this.pieces.filter(Boolean).join(' '));
        if (!text) continue;
        if (!this.released && (this.requests >= MAX_EARLY_REQUESTS || text.length > MAX_EARLY_CHARS)) continue;
        this.start(text, await style);
      }
    } catch (error) {
      console.warn('[yap] draft failed:', error instanceof Error ? error.message : error);
    }
  }

  private start(text: string, style: ResolvedStyle): void {
    if (this.closed || !style.polish) return;
    const key = styleKey(style);
    if (this.job?.draft === text && this.job.styleKey === key) return;
    this.job?.controller.abort();
    const controller = new AbortController();
    this.job = {
      draft: text,
      styleKey: key,
      controller,
      outcome: this.polishHedged(text, style, controller).catch(() => null),
    };
  }

  /** One request, and a second one when the first is slow. Takes the first answer that is a real polish. */
  private async polishHedged(text: string, style: ResolvedStyle, controller: AbortController): Promise<PolishOutcome> {
    const request = async (lane: 0 | 1): Promise<PolishOutcome> => {
      this.requests += 1;
      const outcome = await this.deps.polish(text, style, controller.signal, lane);
      if (outcome.notice) throw new Unpolished(outcome);
      return outcome;
    };
    const first = request(0);
    first.catch(() => undefined);
    const slow = Symbol('slow');
    const winner = await Promise.race([first.catch(() => slow), Promise.all([settled(HEDGE_AFTER_MS), this.whenReleased]).then(() => slow)]);
    if (typeof winner !== 'symbol') return winner;
    if (controller.signal.aborted) return first;
    try {
      return await Promise.any([first, request(1)]);
    } catch (error) {
      const failed = (error as AggregateError).errors.find((reason) => reason instanceof Unpolished) as Unpolished | undefined;
      if (failed) return failed.outcome;
      throw error;
    }
  }

  /** The polished final transcript. Falls back to polishing it from scratch, never to leaving it as it is. */
  async finish(final: string, style: ResolvedStyle): Promise<AheadOutcome> {
    const startedAt = Date.now();
    const done = (outcome: PolishOutcome, ahead: AheadResult, reason?: string): AheadOutcome => ({
      ...outcome,
      durationMs: Date.now() - startedAt,
      ahead,
      requests: this.requests,
      reason,
    });
    const fresh = new AbortController();
    const polishFinal = () => this.polishHedged(final, style, fresh);

    if (this.working) await Promise.race([this.working, settled(DRAFT_GRACE_MS)]);
    const late = this.working !== null;
    this.closed = true;
    this.markReleased();
    const job = this.job;
    if (!job || job.styleKey !== styleKey(style)) {
      job?.controller.abort();
      return done(await polishFinal(), 'missed', job ? 'style changed' : 'no draft');
    }

    // Different words: start over right away, and take whichever way gets there.
    const insurance = saysTheSame(job.draft, final) ? null : polishFinal();
    insurance?.catch(() => undefined);

    const early = await (insurance
      ? Promise.race([job.outcome, insurance.then(() => null, () => null)])
      : job.outcome);
    let reason = 'draft not polished';
    if (early && !early.notice) {
      const result = reconcile({ draft: job.draft, polished: early.text, final, level: style.enhancementLevel, terms: this.deps.terms, numberRule: style.styleMode === 'custom-plus' });
      if (result.kind !== 'conflict') {
        fresh.abort();
        return done({ ...early, text: result.text }, result.kind);
      }
      reason = late ? 'draft late' : result.reason;
    }
    job.controller.abort();
    return done(await (insurance ?? polishFinal()), 'repolished', reason);
  }

  dispose(): void {
    this.closed = true;
    this.release();
    this.queue.clear();
    this.job?.controller.abort();
  }
}
