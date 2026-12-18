import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GenFireApiError } from '@genfire/sdk';
import { EXIT_CODES, EXIT_CODE_MEANINGS, classifyError, detectAgent, exitCodeFor, isNonInteractive, suggestionFor } from './agentContract.js';
import { CliError, errorEnvelope, exitCodeOf, formatError } from './errors.js';

// The agent contract: one exit code per failure class, a typed JSON error
// with a recovery command, and non-interactive detection. Agents branch on
// these numbers, so each class is pinned here (never the copy).

test('every documented exit code has a meaning, and the codes are distinct', () => {
  const codes = Object.values(EXIT_CODES);
  assert.deepEqual([...new Set(codes)].sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
  for (const code of codes) assert.ok(EXIT_CODE_MEANINGS[code], `exit ${code} has no meaning`);
});

test('error codes map to their class: auth 3, credits 4, blocked 5, timeout 6, not found 7, usage 2', () => {
  const cases: Array<[string, number | undefined, number]> = [
    ['not_authenticated', 401, EXIT_CODES.auth],
    ['insufficient_scope', 403, EXIT_CODES.auth],
    ['insufficient_credits', 402, EXIT_CODES.insufficient_credits],
    ['team_pool_insufficient', 402, EXIT_CODES.insufficient_credits],
    ['content_policy_violation', 422, EXIT_CODES.blocked],
    ['agent_api_not_enabled', 404, EXIT_CODES.blocked],
    ['wait_timeout', undefined, EXIT_CODES.timeout],
    ['upstream_timeout', 504, EXIT_CODES.timeout],
    ['run_not_found', 404, EXIT_CODES.not_found],
    ['run_deleted', undefined, EXIT_CODES.not_found],
    ['invalid_aspect_ratio', 400, EXIT_CODES.usage],
    ['prompt_required', 400, EXIT_CODES.usage],
    ['quote_mismatch', 409, EXIT_CODES.usage],
    ['commander.unknownOption', undefined, EXIT_CODES.usage],
    ['rate_limited', 429, EXIT_CODES.generic],
    ['internal_error', 500, EXIT_CODES.generic],
  ];
  for (const [code, status, expected] of cases) {
    assert.equal(exitCodeFor({ code, status }), expected, `${code} (${status}) → ${expected}`);
  }
});

test('status alone falls back by HTTP class', () => {
  assert.equal(classifyError({ status: 401 }), 'auth');
  assert.equal(classifyError({ status: 402 }), 'insufficient_credits');
  assert.equal(classifyError({ status: 403 }), 'blocked');
  assert.equal(classifyError({ status: 404 }), 'not_found');
  assert.equal(classifyError({ status: 504 }), 'timeout');
  assert.equal(classifyError({ status: 422 }), 'usage');
  assert.equal(classifyError({ status: 500 }), 'generic');
});

test('a run that failed is generic unless its code says policy, credits or timeout', () => {
  assert.equal(exitCodeFor({ code: 'invalid_input', status: 422, hasRun: true }), EXIT_CODES.generic);
  assert.equal(exitCodeFor({ code: 'model_error', hasRun: true }), EXIT_CODES.generic);
  assert.equal(exitCodeFor({ code: 'content_policy_violation', hasRun: true }), EXIT_CODES.blocked);
  assert.equal(exitCodeFor({ code: 'insufficient_credits', hasRun: true }), EXIT_CODES.insufficient_credits);
  assert.equal(exitCodeFor({ code: 'generation_timeout', hasRun: true }), EXIT_CODES.timeout);
});

test('every class carries a suggestion that names a genfire command', () => {
  for (const [code, status] of [
    ['not_authenticated', 401], ['insufficient_credits', 402], ['content_policy_violation', 422],
    ['wait_timeout', undefined], ['run_not_found', 404], ['invalid_prompt', 400], ['internal_error', 500],
  ] as Array<[string, number | undefined]>) {
    const exitCode = exitCodeFor({ code, status });
    const suggestion = suggestionFor({ code, status, runId: 'run_1', commandPath: 'generate image', exitCode });
    assert.match(suggestion, /genfire /, `${code}: ${suggestion}`);
  }
  // A timeout points at waiting on the same run, never at resubmitting.
  assert.match(suggestionFor({ code: 'wait_timeout', runId: 'run_1', exitCode: EXIT_CODES.timeout }), /genfire runs wait run_1/);
  // A usage error points at that command's help and schema.
  assert.match(suggestionFor({ code: 'invalid_prompt', commandPath: 'generate image', exitCode: EXIT_CODES.usage }), /genfire schema generate image/);
});

test('the JSON envelope is { error: { code, message, suggestion, exit_code } } and carries status and run_id', () => {
  const err = new GenFireApiError({ status: 402, code: 'insufficient_credits', detail: 'Not enough credits.', request_id: 'req_1' }, 402);
  const env = errorEnvelope(err, 'generate video');
  assert.equal(env.error.code, 'insufficient_credits');
  assert.equal(env.error.exit_code, EXIT_CODES.insufficient_credits);
  assert.equal(env.error.status, 402);
  assert.equal(typeof env.error.message, 'string');
  assert.match(env.error.suggestion, /genfire credits/);

  const cli = errorEnvelope(new CliError('Run failed', 'content_policy_violation', undefined, 'run_9'), 'runs get');
  assert.equal(cli.error.exit_code, EXIT_CODES.blocked);
  assert.equal(cli.error.run_id, 'run_9');
});

test('a CliError without an explicit exit code derives it from its code', () => {
  assert.equal(new CliError('x', 'not_authenticated').exitCode, EXIT_CODES.auth);
  assert.equal(new CliError('x', 'wait_timeout').exitCode, EXIT_CODES.timeout);
  assert.equal(new CliError('x', 'whatever', 2).exitCode, 2);
  assert.equal(exitCodeOf(new CliError('x', 'run_not_found')), EXIT_CODES.not_found);
  assert.equal(exitCodeOf(Object.assign(new Error('socket'), { code: 'ETIMEDOUT' })), EXIT_CODES.timeout);
  assert.equal(exitCodeOf(new Error('boom')), EXIT_CODES.generic);
});

test('commander help and version exit 0; a bad flag or a bare command group exits 2', () => {
  const commanderErr = (code: string, exitCode: number) => Object.assign(new Error(code), { code, exitCode, name: 'CommanderError' });
  assert.equal(formatError(commanderErr('commander.helpDisplayed', 0)).exitCode, 0);
  assert.equal(formatError(commanderErr('commander.version', 0)).exitCode, 0);
  assert.equal(formatError(commanderErr('commander.unknownOption', 1)).exitCode, 2);
  assert.equal(formatError(commanderErr('commander.missingArgument', 1)).exitCode, 2);
  assert.equal(formatError(commanderErr('commander.help', 1)).exitCode, 2);
});

test('detectAgent names the coding agent from its env var; a person gets null', () => {
  assert.equal(detectAgent({}), null);
  assert.ok(detectAgent({ CLAUDECODE: '1' }));
  assert.ok(detectAgent({ CODEX_SANDBOX: 'seatbelt' }));
  assert.ok(detectAgent({ GENFIRE_AGENT_MODE: '1' }));
  assert.ok(detectAgent({ CURSOR_EXTENSION_HOST_ROLE: 'agent-exec' }));
  assert.equal(detectAgent({ GENFIRE_AGENT_MODE: '0' }), null);
  assert.equal(detectAgent({ AI_AGENT: 'false' }), null);
});

test('non-interactive when there is no TTY, in CI, or under an agent', () => {
  const tty = { stdin: { isTTY: true }, stdout: { isTTY: true } };
  assert.equal(isNonInteractive({}, tty), false);
  assert.equal(isNonInteractive({}, { stdin: { isTTY: false }, stdout: { isTTY: true } }), true);
  assert.equal(isNonInteractive({}, { stdin: { isTTY: true }, stdout: {} }), true);
  assert.equal(isNonInteractive({ CI: 'true' }, tty), true);
  assert.equal(isNonInteractive({ CI: 'false' }, tty), false);
  assert.equal(isNonInteractive({ CLAUDECODE: '1' }, tty), true);
});
