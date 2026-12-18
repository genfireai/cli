import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Command } from 'commander';
import { setGlobalFlags } from '../output.js';
import { buildVoiceCreateBody, registerVoicesCommand } from './voices.js';

// `voices create` (POST /v1/audio/voices, WS-G1 contract) and the empty-list
// hint that now points at it.

interface Call { url: string; method: string; headers: Record<string, string>; body: any }

const API = 'https://api.example.test/v1';
const SAMPLE = 'https://cdn.example.test/sample.wav';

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
    registerVoicesCommand(program);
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

const cloned = {
  id: 'run_c1', object: 'run', status: 'completed', capability: 'voice_cloning',
  output: { voice_id: 'clone_abc', name: 'Narrator', provider: 'cloned', preview_url: null, sample_seconds: 24, notes: [] },
};

test('voices create posts audio_url, name and reference_text with an Idempotency-Key and prints the voice id', async () => {
  const { calls, stdout, error } = await runCli(
    ['voices', 'create', SAMPLE, '--rights', '--name', ' Narrator ', '--reference-text', 'Hello there.', '--idempotency-key', 'k_voice'],
    () => json(cloned, 201),
  );
  assert.equal(error, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${API}/audio/voices`);
  assert.equal(calls[0].headers['Idempotency-Key'], 'k_voice');
  assert.deepEqual(calls[0].body, { audio_url: SAMPLE, name: 'Narrator', reference_text: 'Hello there.', rights_confirmed: true });
  assert.equal(stdout.trim(), 'clone_abc');
});

test('voices create --estimate prices on /audio/voices/estimate-cost; --json prints the run', async () => {
  const estimated = await runCli(['voices', 'create', SAMPLE, '--estimate'], () =>
    json({ object: 'cost_estimate', capability: 'voice_cloning', credits: 50, quote_token: 'qt_c' }));
  assert.deepEqual(estimated.calls.map((c) => c.url), [`${API}/audio/voices/estimate-cost`]);
  assert.deepEqual(estimated.calls[0].body, { audio_url: SAMPLE });

  const created = await runCli(['voices', 'create', SAMPLE, '--rights', '--quote', 'qt_c', '--team', 'team_1'], () => json(cloned, 201), { json: true });
  assert.deepEqual(created.calls[0].body, { audio_url: SAMPLE, rights_confirmed: true, team_id: 'team_1', quote_token: 'qt_c' });
  assert.equal(JSON.parse(created.stdout).output.voice_id, 'clone_abc');
});

test('voices create without --rights: the API question becomes a confirmation_required error, never a run', async () => {
  const { calls, stdout, error } = await runCli(['voices', 'create', SAMPLE], () => json({
    object: 'voice_clone', status: 'confirmation_required', reason: 'voice_rights', ask_user: 'Is this your own voice?', next_step: 'Ask.',
  }));
  // One request: the question is never polled as if it were a run.
  assert.equal(calls.length, 1);
  assert.equal('rights_confirmed' in (calls[0].body as Record<string, unknown>), false);
  assert.equal(stdout, '');
  assert.equal((error as { code?: string }).code, 'confirmation_required');
  assert.match((error as Error).message, /--rights/);
});

test('voices list with no voices points at voices create, not the dashboard', async () => {
  const { stdout } = await runCli(['voices', 'list'], () => json({ object: 'list', data: [] }));
  assert.match(stdout, /genfire voices create/);
  assert.doesNotMatch(stdout, /dashboard/);
});

test('voice create body drops blank optional fields', () => {
  assert.deepEqual(buildVoiceCreateBody(SAMPLE, { name: ' ', referenceText: '' }), { audio_url: SAMPLE });
});
