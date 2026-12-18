import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Run } from '@genfire/sdk';
import { setGlobalFlags } from './output.js';
import { reportRunCompletion } from './runHelpers.js';
import { buildMcpServerEntry } from './commands/mcp.js';
import { claudeCodeAddArgs } from './mcpHosts.js';

// Two things an agent driving the CLI (Claude Code, a script, CI) depends on:
//  1. With --json, a run that ends `failed` prints its JSON AND exits non-zero.
//     The failure used to be a throw inside the pretty-print callback that
//     --json skips, so a failed render exited 0 and read as success.
//  2. --idempotency-key on every generate command, so a retry after a timeout
//     reuses the run already started instead of billing a second one.

const here = dirname(fileURLToPath(import.meta.url));

function captureStdout(fn: () => void): string {
  const original = process.stdout.write.bind(process.stdout);
  let out = '';
  (process.stdout as any).write = (chunk: any) => { out += String(chunk); return true; };
  try { fn(); } finally { (process.stdout as any).write = original; }
  return out;
}

const failedRun = {
  id: 'run_failed_1', object: 'run', status: 'failed', capability: 'video_generation',
  error: { code: 'generation_failed', message: 'The model could not render this clip.' },
} as unknown as Run;

test('--json: a failed run prints its JSON and sets exit code 1', () => {
  const before = process.exitCode;
  setGlobalFlags({ json: true });
  try {
    const out = captureStdout(() => reportRunCompletion(failedRun, []));
    const parsed = JSON.parse(out);
    assert.equal(parsed.run.status, 'failed');
    assert.equal(parsed.run.error.code, 'generation_failed');
    assert.equal(process.exitCode, 1);
  } finally {
    setGlobalFlags({});
    process.exitCode = before;
  }
});

test('--json: a completed run leaves the exit code alone', () => {
  const before = process.exitCode;
  process.exitCode = undefined;
  setGlobalFlags({ json: true });
  try {
    captureStdout(() => reportRunCompletion({ ...failedRun, status: 'completed', error: null } as unknown as Run, []));
    assert.equal(process.exitCode, undefined);
  } finally {
    setGlobalFlags({});
    process.exitCode = before;
  }
});

test('pretty mode: a failed run still throws (exit 1 through reportError)', () => {
  setGlobalFlags({});
  assert.throws(() => reportRunCompletion(failedRun, []), /could not render/);
});

test('every generate command takes --idempotency-key and sends it', () => {
  const src = readFileSync(join(here, 'commands', 'generate.ts'), 'utf8');
  assert.match(src, /\.option\('--idempotency-key <key>'/);
  // Generate commands go through idempotencyKeyOf(opts); only transcribe,
  // which has no commonOptions, still mints its own key.
  const minted = src.match(/idempotencyKey: randomUUID\(\)/g) || [];
  assert.equal(minted.length, 1);
  assert.ok((src.match(/idempotencyKey: idempotencyKeyOf\(opts\)/g) || []).length >= 14);
});

// `genfire mcp setup` wrote `{ transport: { type, url, headers } }` for Claude
// Desktop and Cursor: neither client reads that shape. Desktop's config file
// launches stdio servers only (so the entry runs the mcp-remote bridge, key in
// env), Cursor takes { url, headers }. Same shapes as installer/src/clients.js.
test('mcp setup: Claude Desktop entry runs the mcp-remote bridge with the key in env', () => {
  const entry = buildMcpServerEntry('claude-desktop', {
    transport: { type: 'http', url: 'https://mcp.genfire.ai/mcp', headers: { Authorization: 'Bearer old' } },
    env: { OTHER: '1' },
  }, 'gfa_live_x.y');
  assert.deepEqual(entry, {
    env: { OTHER: '1', GENFIRE_AUTH_HEADER: 'Bearer gfa_live_x.y' },
    command: 'npx',
    args: ['-y', 'mcp-remote', 'https://mcp.genfire.ai/mcp', '--transport', 'http-only', '--header', 'Authorization:${GENFIRE_AUTH_HEADER}'],
  });
  assert.ok(!JSON.stringify(entry.args).includes('gfa_live_x.y'), 'the key never rides in argv');
});

test('mcp setup: Cursor entry is { url, headers }', () => {
  const entry = buildMcpServerEntry('cursor', { transport: { type: 'http' } }, 'gfa_live_x.y');
  assert.deepEqual(entry, { url: 'https://mcp.genfire.ai/mcp', headers: { Authorization: 'Bearer gfa_live_x.y' } });
});

test('mcp setup: Claude Code is registered for every project (--scope user)', () => {
  // The host table moved to mcpHosts.ts; assert the argv it builds.
  const args = claudeCodeAddArgs('genfire', 'https://mcp.genfire.ai/mcp', { Authorization: 'Bearer k' });
  assert.deepEqual(args.slice(0, 8), ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'genfire', 'https://mcp.genfire.ai/mcp']);
  // `--header` is variadic in the claude CLI, so it must come after the name and URL.
  assert.deepEqual(args.slice(8), ['--header', 'Authorization: Bearer k']);
});
