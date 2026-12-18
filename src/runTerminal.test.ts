import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GenFireClient, type Run } from '@genfire/sdk';
import { EXIT_CODES } from './agentContract.js';
import { CliError } from './errors.js';
import { setGlobalFlags } from './output.js';
import { isTerminalRunStatus, reportRunCompletion, runExitCode, throttleTicks, waitForRun } from './runHelpers.js';

// A run the user deletes while an agent waits on it comes back as status
// `deleted`. The waiters treated only completed/failed as terminal, so they
// polled a deleted run until the timeout. Every terminal status ends a wait,
// and each one has its own exit code.

function server(statuses: string[]) {
  const queue = [...statuses];
  const fetchImpl = (async () => {
    const status = queue.length > 1 ? queue.shift()! : queue[0];
    const body = { id: 'run_1', object: 'run', status, capability: 'video_generation', endpoint: 'videos.generations.create', created_at: '2026-12-17T00:00:00Z' };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
  return new GenFireClient({ apiKey: 'k', baseUrl: 'https://api.example.test/v1', fetch: fetchImpl });
}

test('deleted, failed, completed and cancelled are terminal; queued and processing are not', () => {
  for (const status of ['completed', 'failed', 'deleted', 'cancelled', 'canceled']) assert.ok(isTerminalRunStatus(status), status);
  for (const status of ['queued', 'processing', 'completing', '', null, undefined]) assert.ok(!isTerminalRunStatus(status), String(status));
});

test('waitForRun stops on a deleted run instead of polling to the timeout', async () => {
  const client = server(['processing', 'deleted']);
  const started = Date.now();
  const run = await waitForRun(client, 'run_1', { intervalMs: 1, longPoll: false, timeoutMs: 5_000 });
  assert.equal(String(run.status), 'deleted');
  assert.ok(Date.now() - started < 2_000);
});

test('runExitCode: completed 0, deleted 7, policy 5, credits 4, timeout 6, other failures 1', () => {
  const run = (status: string, code?: string) => ({ status, error: code ? { code, message: 'x' } : null }) as unknown as Run;
  assert.equal(runExitCode(run('completed')), EXIT_CODES.ok);
  assert.equal(runExitCode(run('deleted')), EXIT_CODES.not_found);
  assert.equal(runExitCode(run('failed', 'content_policy_violation')), EXIT_CODES.blocked);
  assert.equal(runExitCode(run('failed', 'insufficient_credits')), EXIT_CODES.insufficient_credits);
  assert.equal(runExitCode(run('failed', 'generation_timeout')), EXIT_CODES.timeout);
  assert.equal(runExitCode(run('failed', 'model_error')), EXIT_CODES.generic);
  assert.equal(runExitCode(run('failed')), EXIT_CODES.generic);
});

test('reportRunCompletion: a deleted run fails with exit 7; under --json it sets the exit code', () => {
  const deleted = { id: 'run_1', status: 'deleted', error: null, output: null } as unknown as Run;
  setGlobalFlags({});
  assert.throws(() => reportRunCompletion(deleted, []), (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.not_found && err.code === 'run_deleted');

  const original = process.stdout.write.bind(process.stdout);
  const previousExit = process.exitCode;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    setGlobalFlags({ json: true });
    reportRunCompletion({ id: 'run_2', status: 'failed', error: { code: 'content_policy_violation', message: 'refused' }, output: null } as unknown as Run, []);
    assert.equal(process.exitCode, EXIT_CODES.blocked);
  } finally {
    process.stdout.write = original;
    process.exitCode = previousExit;
    setGlobalFlags({});
  }
});

test('throttleTicks: one tick per window off a TTY, terminal ticks always, every tick on a TTY', () => {
  const seen: number[] = [];
  const tick = throttleTicks<{ status: string }>((_run, ms) => seen.push(ms), false, 30_000)!;
  for (const ms of [0, 1_000, 10_000, 29_999, 30_000, 45_000, 61_000]) tick({ status: 'processing' }, ms);
  tick({ status: 'completed' }, 62_000);
  assert.deepEqual(seen, [0, 30_000, 61_000, 62_000]);

  const all: number[] = [];
  const onTty = throttleTicks<{ status: string }>((_run, ms) => all.push(ms), true)!;
  for (const ms of [0, 1, 2]) onTty({ status: 'processing' }, ms);
  assert.deepEqual(all, [0, 1, 2]);
});
