import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Command } from 'commander';
import { CliError } from '../errors.js';
import { contractSchema, describeCommand, findCommand, registerSchemaCommand } from './schema.js';
import { registerRunsCommand } from './runs.js';
import { registerMcpCommand } from './mcp.js';

// `genfire schema` lets an agent learn commands and flags as data instead of
// scraping --help. These tests drive the real commander tree.

function program(): Command {
  const root = new Command('genfire').exitOverride().option('--json', 'JSON output');
  registerRunsCommand(root);
  registerMcpCommand(root);
  const secret = root.command('secret', { hidden: true }).description('flag-gated');
  secret.command('thing').description('hidden child');
  registerSchemaCommand(root);
  return root;
}

async function capture(argv: string[]): Promise<unknown> {
  const original = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    await program().parseAsync(argv, { from: 'user' });
  } finally {
    process.stdout.write = original;
  }
  return JSON.parse(out);
}

test('a command path describes its arguments and flags', () => {
  const root = program();
  const wait = findCommand(root, ['runs', 'wait']);
  assert.ok(wait);
  const described = describeCommand(wait);
  assert.equal(described.path, 'runs wait');
  assert.match(described.usage, /^genfire runs wait /);
  assert.equal(described.arguments[0].variadic, true);
  assert.ok(described.options.some((o) => o.long === '--wait-timeout' && o.takes_value));
});

test('the contract block lists every exit code, the error shape and the agent env vars', () => {
  const base = contractSchema(program()) as { exit_codes: Record<string, string>; error_shape: { example: { error: Record<string, unknown> } }; non_interactive: { agent_env_vars: unknown[] } };
  assert.deepEqual(Object.keys(base.exit_codes).map(Number).sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
  for (const key of ['code', 'message', 'suggestion', 'exit_code']) assert.ok(key in base.error_shape.example.error, key);
  assert.ok(base.non_interactive.agent_env_vars.length > 0);
});

test('genfire schema prints every visible command; hidden ones only with --all', async () => {
  const all = await capture(['schema']) as { commands: Array<{ path: string }> };
  const paths = all.commands.map((c) => c.path);
  assert.ok(paths.includes('runs') && paths.includes('mcp'));
  assert.ok(!paths.includes('secret'), 'hidden command leaked');
  const withHidden = await capture(['schema', '--all']) as { commands: Array<{ path: string }> };
  assert.ok(withHidden.commands.some((c) => c.path === 'secret'));
});

test('genfire schema <path> prints that command; an unknown path is a usage error (exit 2)', async () => {
  const one = await capture(['schema', 'mcp', 'setup']) as { command: { path: string; options: Array<{ long?: string }> } };
  assert.equal(one.command.path, 'mcp setup');
  assert.ok(one.command.options.some((o) => o.long === '--dry-run'));
  await assert.rejects(capture(['schema', 'nope']), (err: unknown) => err instanceof CliError && err.exitCode === 2 && err.code === 'unknown_command');
  await assert.rejects(capture(['schema', 'secret']), (err: unknown) => err instanceof CliError && err.exitCode === 2);
});
