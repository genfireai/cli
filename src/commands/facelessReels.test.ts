import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Command } from 'commander';
import { registerFacelessReelsCommand } from './faceless-reels.js';

// `faceless-reels subscriptions create`: a new channel starts PAUSED on the
// server unless the request says `enabled: true` (a live channel is recurring
// spend). --enabled is how the CLI says it; --disabled stays for scripts. These
// drive the real commander wiring against a stubbed fetch and pin the body.
// Nothing reaches the network.

interface Captured { url: string; method: string; body: any }

async function runCli(argv: string[], calls: Captured[] = []): Promise<Captured[]> {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GENFIRE_API_KEY;
  const originalBase = process.env.GENFIRE_API_BASE_URL;
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.env.GENFIRE_API_KEY = 'test-key';
  process.env.GENFIRE_API_BASE_URL = 'https://api.example.test/v1';
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const raw = init.body;
    calls.push({ url: String(url), method: String(init.method ?? 'GET'), body: typeof raw === 'string' ? JSON.parse(raw) : raw });
    return new Response(JSON.stringify({ id: 'frs_1', object: 'faceless_reel_subscription', enabled: false }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  // The test runner reports to the parent over stdout (as Buffers): swallow only
  // the CLI's own string output.
  (process.stdout as any).write = (chunk: any, ...rest: any[]) => (typeof chunk === 'string' ? true : originalWrite(chunk, ...rest));
  try {
    const program = new Command().exitOverride();
    registerFacelessReelsCommand(program);
    await program.parseAsync(argv, { from: 'user' });
  } finally {
    globalThis.fetch = originalFetch;
    (process.stdout as any).write = originalWrite;
    if (originalKey === undefined) delete process.env.GENFIRE_API_KEY;
    else process.env.GENFIRE_API_KEY = originalKey;
    if (originalBase === undefined) delete process.env.GENFIRE_API_BASE_URL;
    else process.env.GENFIRE_API_BASE_URL = originalBase;
  }
  return calls;
}

const createCall = (calls: Captured[]) => calls.find((c) => c.method === 'POST' && c.url.endsWith('/faceless-reels/subscriptions'));

test('subscriptions create --enabled sends enabled: true', async () => {
  const call = createCall(await runCli(['faceless-reels', 'subscriptions', 'create', '--label', 'Facts', '--enabled']));
  assert.ok(call, 'POST /faceless-reels/subscriptions was sent');
  assert.equal(call!.body.enabled, true);
});

test('subscriptions create --disabled still sends enabled: false', async () => {
  const call = createCall(await runCli(['faceless-reels', 'subscriptions', 'create', '--label', 'Facts', '--disabled']));
  assert.equal(call!.body.enabled, false);
});

test('subscriptions create without a flag leaves enabled to the server default (paused)', async () => {
  const call = createCall(await runCli(['faceless-reels', 'subscriptions', 'create', '--label', 'Facts']));
  assert.equal('enabled' in call!.body, false);
});

test('subscriptions create refuses --enabled with --disabled and sends nothing', async () => {
  const calls: Captured[] = [];
  await assert.rejects(() => runCli(['faceless-reels', 'subscriptions', 'create', '--enabled', '--disabled'], calls), /not both/);
  assert.equal(calls.length, 0);
});

test('the create help says new channels start paused unless --enabled', () => {
  const program = new Command();
  registerFacelessReelsCommand(program);
  const create = program.commands.find((c) => c.name() === 'faceless-reels')!
    .commands.find((c) => c.name() === 'subscriptions')!
    .commands.find((c) => c.name() === 'create')!;
  const help = create.helpInformation();
  assert.match(help, /--enabled/);
  assert.match(help, /paused unless/i);
});
