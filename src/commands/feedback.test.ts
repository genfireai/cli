import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Command } from 'commander';
import { CliError } from '../errors.js';
import { setGlobalFlags } from '../output.js';
import { buildFeedbackBody, registerFeedbackCommand } from './feedback.js';

// `genfire feedback` → POST /v1/feedback (WS-G1 contract): free, so unkeyed.

interface Call { url: string; method: string; headers: Record<string, string>; body: any }

const API = 'https://api.example.test/v1';

async function runCli(argv: string[]) {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GENFIRE_API_KEY;
  const originalBase = process.env.GENFIRE_API_BASE_URL;
  const calls: Call[] = [];
  process.env.GENFIRE_API_KEY = 'test-key';
  process.env.GENFIRE_API_BASE_URL = API;
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    calls.push({
      url: String(input),
      method: String(init.method ?? 'GET'),
      headers: { ...((init.headers ?? {}) as Record<string, string>) },
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return new Response(JSON.stringify({ id: 'fb_1', object: 'feedback', status: 'open', created_at: '2026-12-17T00:00:00.000Z' }), {
      status: 201, headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  // --json keeps the receipt off the pretty path; a JSON string is still the command's own output.
  const originalOut = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) =>
    typeof chunk === 'string' ? true : (originalOut as (...args: unknown[]) => boolean)(chunk, ...rest)) as typeof process.stdout.write;
  setGlobalFlags({ json: true });
  try {
    const program = new Command().exitOverride();
    registerFeedbackCommand(program);
    await program.parseAsync(argv, { from: 'user' });
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalOut;
    setGlobalFlags({});
    if (originalKey === undefined) delete process.env.GENFIRE_API_KEY; else process.env.GENFIRE_API_KEY = originalKey;
    if (originalBase === undefined) delete process.env.GENFIRE_API_BASE_URL; else process.env.GENFIRE_API_BASE_URL = originalBase;
  }
  return calls;
}

test('feedback posts message, category, subject, run_id and source, with no Idempotency-Key', async () => {
  const calls = await runCli(['feedback', 'The', 'export', 'button', 'does', 'nothing', '--category', 'Bug', '--subject', 'Export', '--run', 'run_1']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${API}/feedback`);
  assert.ok(!('Idempotency-Key' in calls[0].headers));
  assert.deepEqual(calls[0].body, {
    message: 'The export button does nothing', category: 'bug', subject: 'Export', run_id: 'run_1', source: 'cli',
  });
});

test('a quoted message is sent as is; optional fields are left out', async () => {
  const calls = await runCli(['feedback', 'Please add a 21:9 option']);
  assert.deepEqual(calls[0].body, { message: 'Please add a 21:9 option', source: 'cli' });
});

test('a blank message is a usage error', () => {
  assert.throws(() => buildFeedbackBody(['  '], {}), (err: unknown) => err instanceof CliError && err.exitCode === 2);
});
