import { GenFireApiError } from '@genfire/sdk';
import { EXIT_CODES, exitCodeFor, suggestionFor, type ErrorEnvelope } from './agentContract.js';

export class CliError extends Error {
  readonly code: string;
  /**
   * The process exit code. Passed explicitly, or derived from `code` (and the
   * API's HTTP `status` in `payload`) by the agent contract: 2 usage, 3 auth,
   * 4 credits, 5 blocked, 6 timeout, 7 not found, else 1.
   */
  readonly exitCode: number;
  /** The run an API error belongs to (problem+json `run_id`), when it names one. */
  readonly runId?: string;
  /**
   * The API's whole problem+json body, for errors from `publicApiRequest`.
   * Extension members ride here, e.g. a Shopify 403's `approve_url`.
   */
  readonly payload?: Record<string, unknown>;

  constructor(message: string, code = 'cli_error', exitCode?: number, runId?: string, payload?: Record<string, unknown>) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    const status = typeof payload?.status === 'number' ? (payload.status as number) : null;
    this.exitCode = exitCode ?? exitCodeFor({ code, status, hasRun: Boolean(runId) });
    if (runId) this.runId = runId;
    if (payload) this.payload = payload;
  }
}

/** A commander parse error (unknown flag, missing argument, …), duck-typed. */
interface CommanderLikeError {
  code: string;
  exitCode: number;
  message: string;
}

function isCommanderError(err: unknown): err is CommanderLikeError {
  return Boolean(
    err && typeof err === 'object' &&
    typeof (err as { code?: unknown }).code === 'string' &&
    (err as { code: string }).code.startsWith('commander.')
  );
}

/** Exit code for a commander error: help and --version are successes, the rest usage (2). */
export function commanderExitCode(err: { code: string; exitCode: number }): number {
  if (err.code === 'commander.helpDisplayed' || err.code === 'commander.version') return 0;
  if (err.code === 'commander.help') return err.exitCode === 0 ? 0 : EXIT_CODES.usage;
  return EXIT_CODES.usage;
}

/** HTTP status of an API error, when the error carries one. */
function statusOf(err: unknown): number | undefined {
  if (err instanceof GenFireApiError) return err.status;
  if (err instanceof CliError && typeof err.payload?.status === 'number') return err.payload.status as number;
  return undefined;
}

/** The exit code any thrown value maps to. */
export function exitCodeOf(err: unknown): number {
  if (err instanceof CliError) return err.exitCode;
  if (err instanceof GenFireApiError) {
    return exitCodeFor({ code: err.code, status: err.status, hasRun: Boolean(apiErrorRunId(err)) });
  }
  if (isCommanderError(err)) return commanderExitCode(err);
  if (err instanceof Error) {
    const code = String((err as { code?: unknown }).code ?? '');
    if (code === 'ETIMEDOUT' || err.name === 'TimeoutError') return EXIT_CODES.timeout;
  }
  return EXIT_CODES.generic;
}

/**
 * The typed error an agent reads under --json (one line on stderr):
 * `{"error":{"code","message","suggestion","exit_code",…}}`. `suggestion`
 * names the command that recovers, e.g. `genfire auth login`.
 */
export function errorEnvelope(err: unknown, commandPath?: string | null): ErrorEnvelope {
  const exitCode = exitCodeOf(err);
  const runId = apiErrorRunId(err);
  const status = statusOf(err);
  let code = 'cli_error';
  let message = String(err);
  if (err instanceof CliError || err instanceof GenFireApiError) {
    code = err.code || code;
    message = err.message;
  } else if (isCommanderError(err)) {
    code = err.code;
    message = err.message.replace(/^error:\s*/i, '');
  } else if (err instanceof Error) {
    const errno = (err as { code?: unknown }).code;
    code = typeof errno === 'string' && errno ? errno.toLowerCase() : 'unexpected_error';
    message = err.message;
  }
  const requestId = err instanceof GenFireApiError
    ? err.requestId
    : (err instanceof CliError && typeof err.payload?.request_id === 'string' ? (err.payload.request_id as string) : null);
  return {
    error: {
      code,
      message,
      suggestion: suggestionFor({ code, status, runId, commandPath, exitCode }),
      exit_code: exitCode,
      ...(status !== undefined ? { status } : {}),
      ...(runId ? { run_id: runId } : {}),
      ...(requestId ? { request_id: requestId } : {}),
    },
  };
}

/**
 * The `run_id` of an API problem+json body. A submit the model refuses
 * AFTER the run was created (a 422 input rejection) names that run, so the user
 * can look it up instead of being told only that "the request failed".
 */
export function apiErrorRunId(err: unknown): string | undefined {
  if (err instanceof CliError) return err.runId;
  if (err instanceof GenFireApiError) {
    const runId = (err.payload as { run_id?: unknown } | undefined)?.run_id;
    return typeof runId === 'string' && runId.trim() ? runId.trim() : undefined;
  }
  return undefined;
}

const SCOPE_HINT =
  'This token was issued without that scope. Run `genfire auth login` to re-authenticate with the current scope set.';

/**
 * What the CLI prints for an error, as lines (no trailing newlines) plus the
 * exit code. Pure, so the wording is testable without exiting the process.
 */
export function formatError(err: unknown, commandPath?: string | null): { lines: string[]; exitCode: number } {
  const exitCode = exitCodeOf(err);
  if (err instanceof CliError || err instanceof GenFireApiError) {
    const runId = apiErrorRunId(err);
    const lines = runId
      ? [`Run ${runId} failed: ${err.message} (${err.code})`, `Details: genfire runs get ${runId}`]
      : [err instanceof CliError
          ? `Error (${err.code}): ${err.message}`
          : `API error ${err.status} (${err.code}): ${err.message}`];
    // Tokens are minted with the scope set the CLI requested at login time, so
    // a token issued by an older CLI lacks scopes newer commands need
    // (webhooks, social, …). Re-authenticating re-mints it with the current
    // defaults. Commands on `publicApiRequest` (endpoints the pinned SDK lacks)
    // surface API errors as CliError, so this applies to both.
    if (err.code === 'insufficient_scope') {
      lines.push(SCOPE_HINT);
    } else {
      // The recovery step, unless the line above already says it.
      const { suggestion } = errorEnvelope(err, commandPath).error;
      if (!lines.some((line) => line.includes(suggestion))) lines.push(`Try: ${suggestion}`);
    }
    return { lines, exitCode };
  }
  if (isCommanderError(err)) {
    // commander has already printed its own message; add only the way out.
    const { suggestion } = errorEnvelope(err, commandPath).error;
    return { lines: exitCode === 0 ? [] : [`Try: ${suggestion}`], exitCode };
  }
  if (err instanceof Error) return { lines: [`Error: ${err.message}`], exitCode };
  return { lines: [`Unknown error: ${String(err)}`], exitCode };
}
