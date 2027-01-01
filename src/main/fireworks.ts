import { app, net, session } from 'electron';

import type { KeyValidationResult } from '../shared/types';
import { formatSeconds } from '../shared/i18n';
import { FIREWORKS_REWRITE_MODEL } from '../shared/models';
import type { ChatResult } from './groq';
import { currentLocale, t } from './i18n';

/* Development builds can point the client at a mock server. Packaged builds
   always talk to Fireworks, so nothing in the environment can redirect the key. */
const API_BASE = (!app.isPackaged && process.env.YAP_FIREWORKS_API_BASE) || 'https://api.fireworks.ai/inference/v1';
export const FIREWORKS_ORIGIN = new URL(API_BASE).origin;

/* Same two stacks as Groq: Chromium's for its pooled HTTP/2 connection, Node's
   for the one retry, because Chromium can hold on to dead network state after
   the computer changes networks. */
type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
let fetchImpl: FetchLike = (url, init) => net.fetch(url, init);
/* HTTP/2 puts every request on one connection, and one lost packet holds all of
   them up. A second attempt is only worth something on a connection of its own. */
const secondSession = () => session.fromPartition('fireworks-second-connection');
let secondFetchImpl: FetchLike = (url, init) => secondSession().fetch(url, init);
let fallbackFetchImpl: FetchLike = (url, init) => globalThis.fetch(url, init);

/** Test seam: swaps the transport, and the fallback transport unless one is given. */
export function setFireworksTransport(transport: FetchLike, fallback: FetchLike = transport): void {
  fetchImpl = transport;
  secondFetchImpl = transport;
  fallbackFetchImpl = fallback;
}

/** Benchmark seam: watches the requests without replacing the connections. */
export function wrapFireworksTransport(wrap: (send: FetchLike) => FetchLike): void {
  fetchImpl = wrap(fetchImpl);
  secondFetchImpl = wrap(secondFetchImpl);
  fallbackFetchImpl = wrap(fallbackFetchImpl);
}

export type FireworksErrorKind = 'auth' | 'credit' | 'rate-limit' | 'model' | 'network' | 'timeout' | 'server' | 'request';

export class FireworksError extends Error {
  readonly kind: FireworksErrorKind;

  constructor(kind: FireworksErrorKind, message: string) {
    super(message);
    this.name = 'FireworksError';
    this.kind = kind;
  }
}

const VALIDATION_TIMEOUT_MS = 10_000;

/**
 * How long a dictation waits for its polish before the transcript goes out as
 * it is. Covers the whole attempt, retry included.
 *
 * Calibrated on 132 requests over a prewarmed connection on busy Wi-Fi:
 * 60 to 90 characters took about 430 ms, 450 to 600 characters about 560 ms,
 * p95 stayed under 850 ms. One of the 132 would have missed this deadline.
 */
export function fireworksDeadlineMs(textLength: number): number {
  return Math.min(4_000, 1_000 + Math.ceil(textLength / 2));
}

let lastPrewarmAt = 0;

/** Opens the connection while the user is still speaking, so the handshake costs the dictation nothing. */
export function prewarmFireworks(): void {
  const now = Date.now();
  if (now - lastPrewarmAt < 2_000) return;
  lastPrewarmAt = now;
  try {
    session.defaultSession.preconnect({ url: FIREWORKS_ORIGIN, numSockets: 1 });
    secondSession().preconnect({ url: FIREWORKS_ORIGIN, numSockets: 1 });
  } catch {
    // Purely an optimisation.
  }
}

function errorDetail(body: string): string {
  try {
    const { error } = JSON.parse(body) as { error?: { message?: unknown } | string };
    if (typeof error === 'string') return error.slice(0, 300);
    if (typeof error?.message === 'string') return error.message.slice(0, 300);
  } catch {
    // Not JSON.
  }
  return '';
}

function toHttpError(status: number, body: string): FireworksError {
  const { fireworks } = t();
  if (status === 401 || status === 403) return new FireworksError('auth', fireworks.authRejected);
  // 412 is how Fireworks reports a suspended account, usually an empty balance.
  if (status === 402 || status === 412) return new FireworksError('credit', fireworks.noCredit);
  if (status === 404) return new FireworksError('model', fireworks.modelUnavailable);
  if (status === 429) return new FireworksError('rate-limit', fireworks.rateLimit);
  if (status >= 500) return new FireworksError('server', fireworks.serverError(status));
  return new FireworksError('request', fireworks.refused(status, errorDetail(body)));
}

interface FireworksRequest {
  apiKey: string;
  systemPrompt: string;
  userMessage: string;
  maxTokens: number;
  /** Time for everything, the retry included. */
  timeoutMs: number;
  signal?: AbortSignal;
  lane?: 0 | 1;
}

export function buildFireworksBody(request: Pick<FireworksRequest, 'systemPrompt' | 'userMessage' | 'maxTokens'>): string {
  return JSON.stringify({
    model: FIREWORKS_REWRITE_MODEL.id,
    temperature: 0,
    max_tokens: request.maxTokens,
    ...FIREWORKS_REWRITE_MODEL.params,
    messages: [
      { role: 'system', content: request.systemPrompt },
      { role: 'user', content: request.userMessage },
    ],
  });
}

/**
 * One chat request under a hard deadline. Only a failed connection is retried:
 * it fails at once and says nothing about Fireworks. Everything else gives up
 * right away, because the caller has a good transcript waiting to be pasted.
 */
export async function chatWithFireworks(request: FireworksRequest): Promise<ChatResult> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, request.timeoutMs);
  const forwardAbort = () => controller.abort();
  request.signal?.addEventListener('abort', forwardAbort, { once: true });
  if (request.signal?.aborted) controller.abort();

  const body = buildFireworksBody(request);
  const send = async (transport: FetchLike): Promise<string> => {
    const response = await transport(`${API_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${request.apiKey}` },
      body,
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) throw toHttpError(response.status, text);
    return text;
  };

  let text: string;
  try {
    try {
      text = await send(request.lane === 1 ? secondFetchImpl : fetchImpl);
    } catch (error) {
      if (error instanceof FireworksError || controller.signal.aborted) throw error;
      console.warn('[yap] Fireworks network error, retrying on the fallback transport:', error instanceof Error ? error.message : error);
      text = await send(fallbackFetchImpl);
    }
  } catch (error) {
    if (timedOut) throw new FireworksError('timeout', t().fireworks.timeout(formatSeconds(request.timeoutMs, currentLocale())));
    if (request.signal?.aborted || error instanceof FireworksError) throw error;
    throw new FireworksError('network', t().fireworks.unreachable);
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener('abort', forwardAbort);
  }

  let payload: { choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }> };
  try {
    payload = JSON.parse(text);
  } catch {
    throw new FireworksError('server', t().fireworks.unreadable);
  }
  const choice = payload.choices?.[0];
  return { content: choice?.message?.content ?? '', finishReason: choice?.finish_reason ?? null };
}

/** Asks the model for a single token: proves the key, the balance and the access to this model at once. */
export async function validateFireworksKey(apiKey: string): Promise<KeyValidationResult> {
  const trimmed = apiKey.trim();
  if (!trimmed) return { valid: false, error: t().fireworks.pasteKeyFirst };
  try {
    await chatWithFireworks({
      apiKey: trimmed,
      systemPrompt: 'Reply with OK.',
      userMessage: 'OK',
      maxTokens: 1,
      timeoutMs: VALIDATION_TIMEOUT_MS,
    });
    return { valid: true };
  } catch (error) {
    if (error instanceof FireworksError && error.kind === 'auth') {
      return { valid: false, error: t().fireworks.keyNotAccepted };
    }
    return { valid: false, error: error instanceof Error ? error.message : String(error) };
  }
}
