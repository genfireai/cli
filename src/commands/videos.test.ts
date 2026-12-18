import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Command } from 'commander';
import { CliError } from '../errors.js';
import { setGlobalFlags } from '../output.js';
import { buildViralityBody, formatVirality, registerVideosCommand } from './videos.js';

// `videos virality` against a stubbed fetch: the route, the Idempotency-Key,
// the body (WS-G1 /v1 contract), the async wait and the failure exit code.

interface Call { url: string; method: string; headers: Record<string, string>; body: any }

const API = 'https://api.example.test/v1';
const VIDEO = 'https://cdn.example.test/short.mp4';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function runCli(argv: string[], reply: (call: Call) => Response, opts: { json?: boolean } = {}) {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GENFIRE_API_KEY;
  const originalBase = process.env.GENFIRE_API_BASE_URL;
  const originalOut = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  const calls: Call[] = [];
  let stdout = '';
  let error: unknown = null;
  process.env.GENFIRE_API_KEY = 'test-key';
  process.env.GENFIRE_API_BASE_URL = API;
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const call: Call = {
      url: String(input),
      method: String(init.method ?? 'GET'),
      headers: { ...((init.headers ?? {}) as Record<string, string>) },
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return reply(call);
  }) as typeof fetch;
  // Strings are the command's output; anything else is the test runner's own stream.
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (typeof chunk !== 'string') return (originalOut as (...args: unknown[]) => boolean)(chunk, ...rest);
    stdout += chunk;
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  setGlobalFlags({ json: Boolean(opts.json) });
  try {
    const program = new Command().exitOverride();
    registerVideosCommand(program);
    await program.parseAsync(argv, { from: 'user' });
  } catch (err) {
    error = err;
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
    setGlobalFlags({});
    if (originalKey === undefined) delete process.env.GENFIRE_API_KEY; else process.env.GENFIRE_API_KEY = originalKey;
    if (originalBase === undefined) delete process.env.GENFIRE_API_BASE_URL; else process.env.GENFIRE_API_BASE_URL = originalBase;
  }
  return { calls, stdout, error };
}

const output = {
  score: 72, verdict: 'high',
  hook: { strength: 7, read: 'Opens on the payoff', spoken: 'Watch this', on_screen_text: null, fix: 'Cut the first 0.5 s' },
  retention_risks: [{ at_seconds: 64, risk: 'Long static shot', severity: 'high', fix: 'Trim to 2 s' }],
  strengths: ['Clear subject'], suggestions: ['Add captions'],
  rubric: { hook: 7, payoff: 8, standalone: 6, novelty: 5, energy: 7 },
  platform: 'tiktok', duration_seconds: 31, notes: [],
};
const run = (status: string, extra: Record<string, unknown> = {}) => ({
  id: 'run_v1', object: 'run', status, capability: 'video_analysis', endpoint: 'videos.virality.create', output: null, error: null, ...extra,
});

test('videos virality posts the contract body with an Idempotency-Key and, with --no-wait, prints the queued run', async () => {
  const { calls, stdout, error } = await runCli(
    ['videos', 'virality', VIDEO, '--platform', 'TikTok', '--goal', ' drive installs ', '--mode', 'Deep', '--team', 'team_1', '--no-wait'],
    () => json(run('queued'), 202),
    { json: true },
  );
  assert.equal(error, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${API}/videos/virality`);
  assert.ok(calls[0].headers['Idempotency-Key']);
  assert.deepEqual(calls[0].body, { video_url: VIDEO, platform: 'tiktok', goal: 'drive installs', mode: 'deep', team_id: 'team_1' });
  assert.equal(JSON.parse(stdout).id, 'run_v1');
});

test('a YouTube link goes as youtube_url and is not uploaded', async () => {
  const { calls } = await runCli(['videos', 'virality', 'https://youtu.be/abc', '--no-wait'], () => json(run('queued'), 202));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { youtube_url: 'https://youtu.be/abc' });
});

test('videos virality waits for the run and prints the report', async () => {
  const { calls, stdout, error } = await runCli(['videos', 'virality', VIDEO, '--wait-interval', '10ms'], (call) =>
    call.method === 'POST' ? json(run('queued'), 202) : json(run('completed', { output })));
  assert.equal(error, null);
  assert.ok(calls.some((c) => c.method === 'GET' && c.url.startsWith(`${API}/runs/run_v1`)));
  assert.match(stdout, /Score 72\/100 \(high\)/);
  assert.match(stdout, /1:04 \[high\] Long static shot/);
  assert.match(stdout, /Add captions/);
});

test('a failed virality run exits with its error code and names the run', async () => {
  const { error } = await runCli(['videos', 'virality', VIDEO], () =>
    json(run('failed', { error: { code: 'content_policy_violation', message: 'Refused' } }), 201));
  assert.ok(error instanceof CliError);
  assert.equal((error as CliError).runId, 'run_v1');
  assert.equal((error as CliError).exitCode, 5);
});

test('videos virality --estimate prices on /videos/virality/estimate-cost and starts nothing', async () => {
  const { calls, error } = await runCli(['videos', 'virality', VIDEO, '--mode', 'deep', '--estimate'], () =>
    json({ object: 'cost_estimate', capability: 'video_analysis', credits: 40, quote_token: 'qt_v' }));
  assert.equal(error, null);
  assert.deepEqual(calls.map((c) => c.url), [`${API}/videos/virality/estimate-cost`]);
  assert.deepEqual(calls[0].body, { video_url: VIDEO, mode: 'deep' });
  assert.ok(!('Idempotency-Key' in calls[0].headers));
});

test('virality body and report helpers', () => {
  assert.deepEqual(buildViralityBody(VIDEO, {}), { video_url: VIDEO });
  assert.deepEqual(buildViralityBody('https://www.youtube.com/shorts/x', { platform: ' ' }), { youtube_url: 'https://www.youtube.com/shorts/x' });
  const lines = formatVirality({});
  assert.equal(lines.length, 1, 'an empty output still prints a score line');
});
