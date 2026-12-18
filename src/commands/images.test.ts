import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { CliError } from '../errors.js';
import { setGlobalFlags } from '../output.js';
import { buildCameraAnglesBody, buildCharacterSheetBody, buildExpandBody, imageOutputFiles, parsePadding, registerImagesCommand } from './images.js';

// Drives the real commander wiring against a stubbed fetch, so these pin the
// WIRE shape each images command sends (route, Idempotency-Key, body) per the
// WS-G1 /v1 contract, plus the --estimate / --max-credits / --quote flow.

interface Call { url: string; method: string; headers: Record<string, string>; body: any }

const API = 'https://api.example.test/v1';
const IMG = 'https://cdn.example.test/cat.png';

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
  // The command's own output (strings) is captured; anything else is the test
  // runner's serialized stream and goes through untouched — eating it, or
  // interleaving text into it, breaks the report.
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (typeof chunk !== 'string') return (originalOut as (...args: unknown[]) => boolean)(chunk, ...rest);
    stdout += chunk;
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  setGlobalFlags({ json: Boolean(opts.json) });
  try {
    const program = new Command().exitOverride();
    registerImagesCommand(program);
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

const completedExpand = {
  id: 'run_1', object: 'run', status: 'completed', capability: 'image_editing',
  output: {
    images: [{ url: 'https://cdn.example.test/out.png', width: 1920, height: 1080 }],
    image_url: 'https://cdn.example.test/out.png',
    canvas: { width: 1920, height: 1080 }, original: { x: 420, y: 0, width: 1080, height: 1080 }, notes: [],
  },
};

const estimate = (credits: number) => ({ object: 'cost_estimate', capability: 'image_editing', credits, unit: 'total', breakdown: {}, quote_id: 'q_1', quote_token: 'qt_1', expires_at: '2026-12-17T12:00:00.000Z' });

test('images expand posts the contract body with the caller\'s Idempotency-Key and team', async () => {
  const { calls, error } = await runCli(
    ['images', 'expand', IMG, '--aspect-ratio', '16:9', '--anchor', 'Left', '--prompt', '  a quiet beach  ', '--team', 'team_1', '--idempotency-key', 'key_1', '--no-download'],
    () => json(completedExpand, 201),
  );
  assert.equal(error, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${API}/images/expand`);
  assert.equal(calls[0].headers['Idempotency-Key'], 'key_1');
  assert.deepEqual(calls[0].body, { image_url: IMG, aspect_ratio: '16:9', anchor: 'left', prompt: 'a quiet beach', team_id: 'team_1' });
});

test('images expand mints a fresh Idempotency-Key per submit when none is given', async () => {
  const first = await runCli(['images', 'expand', IMG, '--no-download'], () => json(completedExpand, 201));
  const second = await runCli(['images', 'expand', IMG, '--no-download'], () => json(completedExpand, 201));
  const a = first.calls[0].headers['Idempotency-Key'];
  const b = second.calls[0].headers['Idempotency-Key'];
  assert.ok(a && b && a !== b);
  assert.deepEqual(first.calls[0].body, { image_url: IMG });
});

test('images expand --estimate prices the same body on /estimate-cost, unkeyed, and starts nothing', async () => {
  const { calls, stdout, error } = await runCli(
    ['images', 'expand', IMG, '--padding', '0,25%', '--zoom-out', '2', '--estimate'],
    () => json(estimate(12)),
    { json: true },
  );
  assert.equal(error, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${API}/images/expand/estimate-cost`);
  assert.ok(!('Idempotency-Key' in calls[0].headers));
  assert.deepEqual(calls[0].body, { image_url: IMG, padding: { top: 0, right: 0.25, bottom: 0, left: 0.25 }, zoom_out: 2 });
  assert.equal(JSON.parse(stdout).quote_token, 'qt_1');
});

test('--max-credits below the price refuses before submitting (exit 4); at or above it submits with that quote', async () => {
  const over = await runCli(['images', 'expand', IMG, '--max-credits', '10', '--no-download'], () => json(estimate(12)));
  assert.ok(over.error instanceof CliError);
  assert.equal((over.error as CliError).code, 'max_credits_exceeded');
  assert.equal((over.error as CliError).exitCode, 4);
  assert.deepEqual(over.calls.map((c) => c.url), [`${API}/images/expand/estimate-cost`]);

  const under = await runCli(['images', 'expand', IMG, '--max-credits', '12', '--no-download'], (call) =>
    call.url.endsWith('/estimate-cost') ? json(estimate(12)) : json(completedExpand, 201));
  assert.equal(under.error, null);
  assert.deepEqual(under.calls.map((c) => c.url), [`${API}/images/expand/estimate-cost`, `${API}/images/expand`]);
  assert.equal(under.calls[1].body.quote_token, 'qt_1');
  assert.ok(under.calls[1].headers['Idempotency-Key']);
});

test('--quote is sent as quote_token; a non-number --max-credits is a usage error before any request', async () => {
  const quoted = await runCli(['images', 'expand', IMG, '--quote', 'qt_9', '--no-download'], () => json(completedExpand, 201));
  assert.equal(quoted.calls[0].body.quote_token, 'qt_9');
  const bad = await runCli(['images', 'expand', IMG, '--max-credits', 'lots'], () => json({}));
  assert.equal((bad.error as CliError).exitCode, 2);
  assert.equal(bad.calls.length, 0);
});

test('a queued expand is polled to completion and its picture saved once (images[] and image_url are the same file)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'genfire-expand-'));
  try {
    const { calls, error } = await runCli(['images', 'expand', IMG, '-o', dir, '--wait-interval', '10ms'], (call) => {
      if (call.method === 'POST') return json({ ...completedExpand, status: 'queued', output: null }, 202);
      if (call.url.startsWith(`${API}/runs/run_1`)) return json(completedExpand);
      return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 });
    });
    assert.equal(error, null);
    assert.ok(calls.some((c) => c.method === 'GET' && c.url.startsWith(`${API}/runs/run_1`)));
    assert.equal(calls.filter((c) => c.url === 'https://cdn.example.test/out.png').length, 1);
    assert.deepEqual(await readdir(dir), ['expanded.png']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('images character-sheet needs a reference or a description (usage error, nothing sent)', async () => {
  const { calls, error } = await runCli(['images', 'character-sheet', '--quality', 'high'], () => json({}));
  assert.ok(error instanceof CliError);
  assert.equal((error as CliError).code, 'missing_input');
  assert.equal((error as CliError).exitCode, 2);
  assert.equal(calls.length, 0);
});

test('images character-sheet posts refs, description, notes, quality and project', async () => {
  const refs = ['https://cdn.example.test/a.png', 'https://cdn.example.test/b.png'];
  const { calls, error } = await runCli(
    ['images', 'character-sheet', ...refs, '--description', 'A fox detective', '--notes', 'scar on the left ear', '--quality', 'HIGH', '--project', 'col_1', '--no-wait'],
    () => json({ id: 'run_2', object: 'run', status: 'queued', capability: 'image_generation', output: null }, 202),
    { json: true },
  );
  assert.equal(error, null);
  assert.equal(calls[0].url, `${API}/images/character-sheets`);
  assert.ok(calls[0].headers['Idempotency-Key']);
  assert.deepEqual(calls[0].body, { image_urls: refs, description: 'A fox detective', notes: 'scar on the left ear', quality: 'high', project_id: 'col_1' });
});

test('images camera-angles posts the angles and, with --no-wait, prints the batch', async () => {
  const batch = { id: 'batch_1', object: 'batch', status: 'queued', total_items: 2, completed_items: 0, failed_items: 0, angles: ['low angle', 'top down'] };
  const { calls, stdout, error } = await runCli(
    ['images', 'camera-angles', IMG, '--angle', 'low angle', '--angle', ' top down ', '--no-wait'],
    () => json(batch, 202),
    { json: true },
  );
  assert.equal(error, null);
  assert.equal(calls[0].url, `${API}/images/camera-angles`);
  assert.ok(calls[0].headers['Idempotency-Key']);
  assert.deepEqual(calls[0].body, { image_url: IMG, angles: ['low angle', 'top down'] });
  assert.equal(JSON.parse(stdout).id, 'batch_1');
});

test('images camera-angles waits for the batch and reports each angle', async () => {
  const created = { id: 'batch_1', object: 'batch', status: 'queued', total_items: 2, completed_items: 0, failed_items: 0, angles: ['wide', 'close'] };
  const done = { ...created, status: 'partial', completed_items: 1, failed_items: 1 };
  const items = {
    object: 'list',
    data: [
      { id: 'bi_0', object: 'batch_item', batch_id: 'batch_1', index: 0, custom_id: null, status: 'completed', output: { images: [{ url: 'https://cdn.example.test/wide.png' }] }, error: null },
      { id: 'bi_1', object: 'batch_item', batch_id: 'batch_1', index: 1, custom_id: null, status: 'failed', output: null, error: { code: 'provider_error', message: 'nope' } },
    ],
  };
  const { calls, stdout, error } = await runCli(['images', 'camera-angles', IMG, '--count', '2', '--no-download', '--wait-interval', '10ms'], (call) => {
    if (call.method === 'POST') return json(created, 202);
    if (call.url.includes('/batches/batch_1/items')) return json(items);
    return json(done);
  }, { json: true });
  assert.equal(error, null);
  assert.deepEqual(calls[0].body, { image_url: IMG, count: 2 });
  const printed = JSON.parse(stdout);
  assert.equal(printed.batch.status, 'partial');
  assert.deepEqual(printed.angles, ['wide', 'close']);
  assert.equal(printed.items.length, 2);
  assert.deepEqual(printed.downloaded_to, []);
});

test('body builders and parsers', () => {
  assert.deepEqual(parsePadding('100'), { top: 100, right: 100, bottom: 100, left: 100 });
  assert.deepEqual(parsePadding('10, 20'), { top: 10, right: 20, bottom: 10, left: 20 });
  assert.deepEqual(parsePadding('1,2,3'), { top: 1, right: 2, bottom: 3, left: 2 });
  assert.deepEqual(parsePadding('0 256px 0 50%'), { top: 0, right: 256, bottom: 0, left: 0.5 });
  assert.throws(() => parsePadding('wide'), CliError);
  assert.throws(() => parsePadding('1,2,3,4,5'), CliError);
  assert.throws(() => buildExpandBody(IMG, { zoomOut: 'big' }), CliError);
  assert.deepEqual(buildCameraAnglesBody(IMG, { angle: [' ', 'over the shoulder'] }), { image_url: IMG, angles: ['over the shoulder'] });
  assert.throws(() => buildCameraAnglesBody(IMG, { count: '0' }), CliError);
  assert.throws(() => buildCameraAnglesBody(IMG, { count: '2.5' }), CliError);
  assert.deepEqual(buildCharacterSheetBody([], { description: ' A robot ' }), { description: 'A robot' });
  assert.deepEqual(
    imageOutputFiles({ output: { images: [{ url: 'https://x.test/a.webp' }, 'https://x.test/b.png'], image_url: 'https://x.test/a.webp' } }, 'sheet'),
    [{ url: 'https://x.test/a.webp', suggestedName: 'sheet.webp' }, { url: 'https://x.test/b.png', suggestedName: 'sheet-2.png' }],
  );
});

test('the images group registers its three tools', () => {
  const program = new Command();
  registerImagesCommand(program);
  const images = program.commands.find((c) => c.name() === 'images');
  assert.deepEqual(images?.commands.map((c) => c.name()).sort(), ['camera-angles', 'character-sheet', 'expand']);
  for (const command of images?.commands ?? []) {
    const flags = command.options.map((o) => o.long);
    for (const flag of ['--estimate', '--quote', '--max-credits', '--team', '--idempotency-key', '--no-wait']) {
      assert.ok(flags.includes(flag), `${command.name()} lacks ${flag}`);
    }
  }
});
