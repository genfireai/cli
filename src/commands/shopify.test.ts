import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { setGlobalFlags } from '../output.js';
import { registerShopifyCommand } from './shopify.js';

// Shopify goes straight through publicApiRequest (the pinned SDK has no
// Shopify methods), so these drive the real commander wiring against a stubbed
// fetch and pin method, path and body. Nothing reaches the network.

interface Captured { url: string; method: string; body: any; headers: Record<string, string> }
interface Reply { status: number; body: unknown }

const BASE = 'https://api.example.test/v1';
const APPROVE_URL = 'https://genfire.ai/dashboard/firestation/shopify?plan=plan_1';

const reply = (status: number, body: unknown): Reply => ({ status, body });
const isReply = (v: unknown): v is Reply => typeof v === 'object' && v !== null && 'status' in v && 'body' in v && Object.keys(v).length === 2;

interface Ran { calls: Captured[]; out: string; error?: any }

/** Drive argv against a stubbed fetch. Never throws: a failure comes back as `error`, with what was sent and printed before it. */
async function runCli(argv: string[], answer: (c: Captured) => unknown): Promise<Ran> {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GENFIRE_API_KEY;
  const originalBase = process.env.GENFIRE_API_BASE_URL;
  const originalWrite = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  const calls: Captured[] = [];
  let out = '';
  let error: any;
  process.env.GENFIRE_API_KEY = 'test-key';
  process.env.GENFIRE_API_BASE_URL = BASE;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const raw = init.body;
    const c: Captured = {
      url: String(url),
      method: String(init.method ?? 'GET'),
      body: typeof raw === 'string' ? JSON.parse(raw) : raw,
      headers: (init.headers ?? {}) as Record<string, string>,
    };
    calls.push(c);
    const produced = answer(c);
    const { status, body } = isReply(produced) ? produced : reply(200, produced);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
  // The test runner reports to the parent over stdout (as Buffers): capture only
  // the CLI's own string output and pass everything else through.
  (process.stdout as any).write = (chunk: any, ...rest: any[]) => {
    if (typeof chunk === 'string') { out += chunk; return true; }
    return originalWrite(chunk, ...rest);
  };
  (process.stderr as any).write = (chunk: any, ...rest: any[]) => (typeof chunk === 'string' ? true : originalErr(chunk, ...rest));
  try {
    const program = new Command().exitOverride();
    registerShopifyCommand(program);
    await program.parseAsync(argv, { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    (process.stdout as any).write = originalWrite;
    (process.stderr as any).write = originalErr;
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GENFIRE_API_KEY;
    else process.env.GENFIRE_API_KEY = originalKey;
    if (originalBase === undefined) delete process.env.GENFIRE_API_BASE_URL;
    else process.env.GENFIRE_API_BASE_URL = originalBase;
  }
  return { calls, out, error };
}

async function runOk(argv: string[], answer: (c: Captured) => unknown): Promise<Ran> {
  const ran = await runCli(argv, answer);
  if (ran.error) throw ran.error;
  return ran;
}

async function runFail(argv: string[], answer: (c: Captured) => unknown, check: (e: any) => boolean): Promise<Ran> {
  const ran = await runCli(argv, answer);
  assert.ok(ran.error, `expected ${argv.join(' ')} to fail`);
  assert.ok(check(ran.error), `unexpected error: ${ran.error?.code} ${ran.error?.message}`);
  return ran;
}

function proposal(over: Record<string, unknown> = {}) {
  return {
    object: 'shopify_plan', plan_id: 'plan_1', status: 'draft', hold_for_review: false,
    products: [{ product_id: '111', title: 'Ceramic mug', changed_fields: ['title', 'descriptionHtml'], images: 2, rationale: 'Clearer title.' }],
    images: 2, estimated_credits: 24, credit_ceiling: 30, approve_url: APPROVE_URL,
    ...over,
  };
}

function planView(over: Record<string, unknown> = {}) {
  return {
    object: 'shopify_plan', plan_id: 'plan_1', status: 'approved', hold_for_review: false, released: false,
    steps_total: 1, steps_done: 0, published: 0, held_for_review: 0, conflicts: 0, failed: 0,
    credits_spent: 0, credit_ceiling: 30, results: [], approve_url: null, created_at: '2026-12-03T10:00:00.000Z',
    ...over,
  };
}

const approvalRequired = (verb: string) => reply(403, {
  type: 'https://genfire.ai/docs/errors#shopify_approval_required', title: 'Merchant approval required', status: 403,
  detail: `A plan is ${verb}d by the merchant in Genfire, or by an API key they created. Open approve_url to review and ${verb} it.`,
  code: 'shopify_approval_required', request_id: 'req_1', plan_id: 'plan_1', approve_url: APPROVE_URL,
});

test('shopify is hidden and has the full verb set', () => {
  const program = new Command();
  registerShopifyCommand(program);
  const cmd = program.commands.find((c) => c.name() === 'shopify')!;
  assert.ok(cmd);
  assert.equal((cmd as any)._hidden, true);
  assert.deepEqual(cmd.commands.map((c) => c.name()), [
    'stores', 'products', 'product', 'plan', 'campaign', 'plans', 'campaigns', 'status', 'approve', 'release', 'run', 'discard',
  ]);
});

test('plan POSTs the products, images, instruction and --no-copy, then prints the approve_url', async () => {
  const { calls, out } = await runOk(
    ['shopify', 'plan', 'shop_1', '--products', '111, 222,', '--images', '2', '--instruction', 'warmer tone', '--no-copy'],
    () => proposal(),
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${BASE}/shopify/stores/shop_1/plans`);
  assert.deepEqual(calls[0].body, { product_ids: ['111', '222'], images_per_product: 2, instruction: 'warmer tone', improve_copy: false });
  assert.ok(out.includes(APPROVE_URL), 'the approve link is printed');

  // Defaults: only the products are sent (the API defaults improve_copy to true, images to 0).
  const plain = await runOk(['shopify', 'plan', 'shop/1', '--products', '111'], () => proposal());
  assert.equal(plain.calls[0].url, `${BASE}/shopify/stores/shop%2F1/plans`);
  assert.deepEqual(plain.calls[0].body, { product_ids: ['111'] });
});

test('plan refuses bad --images and an empty --products before any request', async () => {
  const tooMany = await runFail(['shopify', 'plan', 'shop_1', '--products', '111', '--images', '5'], () => proposal(), (e) => e.code === 'invalid_argument');
  assert.equal(tooMany.calls.length, 0);
  const empty = await runFail(['shopify', 'plan', 'shop_1', '--products', ' , '], () => proposal(), (e) => e.code === 'invalid_argument');
  assert.equal(empty.calls.length, 0);
});

test('campaign POSTs every flag under its wire name, then prints the approve_url', async () => {
  const { calls, out } = await runOk([
    'shopify', 'campaign', 'shop_1', '--name', 'Spring sale', '--products', '111,222', '--discount', '20', '--store-wide',
    '--once-per-customer', '--starts', '2026-12-10T09:00:00Z', '--ends', '2026-12-17T09:00:00Z', '--images', '1',
    '--instruction', 'pastel', '--no-copy', '--post-to', 'instagram, facebook:123', '--caption', 'Spring is here',
    '--post-at', '2026-12-10T10:00:00Z', '--extra-images', 'https://cdn.example.test/a.png',
  ], () => proposal({
    campaign: {
      name: 'Spring sale', starts_at: '2026-12-10T09:00:00Z', ends_at: '2026-12-17T09:00:00Z',
      discount: { percentage: 20, code: 'SPRING-K7QX', applies_to: 'every product' },
      posts: { accounts: ['instagram', 'facebook:123'], caption: 'Spring is here. Code SPRING-K7QX', scheduled_at: '2026-12-10T10:00:00.000Z' },
    },
  }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${BASE}/shopify/stores/shop_1/campaigns`);
  assert.deepEqual(calls[0].body, {
    name: 'Spring sale', product_ids: ['111', '222'], discount_percent: 20, store_wide: true, applies_once_per_customer: true,
    starts_at: '2026-12-10T09:00:00Z', ends_at: '2026-12-17T09:00:00Z', images_per_product: 1, instruction: 'pastel',
    improve_copy: false, post_to: ['instagram', 'facebook:123'], caption: 'Spring is here',
    scheduled_at: '2026-12-10T10:00:00Z', extra_image_urls: ['https://cdn.example.test/a.png'],
  });
  assert.ok(out.includes(APPROVE_URL), 'the approve link is printed');
  assert.ok(out.includes('SPRING-K7QX'), 'the discount code is shown');

  const minimal = await runOk(['shopify', 'campaign', 'shop_1', '--name', 'Flash', '--discount', '15'], () => proposal());
  assert.deepEqual(minimal.calls[0].body, { name: 'Flash', discount_percent: 15 });
});

test('campaign refuses a fractional or out-of-range --discount before any request', async () => {
  for (const bad of ['12.5', '0', '101', 'ten']) {
    const seen = await runFail(['shopify', 'campaign', 'shop_1', '--name', 'X', '--discount', bad], () => proposal(), (e) => e.code === 'invalid_argument');
    assert.equal(seen.calls.length, 0, bad);
  }
});

test('run POSTs {} to /run and says whether anything was queued', async () => {
  const started = await runOk(['shopify', 'run', 'plan_1'], () => reply(202, planView({ status: 'executing', queued: true })));
  assert.deepEqual(started.calls.map((c) => [c.method, c.url, c.body]), [['POST', `${BASE}/shopify/plans/plan_1/run`, {}]]);
  assert.match(started.out, /Started/);

  const idle = await runOk(['shopify', 'run', 'plan_1'], () => planView({ status: 'draft', approve_url: APPROVE_URL, queued: false }));
  assert.match(idle.out, /Nothing to run/);
  assert.ok(idle.out.includes(APPROVE_URL), 'a draft points at its approval page');
});

test('approve with an OAuth session: 403 shopify_approval_required prints the approve_url and fails', async () => {
  const seen = await runFail(
    ['shopify', 'approve', 'plan_1'],
    () => approvalRequired('approve'),
    (e) => e.code === 'shopify_approval_required' && String(e.message).includes(APPROVE_URL) && e.exitCode === 1,
  );
  assert.deepEqual(seen.calls.map((c) => [c.method, c.url, c.body]), [['POST', `${BASE}/shopify/plans/plan_1/approve`, {}]]);
  assert.ok(seen.out.includes(APPROVE_URL), 'the approve link is printed on stdout');
  assert.match(seen.out, /needs the merchant to approve it/);

  // --json: the link is machine-readable on stdout.
  setGlobalFlags({ json: true });
  try {
    const json = await runFail(['shopify', 'approve', 'plan_1'], () => approvalRequired('approve'), (e) => e.code === 'shopify_approval_required');
    const printed = JSON.parse(json.out);
    assert.equal(printed.object, 'shopify_approval_required');
    assert.equal(printed.approve_url, APPROVE_URL);
    assert.equal(printed.plan_id, 'plan_1');
  } finally {
    setGlobalFlags({});
  }
});

test('release gets the same 403 handling; other 403s pass through untouched', async () => {
  const seen = await runFail(['shopify', 'release', 'plan_1'], () => approvalRequired('release'), (e) => e.code === 'shopify_approval_required');
  assert.deepEqual(seen.calls.map((c) => [c.method, c.url]), [['POST', `${BASE}/shopify/plans/plan_1/release`]]);
  assert.ok(seen.out.includes(APPROVE_URL));

  const scope = await runFail(
    ['shopify', 'approve', 'plan_1'],
    () => reply(403, { status: 403, code: 'insufficient_scope', detail: 'This plan posts to social accounts, so approving it also needs the social:write scope.' }),
    (e) => e.code === 'insufficient_scope',
  );
  assert.equal(scope.out, '', 'nothing about approval links is printed for a scope error');
});

test('approve with an API key: 202 and the plan is started', async () => {
  const { calls, out } = await runOk(['shopify', 'approve', 'plan_1'], () => reply(202, planView({ status: 'approved', queued: true })));
  assert.deepEqual(calls.map((c) => [c.method, c.url, c.body]), [['POST', `${BASE}/shopify/plans/plan_1/approve`, {}]]);
  assert.match(out, /Approved/);
});

test('reads and discard hit the right routes', async () => {
  const stores = await runOk(['shopify', 'stores'], () => ({ object: 'list', data: [] }));
  const products = await runOk(['shopify', 'products', 'shop_1', '-q', 'blue mug', '--limit', '5', '--in-stock'], () => ({ object: 'list', data: [], has_more: false }));
  const product = await runOk(['shopify', 'product', 'shop_1', '111'], () => ({
    object: 'shopify_product', product_id: '111', title: 'Ceramic mug', status: 'ACTIVE', product_type: null, total_inventory: 3,
    price: '18.00', image_url: null, description_html: '<p>Hand made</p>', vendor: null, tags: [], seo_title: null,
    seo_description: null, images: [], variants: [], updated_at: null,
  }));
  const plans = await runOk(['shopify', 'plans', 'shop_1', '--limit', '10'], () => ({ object: 'list', data: [planView()] }));
  const campaigns = await runOk(['shopify', 'campaigns', 'shop_1'], () => ({ object: 'list', data: [] }));
  const status = await runOk(['shopify', 'status', 'plan_1'], () => planView({ status: 'draft', approve_url: APPROVE_URL }));
  const discard = await runOk(['shopify', 'discard', 'plan_1'], () => planView({ status: 'cancelled' }));
  assert.deepEqual(
    [stores, products, product, plans, campaigns, status, discard].map((r) => r.calls.map((c) => `${c.method} ${c.url}`)),
    [
      [`GET ${BASE}/shopify/stores`],
      [`GET ${BASE}/shopify/stores/shop_1/products?query=blue%20mug&limit=5&in_stock_only=true`],
      [`GET ${BASE}/shopify/stores/shop_1/products/111`],
      [`GET ${BASE}/shopify/stores/shop_1/plans?limit=10`],
      [`GET ${BASE}/shopify/stores/shop_1/campaigns`],
      [`GET ${BASE}/shopify/plans/plan_1`],
      [`POST ${BASE}/shopify/plans/plan_1/cancel`],
    ],
  );
  assert.deepEqual(discard.calls[0].body, {});
  assert.ok(status.out.includes(APPROVE_URL), 'a draft status shows where to approve it');
});

test('the command never opens a browser by itself', () => {
  const source = readFileSync(new URL('./shopify.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from 'open'|import\('open'\)/);
});
