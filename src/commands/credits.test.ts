import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Command } from 'commander';
import { CliError } from '../errors.js';
import { setGlobalFlags } from '../output.js';
import { registerCreditsCommand, transactionsPath } from './credits.js';

// `credits` and `credits transactions` (GET /v1/credits/transactions, WS-G1
// contract) against a stubbed fetch. `credits` keeps its own action and its
// own --team, so the subcommand must still see a --team typed after it.

interface Call { url: string; method: string }

const API = 'https://api.example.test/v1';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function runCli(argv: string[], reply: (call: Call) => Response, opts: { json?: boolean } = {}) {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GENFIRE_API_KEY;
  const originalBase = process.env.GENFIRE_API_BASE_URL;
  const originalOut = process.stdout.write.bind(process.stdout);
  const calls: Call[] = [];
  let stdout = '';
  let error: unknown = null;
  process.env.GENFIRE_API_KEY = 'test-key';
  process.env.GENFIRE_API_BASE_URL = API;
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const call: Call = { url: String(input), method: String(init.method ?? 'GET') };
    calls.push(call);
    return reply(call);
  }) as typeof fetch;
  // Strings are the command's output; anything else is the test runner's own stream.
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (typeof chunk !== 'string') return (originalOut as (...args: unknown[]) => boolean)(chunk, ...rest);
    stdout += chunk;
    return true;
  }) as typeof process.stdout.write;
  setGlobalFlags({ json: Boolean(opts.json) });
  try {
    const program = new Command().exitOverride();
    registerCreditsCommand(program);
    await program.parseAsync(argv, { from: 'user' });
  } catch (err) {
    error = err;
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalOut;
    setGlobalFlags({});
    if (originalKey === undefined) delete process.env.GENFIRE_API_KEY; else process.env.GENFIRE_API_KEY = originalKey;
    if (originalBase === undefined) delete process.env.GENFIRE_API_BASE_URL; else process.env.GENFIRE_API_BASE_URL = originalBase;
  }
  return { calls, stdout, error };
}

const page = {
  object: 'list',
  data: [
    { id: 'tx_2', created_at: '2026-12-16T10:00:00.000Z', type: 'charge', credits: -12, balance_after: 488, description: 'Image expand', run_id: 'run_1', operation: 'bria_expand' },
    { id: 'tx_1', created_at: '2026-12-15T09:00:00.000Z', type: 'purchase', credits: 500, balance_after: 500, description: 'Credit pack', run_id: null, operation: null },
  ],
  has_more: true,
  next_cursor: 'cur_2',
};

test('credits transactions GETs /credits/transactions with limit, cursor and team_id', async () => {
  const { calls, error } = await runCli(['credits', 'transactions', '--limit', '5', '--cursor', 'cur_1', '--team', 'team_1'], () => json(page), { json: true });
  assert.equal(error, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, `${API}/credits/transactions?limit=5&cursor=cur_1&team_id=team_1`);
});

test('credits --team before the subcommand reaches the ledger too', async () => {
  const { calls } = await runCli(['credits', '--team', 'team_9', 'transactions'], () => json(page), { json: true });
  assert.equal(calls[0].url, `${API}/credits/transactions?team_id=team_9`);
});

test('credits transactions prints signed credits and the next-page command', async () => {
  const { stdout } = await runCli(['credits', 'transactions'], () => json(page));
  assert.match(stdout, /-12/);
  assert.match(stdout, /\+500/);
  assert.match(stdout, /genfire credits transactions --cursor cur_2/);
});

test('credits on its own still shows the balance', async () => {
  const { calls, error } = await runCli(['credits'], () => json({ account_id: 'acc_1', balance: 488, currency: 'credits' }), { json: true });
  assert.equal(error, null);
  assert.deepEqual(calls.map((c) => c.url), [`${API}/account/credits`]);
});

test('a bad --limit is a usage error before any request', async () => {
  const { calls, error } = await runCli(['credits', 'transactions', '--limit', 'many'], () => json(page));
  assert.ok(error instanceof CliError);
  assert.equal((error as CliError).exitCode, 2);
  assert.equal(calls.length, 0);
  assert.equal(transactionsPath({}), '/credits/transactions');
  assert.equal(transactionsPath({ limit: '500' }), '/credits/transactions?limit=500', 'the API owns the cap');
});
