import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDefaultSettings } from '../../src/main/defaults';
import { polish } from '../../src/main/dictation/pipeline';
import {
  buildFireworksBody,
  chatWithFireworks,
  fireworksDeadlineMs,
  setFireworksTransport,
  validateFireworksKey,
} from '../../src/main/fireworks';
import { setGroqTransport } from '../../src/main/groq';
import { encryptSecret } from '../../src/main/secrets';
import { applySettingsUpdate, migrateSettings, withFireworksKey } from '../../src/main/settings';
import { FIREWORKS_REWRITE_MODEL } from '../../src/shared/models';
import type { AppSettings } from '../../src/shared/types';

const answer = (content: string, finish_reason = 'stop') =>
  new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason }] }), { status: 200 });
const failure = (status: number, message = 'nope') => new Response(JSON.stringify({ error: { message } }), { status });

/** Never answers, but honours the abort like a real request. */
const hang = (init: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });

const unused = async () => {
  throw new Error('transport not configured');
};

afterEach(() => {
  vi.useRealTimers();
  setFireworksTransport(unused);
  setGroqTransport(unused);
});

const request = { apiKey: 'fw_test', systemPrompt: 'system', userMessage: 'user', maxTokens: 100, timeoutMs: 1_000 };

function settings(patch: Partial<AppSettings> = {}): AppSettings {
  return {
    ...createDefaultSettings(),
    rewriteProvider: 'fireworks',
    fireworksApiKeyEncrypted: encryptSecret('fw_test'),
    groqApiKeyEncrypted: encryptSecret('gsk_test'),
    ...patch,
  };
}

const dictation = {
  text: 'hallo frau yilmaz die rechnung über 1250 euro kommt am dienstag',
  styleMode: 'conversation' as const,
  enhancementLevel: 'none' as const,
  dictionary: [{ word: 'Kubernetes', addedAt: '' }],
  corrections: [{ from: 'jilmaz', to: 'Yilmaz', addedAt: '' }],
};

describe('the Fireworks request', () => {
  it('asks the ultra-fast model without reasoning', () => {
    const body = JSON.parse(buildFireworksBody(request));
    expect(body).toEqual({
      model: 'accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast',
      temperature: 0,
      max_tokens: 100,
      reasoning_effort: 'none',
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: 'user' },
      ],
    });
  });

  it('carries the transcript, the style rules and the dictionary, and goes nowhere near Groq', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    setFireworksTransport(async (url, init) => {
      calls.push({ url, init });
      return answer('Hallo Frau Yilmaz, die Rechnung über 1250 Euro kommt am Dienstag.');
    });

    const result = await polish({ settings: settings(), ...dictation });

    expect(result.text).toBe('Hallo Frau Yilmaz, die Rechnung über 1250 Euro kommt am Dienstag.');
    expect(result.model).toBe(FIREWORKS_REWRITE_MODEL.id);
    expect(result.notice).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.fireworks.ai/inference/v1/chat/completions');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer fw_test');
    const [system, user] = JSON.parse(String(calls[0].init.body)).messages;
    expect(system.content).toContain('LEVEL: Minimal');
    expect(system.content).toContain('Kubernetes');
    expect(system.content).toContain('"jilmaz" -> "Yilmaz"');
    expect(user.content).toContain(dictation.text);
  });

  it('leaves Groq in charge when Groq is selected', async () => {
    setGroqTransport(async () => answer('Von Groq.'));
    const result = await polish({ settings: settings({ rewriteProvider: 'groq' }), ...dictation });
    expect(result.text).toBe('Von Groq.');
  });

  it('does not polish without a Fireworks key, even with a Groq key', async () => {
    const result = await polish({ settings: settings({ fireworksApiKeyEncrypted: '' }), ...dictation });
    expect(result).toEqual({ text: dictation.text, durationMs: null });
  });
});

describe('the transcript goes out as it is', () => {
  it('when the answer takes longer than the deadline', async () => {
    vi.useFakeTimers();
    setFireworksTransport((_url, init) => hang(init));
    let done = false;
    const pending = polish({ settings: settings(), ...dictation }).finally(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(fireworksDeadlineMs(dictation.text.length) - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;

    expect(result.text).toBe(dictation.text);
    expect(result.notice).toBeTruthy();
  });

  it('when the connection hangs after the headers', async () => {
    vi.useFakeTimers();
    setFireworksTransport(async (_url, init) => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"choices":'));
          init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      });
      return new Response(body, { status: 200 });
    });
    const pending = polish({ settings: settings(), ...dictation });
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await pending).text).toBe(dictation.text);
  });

  it.each([401, 412, 429, 500, 503])('at once on HTTP %i, without a second request', async (status) => {
    let requests = 0;
    setFireworksTransport(async () => {
      requests += 1;
      return failure(status);
    });
    const result = await polish({ settings: settings(), ...dictation });
    expect(result.text).toBe(dictation.text);
    expect(result.notice).toBeTruthy();
    expect(requests).toBe(1);
  });

  it('when the answer was cut off, is empty or is not JSON', async () => {
    for (const response of [answer('Hallo Frau', 'length'), answer(''), new Response('{"choices":[{"mess', { status: 200 })]) {
      setFireworksTransport(async () => response);
      expect((await polish({ settings: settings(), ...dictation })).text).toBe(dictation.text);
    }
  });
});

describe('a failed connection', () => {
  it('is retried once on the other network stack', async () => {
    setFireworksTransport(
      async () => {
        throw new Error('net::ERR_ADDRESS_UNREACHABLE');
      },
      async () => answer('Gerettet.'),
    );
    expect((await chatWithFireworks(request)).content).toBe('Gerettet.');
  });

  it('shares one deadline between both attempts', async () => {
    vi.useFakeTimers();
    setFireworksTransport(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
        throw new Error('net::ERR_CONNECTION_RESET');
      },
      (_url, init) => hang(init),
    );
    const pending = chatWithFireworks(request).catch((error) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toMatchObject({ kind: 'timeout' });
  });
});

describe('the key', () => {
  it('is checked against the model itself', async () => {
    setFireworksTransport(async () => answer('OK', 'length'));
    expect(await validateFireworksKey(' fw_test ')).toEqual({ valid: true });
    setFireworksTransport(async () => failure(401));
    expect((await validateFireworksKey('fw_bad')).valid).toBe(false);
    setFireworksTransport(async () => failure(404));
    expect((await validateFireworksKey('fw_no_access')).valid).toBe(false);
  });

  it('is stored encrypted and survives a reload and unrelated updates', () => {
    const saved = withFireworksKey(createDefaultSettings(), ' fw_secret ');
    expect(saved.fireworksApiKeyEncrypted).not.toBe('');
    expect(JSON.stringify(saved)).not.toContain('fw_secret');

    const reloaded = migrateSettings(JSON.parse(JSON.stringify(saved)), createDefaultSettings());
    expect(reloaded.fireworksApiKeyEncrypted).toBe(saved.fireworksApiKeyEncrypted);
    const updated = applySettingsUpdate(reloaded, { rewriteProvider: 'fireworks' });
    expect(updated.rewriteProvider).toBe('fireworks');
    expect(updated.fireworksApiKeyEncrypted).toBe(saved.fireworksApiKeyEncrypted);
    expect(withFireworksKey(updated, '').fireworksApiKeyEncrypted).toBe('');
  });

  it('leaves existing installs on Groq', () => {
    expect(migrateSettings({ settingsVersion: 3 }, createDefaultSettings()).rewriteProvider).toBe('groq');
    expect(migrateSettings({ rewriteProvider: 'openrouter' }, createDefaultSettings()).rewriteProvider).toBe('groq');
  });
});
