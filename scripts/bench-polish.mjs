/* Latency benchmark: what does polishing cost between key release and text?

   Drives the real app: real recorder, real local model, real Groq and
   Fireworks requests. Only the microphone is replaced by a clip that plays in
   real time, and nothing is pasted, so it can run while you work.

   Every clip is dictated with each arm, one after the other, in rotating order:
     none  no polishing
     old   polishing after the transcription (polishAhead off)
     new   polishing ahead while speaking

   Groq's free tier allows 100 Whisper requests a day. So the first arm of a
   clip transcribes for real, and the others get that answer back after the
   same time. All arms see the same transcript and the same transcription
   latency; what differs is the polishing. --real turns the replay off.

   macOS only. Needs a benchmark build, because released builds have no test hook:
     YAP_BENCH=1 npm run build && npm run build:native
     npx electron-builder --mac dir --arm64 --publish never -c.directories.output=/tmp/yap-bench
     node scripts/bench-polish.mjs --app /tmp/yap-bench/mac-arm64/Yap.app --clips <folder> --out result.json

   --clips  folder of 16 kHz mono WAV files; "say" makes some:
            say -v Anna -o clip.wav --data-format=LEI16@16000 "..."
   --only   regular expression for clip names
   --arms   none,old,new      --states  warm,cold      --rounds 1
   --profile  the Yap profile whose settings, encrypted keys and dictionary are
              copied. Keys are decrypted by the app itself and never shown.
   --answers  JSON file that keeps transcripts and their latency between runs,
              so repeated runs cost no Whisper requests
   --set    extra settings as JSON, e.g. '{"enhancementLevel":"medium"}' */

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const { values: options } = parseArgs({
  options: {
    app: { type: 'string' },
    clips: { type: 'string' },
    only: { type: 'string', default: '.' },
    arms: { type: 'string', default: 'none,old,new' },
    states: { type: 'string', default: 'warm' },
    rounds: { type: 'string', default: '1' },
    profile: { type: 'string', default: path.join(os.homedir(), 'Library/Application Support/Yap') },
    set: { type: 'string', default: '{}' },
    out: { type: 'string', default: 'bench-polish.json' },
    answers: { type: 'string' },
    real: { type: 'boolean', default: false },
    port: { type: 'string', default: '9341' },
  },
});
if (!options.app || !options.clips) throw new Error('--app and --clips are required. See the top of this file.');

const RATE = 16_000;
/* How long a speaker stays quiet before letting go of the key: percentiles 10
   to 90 of 728 real dictations. Clips go through them in turn. */
const TAILS = [20, 140, 60, 220, 120, 360, 160, 0, 200];
/* USD per million tokens: fresh input, cached input, output. */
const PRICE = [0.375, 0.0075, 1.5];

/* ── Clips ──────────────────────────────────────────────────────────────── */

/** PCM samples, cut right after the last word. */
function loadClip(file) {
  const bytes = readFileSync(file);
  const data = bytes.indexOf('data') + 8;
  const pcm = new Int16Array(bytes.buffer.slice(bytes.byteOffset + data, bytes.byteOffset + bytes.length - ((bytes.length - data) % 2)));
  const frame = RATE / 50;
  const levels = [];
  for (let start = 0; start + frame <= pcm.length; start += frame) {
    let sum = 0;
    for (let index = start; index < start + frame; index += 1) sum += (pcm[index] / 32768) ** 2;
    levels.push(Math.sqrt(sum / frame));
  }
  const sorted = [...levels].sort((a, b) => a - b);
  const loud = sorted[Math.floor(sorted.length * 0.95)];
  // Capped like the live segmenter: a clip without a pause must not pass for noise.
  const threshold = Math.max(0.0025, Math.min(sorted[Math.floor(sorted.length * 0.1)] * 2.5, loud * 0.25), loud * 0.08);
  const last = levels.findLastIndex((level) => level > threshold);
  if (last < 0) throw new Error(`${file} is silent.`);
  const end = Math.min(pcm.length, (last + 1) * frame);
  return { name: path.basename(file, '.wav'), pcm: pcm.slice(0, end), ms: Math.round((end / RATE) * 1000) };
}

const clips = readdirSync(options.clips)
  .filter((file) => file.endsWith('.wav') && new RegExp(options.only).test(file))
  .sort()
  .map((file) => loadClip(path.join(options.clips, file)));

/* ── The app ────────────────────────────────────────────────────────────── */

const sandbox = mkdtempSync(path.join(os.tmpdir(), 'yap-bench-'));
const userData = path.join(sandbox, 'profile');
const storage = path.join(sandbox, 'storage');
mkdirSync(userData, { recursive: true });
mkdirSync(storage, { recursive: true });
const source = JSON.parse(readFileSync(path.join(options.profile, 'settings.json'), 'utf8'));
symlinkSync(path.join(source.storageDirectory, 'models'), path.join(storage, 'models'));
for (const file of ['dictionary.json', 'corrections.json']) {
  if (existsSync(path.join(options.profile, file))) copyFileSync(path.join(options.profile, file), path.join(userData, file));
}
writeFileSync(
  path.join(userData, 'settings.json'),
  JSON.stringify({
    ...source,
    storageDirectory: storage,
    transcriptionMode: 'cloud',
    rewriteProvider: 'fireworks',
    enhancementEnabled: true,
    polishAhead: true,
    // Never the user's own shortcut, and nothing ever reaches another app.
    hotkey: { keyCode: 80, modifiers: 0, label: 'F19' },
    copyLastShortcut: '',
    autoPaste: false,
    copyToClipboard: false,
    showOverlay: false,
    ...JSON.parse(options.set),
  }),
  { mode: 0o600 },
);

if (await fetch(`http://127.0.0.1:${options.port}/json`).then(() => true, () => false)) {
  throw new Error(`Port ${options.port} is taken, probably by an earlier run. Quit that app or pass another --port.`);
}
execFileSync('open', ['-g', '-n', '--env', 'YAP_E2E=1', options.app, '--args', '--hidden', `--inspect=${options.port}`, `--user-data-dir=${userData}`]);

async function connect() {
  let targets;
  for (let attempt = 0; attempt < 80 && !targets?.length; attempt += 1) {
    await sleep(250);
    targets = await fetch(`http://127.0.0.1:${options.port}/json`).then((response) => response.json(), () => null);
  }
  if (!targets?.length) throw new Error('The app did not start.');
  const socket = new WebSocket(targets[0].webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const pending = new Map();
  let nextId = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  };
  /** Runs a function of this file in the app's main process. */
  return (fn, ...args) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, ({ result, error }) => {
        if (error) reject(new Error(error.message));
        else if (result.exceptionDetails) reject(new Error(result.exceptionDetails.exception?.description ?? 'evaluation failed'));
        else resolve(result.result.value);
      });
      const expression = `(${fn})(...${JSON.stringify(args)})`;
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    });
}

/* ── Inside the main process ────────────────────────────────────────────── */

async function install(real, answers, reuse) {
  const electron = process.getBuiltinModule('module').createRequire('/')('electron');
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const find = (overlay) =>
    electron.BrowserWindow.getAllWindows().find(({ webContents }) => webContents.getURL().includes('index.html') && webContents.getURL().includes('#overlay') === overlay);
  while (!globalThis.__yapE2E || !find(true) || !find(false)) await wait(200);
  const bench = (globalThis.__bench = { electron, main: find(false).webContents, overlay: find(true).webContents, calls: [], answers: new Map(answers), clip: '' });

  // The microphone becomes the clip, played in real time. Silence follows it, as in a quiet room.
  await bench.overlay.executeJavaScript(
    `navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext({ sampleRate: ${16_000} });
      const samples = Float32Array.from(window.__clip, (value) => value / 32768);
      const buffer = context.createBuffer(1, samples.length + ${16_000} * 5, ${16_000});
      const channel = buffer.getChannelData(0);
      channel.set(samples);
      for (let i = 0; i < channel.length; i += 1) channel[i] += (Math.random() - 0.5) * 0.0008;
      const player = context.createBufferSource();
      player.buffer = buffer;
      const out = context.createMediaStreamDestination();
      player.connect(out);
      await context.resume();
      player.start();
      window.__clipStartedAt = Date.now();
      const [track] = out.stream.getTracks();
      const stop = track.stop.bind(track);
      track.stop = () => { stop(); void context.close(); };
      return out.stream;
    }; true`,
    true,
  );
  await bench.main.executeJavaScript('window.__done = null; window.yap.onStatus((status) => { if (status.phase === "done" || status.phase === "error") window.__done = { ...status, at: Date.now() }; }); true');

  const timed = (provider, send) => async (url, init) => {
    const call = { provider, startedAt: Date.now() };
    // The clips are test material, so the text that was sent may end up in the result file.
    if (provider === 'fireworks') call.sent = JSON.parse(init.body).messages[1].content.split('<dictation>\n')[1]?.split('\n</dictation>')[0];
    bench.calls.push(call);
    try {
      const response = await send(url, init);
      const body = await response.text();
      call.endedAt = Date.now();
      call.status = response.status;
      const server = Number(response.headers.get('fireworks-server-processing-time')) * 1000;
      if (server) {
        call.serverMs = server;
        call.firstTokenMs = Number(response.headers.get('fireworks-server-time-to-first-token')) * 1000;
        call.usage = JSON.parse(body).usage;
      }
      return new Response(body, { status: response.status, headers: response.headers });
    } catch (error) {
      call.endedAt = Date.now();
      call.aborted = init.signal?.aborted ?? false;
      // Billed or not, count the prompt: about 3.6 characters per token.
      if (provider === 'fireworks') call.usage = { prompt_tokens: Math.round(String(init.body).length / 3.6), completion_tokens: 0 };
      throw error;
    }
  };
  const fetch = (url, init) => electron.net.fetch(url, init);
  globalThis.__yapE2E.wrapFireworksTransport((send) => timed('fireworks', send));
  globalThis.__yapE2E.setGroqTransport(
    timed('groq', async (url, init) => {
      // A kept transcript of the same clip will do, whatever the round.
      const name = bench.clip.split('/')[0];
      const known = bench.answers.get(bench.clip) ?? (reuse ? [...bench.answers].find(([key]) => key.split('/')[0] === name)?.[1] : undefined);
      if (known && !real && String(url).includes('/audio/')) {
        await wait(known.ms);
        return new Response(known.text, { status: 200 });
      }
      const startedAt = Date.now();
      const response = await fetch(url, init);
      const text = await response.text();
      if (response.ok && String(url).includes('/audio/')) bench.answers.set(bench.clip, { text, ms: Date.now() - startedAt });
      return new Response(text, { status: response.status, headers: response.headers });
    }),
  );
  const state = await bench.main.executeJavaScript('window.yap.getState()');
  return { fireworksKey: state.engine.fireworksKeySet, groqKey: state.engine.groqKeySet, localModel: state.engine.localModelReady };
}

async function dictate({ key, samples, clipMs, tail, state, settings }) {
  const bench = globalThis.__bench;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  bench.clip = key;
  await bench.main.executeJavaScript(`window.yap.updateSettings(${JSON.stringify(settings)}).then(() => { window.__done = null; })`);
  await bench.overlay.executeJavaScript(
    `window.__clip = new Int16Array(Uint8Array.from(atob(${JSON.stringify(samples)}), (c) => c.charCodeAt(0)).buffer); window.__clipStartedAt = 0; true`,
  );
  if (state === 'cold') {
    const { session } = bench.electron;
    await Promise.all([session.defaultSession, session.fromPartition('fireworks-second-connection')].map((one) => one.closeAllConnections()));
  }
  await wait(150);
  bench.calls.length = 0;

  globalThis.__yapE2E.hotkey('down');
  const pressedAt = Date.now();
  let startedAt = 0;
  while (!startedAt) {
    await wait(5);
    const early = await bench.main.executeJavaScript('window.__done');
    if (early?.phase === 'error' || Date.now() - pressedAt > 10_000) {
      globalThis.__yapE2E.hotkey('up');
      throw new Error(`The recording did not start: ${early?.title ?? 'no answer'} ${early?.detail ?? ''}`);
    }
    startedAt = await bench.overlay.executeJavaScript('window.__clipStartedAt');
  }
  await wait(Math.max(0, startedAt + clipMs + tail - Date.now()));
  const releasedAt = Date.now();
  globalThis.__yapE2E.hotkey('up');

  let done = null;
  while (!done && Date.now() - releasedAt < 20_000) {
    await wait(20);
    const latest = await bench.main.executeJavaScript('window.__done');
    if (latest && (latest.phase === 'error' || latest.at >= releasedAt)) done = latest;
  }
  await wait(300);
  const [entry] = (await bench.main.executeJavaScript('window.yap.getState()')).history;
  return {
    phase: done?.phase ?? 'timeout',
    metrics: done?.metrics ?? null,
    text: entry?.finalText ?? '',
    raw: entry?.rawText ?? '',
    notice: entry?.errorMessage ?? null,
    calls: bench.calls.map(({ startedAt: from, endedAt: to, ...call }) => ({ ...call, from: from - releasedAt, to: to - releasedAt })),
  };
}

/* ── Report ─────────────────────────────────────────────────────────────── */

const quantile = (list, q) => [...list].sort((a, b) => a - b)[Math.max(0, Math.ceil(q * list.length) - 1)];
const spread = (list) => (list.length ? `${Math.round(quantile(list, 0.5))} / ${Math.round(quantile(list, 0.95))}` : '-');
const cost = (row) =>
  row.calls.reduce((sum, { usage }) => {
    if (!usage) return sum;
    const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
    return sum + ((usage.prompt_tokens - cached) * PRICE[0] + cached * PRICE[1] + usage.completion_tokens * PRICE[2]) / 1e6;
  }, 0);

function report(rows) {
  const arms = [...new Set(rows.map((row) => row.arm))];
  const groups = [...new Set(rows.map((row) => `${row.state} ${row.length}`))];
  const base = new Map(rows.filter((row) => row.arm === 'none').map((row) => [row.key, row.metrics?.totalMs]));
  console.log('\nRelease to text, median / p95 in ms. "extra" compares each dictation with its own unpolished twin.');
  for (const group of groups) {
    for (const arm of arms) {
      const set = rows.filter((row) => row.arm === arm && `${row.state} ${row.length}` === group && row.metrics);
      const extra = set.map((row) => row.metrics.totalMs - base.get(row.key)).filter(Number.isFinite);
      const raw = set.filter((row) => row.notice).length;
      console.log(
        `${group.padEnd(11)} ${arm.padEnd(5)} n=${String(set.length).padEnd(3)} total ${spread(set.map((row) => row.metrics.totalMs)).padEnd(12)}`,
        arm === 'none' ? '' : `extra ${spread(extra).padEnd(12)} raw text ${raw}/${set.length}`,
      );
    }
  }
  console.log('\nWhere the time goes after the release, median ms');
  for (const arm of arms) {
    const set = rows.filter((row) => row.arm === arm && row.metrics);
    const pick = (fn) => set.map(fn).filter(Number.isFinite);
    const last = (row) => row.calls.filter((call) => call.provider === 'fireworks' && call.serverMs).at(-1);
    console.log(
      `${arm.padEnd(5)} recording ${spread(pick((row) => row.metrics.audioMs))} | whisper ${spread(pick((row) => row.metrics.transcribeMs))} | waiting for polish ${spread(pick((row) => row.metrics.rewriteMs ?? NaN))}`,
      arm === 'none' ? '' : `| last polish starts ${spread(pick((row) => last(row)?.from))} ends ${spread(pick((row) => last(row)?.to))}: network ${spread(pick((row) => last(row)?.to - last(row)?.from - last(row)?.serverMs))}, first token ${spread(pick((row) => last(row)?.firstTokenMs))}, writing ${spread(pick((row) => last(row)?.serverMs - last(row)?.firstTokenMs))}`,
    );
  }
  for (const arm of arms.filter((name) => name !== 'none')) {
    const set = rows.filter((row) => row.arm === arm && row.metrics);
    const kinds = {};
    for (const row of set) kinds[row.metrics.ahead ?? 'after'] = (kinds[row.metrics.ahead ?? 'after'] ?? 0) + 1;
    const requests = set.reduce((sum, row) => sum + row.calls.filter((call) => call.provider === 'fireworks').length, 0) / set.length;
    console.log(`${arm.padEnd(5)}`, kinds, `| ${requests.toFixed(1)} requests and $${((set.reduce((sum, row) => sum + cost(row), 0) / set.length) * 100).toFixed(3)} per 100 dictations`.replace('and $', 'each, $'));
  }
}

/* ── Run ────────────────────────────────────────────────────────────────── */

const SETTINGS = {
  none: { enhancementEnabled: false },
  old: { enhancementEnabled: true, polishAhead: false },
  new: { enhancementEnabled: true, polishAhead: true },
};
const arms = options.arms.split(',');
const rows = [];
let call;
try {
  call = await connect();
  // The inspector answers before the app has started up.
  while (!(await call(() => typeof process.getBuiltinModule === 'function' && Boolean(globalThis.__yapE2E)).catch(() => false))) await sleep(200);
  const ready = await call(install, options.real, options.answers && existsSync(options.answers) ? JSON.parse(readFileSync(options.answers, 'utf8')) : [], Boolean(options.answers));
  console.log(`${clips.length} clips, ${arms.join('/')}`, ready);
  if (arms.some((arm) => arm !== 'none') && !ready.fireworksKey) throw new Error('This profile has no Fireworks key, so there is no polishing to measure.');
  await sleep(2_500); // The local model loads in the background.

  let turn = 0;
  for (let round = 0; round < Number(options.rounds); round += 1) {
    for (const state of options.states.split(',')) {
      for (const [index, clip] of clips.entries()) {
        const key = `${clip.name}/${state}/${round}`;
        const order = arms.map((_, offset) => arms[(offset + turn) % arms.length]);
        turn += 1;
        for (const arm of order) {
          const row = await call(dictate, {
            key,
            samples: Buffer.from(clip.pcm.buffer).toString('base64'),
            clipMs: clip.ms,
            tail: TAILS[(index + round) % TAILS.length],
            state,
            settings: SETTINGS[arm],
          });
          rows.push({ key, clip: clip.name, length: clip.ms < 10_000 ? 'short' : 'long', clipMs: clip.ms, state, arm, tail: TAILS[(index + round) % TAILS.length], ...row });
          writeFileSync(options.out, JSON.stringify(rows, null, 1));
          const { metrics } = row;
          console.log(key.padEnd(22), arm.padEnd(5), metrics ? `${String(metrics.totalMs).padStart(5)} ms  whisper ${metrics.transcribeMs}  polish wait ${metrics.rewriteMs ?? '-'}  ${metrics.ahead ?? ''} ${metrics.aheadReason ?? ''}` : row.phase, row.notice ? `RAW: ${row.notice}` : '');
        }
      }
    }
  }
  if (options.answers) writeFileSync(options.answers, JSON.stringify(await call(() => [...globalThis.__bench.answers]), null, 1));
  report(rows);
} finally {
  await call?.(() => {
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 50);
  }).catch(() => undefined);
  await sleep(2_500);
  rmSync(sandbox, { recursive: true, force: true });
}
process.exit(0);
