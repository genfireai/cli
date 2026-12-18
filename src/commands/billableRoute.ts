import { Command } from 'commander';
import type { Run } from '@genfire/sdk';
import { randomUUID } from 'node:crypto';
import { createClient, publicApiRequest } from '../client.js';
import { CliError } from '../errors.js';
import { dim, getGlobalFlags, printResult } from '../output.js';
import { isTerminalRunStatus, runExitCode, waitForRun } from '../runHelpers.js';
import { printEstimate } from './musicVocals.js';

/**
 * What every per-call-billed tool command shares (`voices create`,
 * `images expand` / `character-sheet` / `camera-angles`, `videos virality`):
 *
 *   --estimate              price it on the route's `…/estimate-cost` (free): credits + quote_token, nothing starts
 *   --quote <token>         spend a price an --estimate already showed (a ceiling, never a floor)
 *   --max-credits <n>       price it first, start only at or below n, held to that quote
 *   --team <teamId>         bill a workspace credit pool
 *   --idempotency-key <k>   reuse on a retry: the same key never bills twice
 *
 * The estimate is sent the SAME body as the submit: the API hashes the priced
 * inputs of both, so a quote minted by --estimate is spendable on the submit.
 * The installed @genfire/sdk predates these routes, so every call goes through
 * `publicApiRequest`.
 */

export interface BillableFlags {
  estimate?: boolean;
  quote?: string;
  maxCredits?: string;
  team?: string;
  idempotencyKey?: string;
}

export interface WaitFlags {
  wait: boolean;
  waitTimeout: string;
  waitInterval: string;
}

/** The `…/estimate-cost` answer: credits plus a quote_token for the submit. */
export interface ToolCostEstimate {
  object?: string;
  capability?: string;
  credits: number;
  quote_token?: string;
  expires_at?: string;
  breakdown?: Record<string, unknown>;
}

export function addBillableOptions(cmd: Command, commandPath: string): Command {
  return cmd
    .option('--estimate', 'Only price it (free): print the credits and a quote_token; nothing starts')
    .option('--quote <token>', `A quote_token from \`genfire ${commandPath} … --estimate\` (same inputs) — charges at most the price you were quoted`)
    .option('--max-credits <n>', 'Price it first and start only if it costs at most this; the run is then held to that price')
    .option('--team <teamId>', 'Bill this run to a workspace credit pool instead of your own balance')
    .option('--idempotency-key <key>', 'Reuse on a retry: the same key with the same flags returns the run already started instead of billing again');
}

export function addWaitOptions(cmd: Command, timeout = '15m'): Command {
  return cmd
    .option('--no-wait', "Don't wait for the run; print the queued run and exit")
    .option('--wait-timeout <duration>', 'Maximum time to wait, e.g. 15m, 600s', timeout)
    .option('--wait-interval <duration>', 'Polling interval while waiting', '3s');
}

/** A numeric flag. Absent → undefined; not a number (or below `min`) → a usage error before anything is sent. */
export function numberFlag(value: string | undefined, flag: string, opts: { integer?: boolean; min?: number } = {}): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(String(value).trim());
  if (String(value).trim() === '' || !Number.isFinite(n) || (opts.integer && !Number.isInteger(n)) || (opts.min !== undefined && n < opts.min)) {
    const kind = opts.integer ? 'a whole number' : 'a number';
    const floor = opts.min !== undefined ? ` of at least ${opts.min}` : '';
    throw new CliError(`${flag} must be ${kind}${floor} (got "${value}").`, 'invalid_arguments');
  }
  return n;
}

/** --idempotency-key, or a fresh key for this one submit. */
export function idempotencyKeyOf(flags: { idempotencyKey?: string }): string {
  const key = typeof flags.idempotencyKey === 'string' ? flags.idempotencyKey.trim() : '';
  return key || randomUUID();
}

/**
 * Price (--estimate) or submit `body` to `route`. Returns null when nothing
 * was submitted. With --max-credits the route is priced first and the submit
 * carries that quote, so it can never charge more than the price just checked.
 */
export async function submitBillable<T>(route: string, body: Record<string, unknown>, flags: BillableFlags): Promise<T | null> {
  const estimatePath = `${route}/estimate-cost`;
  const priced: Record<string, unknown> = { ...body, ...(flags.team ? { team_id: flags.team } : {}) };
  if (flags.estimate) {
    printEstimate(await publicApiRequest<ToolCostEstimate>('POST', estimatePath, { body: priced }));
    return null;
  }
  const maxCredits = numberFlag(flags.maxCredits, '--max-credits', { min: 0 });
  let quoteToken = flags.quote?.trim() || undefined;
  if (maxCredits !== undefined) {
    const estimate = await publicApiRequest<ToolCostEstimate>('POST', estimatePath, { body: priced });
    if (Number(estimate.credits) > maxCredits) {
      throw new CliError(
        `This costs ${estimate.credits} credits, above --max-credits ${maxCredits}. Nothing started.`,
        'max_credits_exceeded'
      );
    }
    quoteToken = quoteToken ?? estimate.quote_token;
  }
  return publicApiRequest<T>('POST', route, {
    body: { ...priced, ...(quoteToken ? { quote_token: quoteToken } : {}) },
    idempotencyKey: idempotencyKeyOf(flags)
  });
}

function parseDurationMs(value: string, flag: string): number {
  const match = value.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m)?$/i);
  if (!match) throw new CliError(`Invalid duration for ${flag}: ${value}`, 'invalid_duration');
  const amount = Number(match[1]);
  const unit = (match[2] || 's').toLowerCase();
  if (unit === 'ms') return Math.max(1, Math.round(amount));
  if (unit === 'm') return Math.round(amount * 60 * 1000);
  return Math.round(amount * 1000);
}

/**
 * A submitted run to a terminal state. Already terminal → returned as is.
 * `--no-wait` → the queued run is printed and null returned. `opts` omitted →
 * polled with the defaults (a route that normally answers inline but queued).
 */
export async function settleRun(queued: Run, opts?: WaitFlags): Promise<Run | null> {
  if (isTerminalRunStatus(queued.status)) return queued;
  if (opts && !opts.wait) {
    printResult(queued, () => {
      process.stderr.write(`${dim('Run queued:')} ${queued.id} ${dim(`(${queued.status})`)}\n`);
      process.stderr.write(`${dim('Re-check with:')} genfire runs wait ${queued.id}\n`);
    });
    return null;
  }
  process.stderr.write(`${dim(`Polling run ${queued.id}...`)}\n`);
  const run = await waitForRun(await createClient(), queued.id, {
    intervalMs: parseDurationMs(opts?.waitInterval ?? '3s', '--wait-interval'),
    timeoutMs: parseDurationMs(opts?.waitTimeout ?? '10m', '--wait-timeout'),
    onTick: (current, elapsed) => {
      if (!isTerminalRunStatus(current.status)) {
        process.stderr.write(`${dim(`  status=${current.status} elapsed=${Math.round(elapsed / 1000)}s\r`)}`);
      }
    }
  });
  process.stderr.write('\n');
  return run;
}

/** A run that ended without output, as the error the agent contract expects (exit code from its error code, run id attached). */
export function throwIfNotCompleted(run: Run): void {
  if (run.status === 'completed') return;
  if (run.status === 'failed') {
    throw new CliError(run.error?.message || 'no error detail was recorded', run.error?.code || 'run_failed', runExitCode(run), run.id);
  }
  if (isTerminalRunStatus(run.status)) {
    const status = String(run.status);
    throw new CliError(`Run ${run.id} is ${status}; it has no output.`, status === 'deleted' ? 'run_deleted' : 'cancelled', runExitCode(run));
  }
}

/** `output.notes` — what the API adapted (a clamp, a default, a cut) — one dim stderr line each. Under --json they are in the printed run. */
export function printNotes(output: unknown): void {
  const notes = (output as { notes?: unknown } | null)?.notes;
  if (!Array.isArray(notes) || getGlobalFlags().json) return;
  for (const note of notes) process.stderr.write(`${dim('note:')} ${String(note)}\n`);
}
