/**
 * The CLI's contract with agents and scripts: distinct exit codes, a typed
 * error shape with a recovery `suggestion`, and detection of non-interactive
 * runs (a coding agent, CI, a pipe).
 *
 * Exit codes (documented in `genfire schema` and the README):
 *   0 ok · 1 generic failure · 2 usage / invalid input · 3 auth ·
 *   4 insufficient credits · 5 blocked by policy or not enabled ·
 *   6 timeout · 7 not found
 *
 * Under --json an error prints ONE line on stderr:
 *   {"error":{"code","message","suggestion","exit_code",…}}
 * stdout stays data-only, so `genfire … --json | jq` never parses an error.
 */

export const EXIT_CODES = {
  ok: 0,
  generic: 1,
  usage: 2,
  auth: 3,
  insufficient_credits: 4,
  blocked: 5,
  timeout: 6,
  not_found: 7,
} as const;

export type ExitCategory = keyof typeof EXIT_CODES;

/** What each exit code means, for `genfire schema` and docs. */
export const EXIT_CODE_MEANINGS: Record<number, string> = {
  0: 'Success.',
  1: 'Generic failure: a run failed, the API or network errored, or a rate limit was hit.',
  2: 'Usage error: unknown command or flag, missing argument, or input the API rejected as invalid.',
  3: 'Not signed in, the key was rejected, or the key lacks a scope.',
  4: 'Not enough credits (or a purchase is required) for this request, or a spend limit on this key is reached.',
  5: 'Blocked: a content-policy refusal, or a feature not enabled for this account.',
  6: 'Timed out waiting. The run may still finish: wait on its id; never resubmit.',
  7: 'Not found: the run, model, file or resource does not exist on this account.',
};

const AUTH_CODES = new Set([
  'not_authenticated', 'authentication_required', 'unauthorized', 'invalid_api_key', 'invalid_token',
  'invalid_public_api_credential', 'public_api_credential_inactive', 'unsupported_public_api_token',
  'insufficient_scope', 'invalid_scope', 'scope_not_permitted_for_client', 'auth_denied', 'auth_expired',
  'cli_session_expired', 'cli_session_denied', 'cli_session_consumed', 'sso_required', 'invalid_grant',
  'oauth_client_revoked', 'email_not_verified',
]);

const CREDIT_CODES = new Set([
  'insufficient_credits', 'team_pool_insufficient', 'preset_purchase_required', 'payment_required',
  'credit_limit_exceeded', 'budget_exceeded', 'max_credits_exceeded', 'over_budget',
  // A per-period spend limit on this key (B10): money-shaped, but more credits will not lift it.
  'spend_cap_reached',
]);

const BLOCKED_CODES = new Set([
  'content_policy_violation', 'real_person_input_blocked', 'operation_blocked', 'blocked', 'blocked_rule',
  'policy_violation', 'nsfw_blocked', 'safety_blocked', 'moderation_blocked', 'forbidden', 'project_forbidden',
  'lora_forbidden', 'budget_increase_forbidden', 'oauth_client_forbidden', 'account_suspended', 'feature_disabled',
]);

const TIMEOUT_CODES = new Set([
  'wait_timeout', 'upstream_timeout', 'generation_timeout', 'timeout', 'request_timeout', 'run_timeout', 'etimedout',
]);

const USAGE_CODES = new Set([
  'quote_mismatch', 'quote_expired', 'quote_invalid', 'idempotency_conflict', 'unknown_model', 'text_too_long',
  'html_too_large', 'upload_too_large', 'date_range_too_large', 'bad_flag', 'usage_error',
]);

/**
 * The exit category for an error `code` (+ HTTP `status` when it came from
 * the API). Code rules win over status rules: a 404 `agent_api_not_enabled`
 * is a feature that is off (blocked), not a missing resource.
 *
 * `hasRun`: the error belongs to a run that was created and then failed. A
 * failed run is a generic failure unless its code says policy, credits or
 * timeout — an invalid-input code on a run is the model refusing the run, not
 * a typo in the command line.
 */
export function classifyError(input: { code?: string | null; status?: number | null; hasRun?: boolean }): ExitCategory {
  const code = String(input.code || '').toLowerCase();
  const status = typeof input.status === 'number' ? input.status : null;

  if (code.startsWith('commander.')) return 'usage';
  if (AUTH_CODES.has(code)) return 'auth';
  if (CREDIT_CODES.has(code)) return 'insufficient_credits';
  if (BLOCKED_CODES.has(code) || /_not_enabled$/.test(code) || /_blocked$/.test(code)) return 'blocked';
  if (TIMEOUT_CODES.has(code) || /_timeout$/.test(code)) return 'timeout';
  if (input.hasRun) return 'generic';
  if (code === 'run_deleted' || code === 'not_found' || /_not_found$/.test(code)) return 'not_found';
  if (
    USAGE_CODES.has(code) ||
    /^(invalid|missing|unsupported|unknown)_/.test(code) ||
    /_required$/.test(code) ||
    /^too_many_/.test(code)
  ) {
    return 'usage';
  }

  if (status !== null) {
    if (status === 401) return 'auth';
    if (status === 402) return 'insufficient_credits';
    if (status === 403) return 'blocked';
    if (status === 404) return 'not_found';
    if (status === 408 || status === 504) return 'timeout';
    if (status === 400 || status === 409 || status === 413 || status === 422) return 'usage';
  }
  return 'generic';
}

export function exitCodeFor(input: { code?: string | null; status?: number | null; hasRun?: boolean }): number {
  return EXIT_CODES[classifyError(input)];
}

const PRICING_URL = 'https://www.genfire.ai/pricing';

/**
 * The command (or the one action) that recovers from an error — what an
 * agent should run next. Never a command that spends credits.
 */
export function suggestionFor(input: {
  code?: string | null;
  status?: number | null;
  runId?: string | null;
  commandPath?: string | null;
  exitCode?: number;
}): string {
  const code = String(input.code || '').toLowerCase();
  const runId = input.runId || null;
  const command = input.commandPath ? `genfire ${input.commandPath}` : 'genfire';
  const exit = input.exitCode ?? exitCodeFor({ code, status: input.status, hasRun: Boolean(runId) });

  if (code === 'insufficient_scope') return 'genfire auth login  (re-issues a key with the current scope set)';
  if (code === 'email_not_verified') return 'Verify your email at https://www.genfire.ai/dashboard, then retry.';
  if (code === 'spend_cap_reached') {
    return 'This key hit its spend limit. Wait for the period to reset (see resetsAt), or raise the limit at https://www.genfire.ai/dashboard/console/keys. Buying credits will not lift it.';
  }
  if (code === 'idempotency_conflict') return 'Use a new --idempotency-key for a request with a different body.';
  if (code === 'quote_mismatch' || code === 'quote_expired' || code === 'quote_invalid') {
    return 'genfire cost …  (same inputs) for a fresh quote, then pass the new --quote <token>';
  }
  if (code === 'unknown_command') return 'genfire schema  (lists every command and its flags)';
  if (code === 'run_deleted') return 'genfire runs list  (the run was deleted; nothing more will arrive)';
  if (code === 'rate_limited') return 'Wait a few seconds, then retry with the same --idempotency-key (a retry with the same key never bills twice).';
  if (/_not_enabled$/.test(code)) return 'This feature is not enabled for your account yet. See https://www.genfire.ai/developers or contact hello@genfire.ai.';
  if ((code === 'unknown_model' || code === 'invalid_model' || code === 'model_unavailable') && !runId) {
    return 'genfire models search <words>  (then pass the model id exactly as listed)';
  }

  switch (exit) {
    case EXIT_CODES.auth:
      return 'genfire auth login  (or set GENFIRE_API_KEY), then retry';
    case EXIT_CODES.insufficient_credits:
      return `genfire credits  (check the balance), then add credits at ${PRICING_URL} or pick a cheaper option (genfire cost … to compare)`;
    case EXIT_CODES.blocked:
      return runId
        ? `Change the prompt or inputs and try again. Details: genfire runs get ${runId}`
        : 'Change the prompt or inputs and try again.';
    case EXIT_CODES.timeout:
      return runId
        ? `genfire runs wait ${runId}  (the run may still finish; do not resubmit)`
        : 'Retry with the same --idempotency-key so a run already started is reused, not billed twice.';
    case EXIT_CODES.not_found:
      if (code.startsWith('run') || code === 'media_not_found') return 'genfire runs list';
      if (code.includes('model')) return 'genfire models search <words>';
      if (code === 'file_not_found') return 'Check the path; a local file, an https URL or a completed run id are accepted.';
      if (code.includes('preset')) return 'genfire presets list';
      if (code.includes('workflow')) return 'genfire workflow list';
      if (code.includes('batch')) return 'genfire batch list';
      return `${command} --help`;
    case EXIT_CODES.usage:
      return input.commandPath
        ? `${command} --help  (or: genfire schema ${input.commandPath})`
        : 'genfire --help  (or: genfire schema)';
    default:
      return runId ? `genfire runs get ${runId}` : `${command} --help`;
  }
}

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    suggestion: string;
    exit_code: number;
    status?: number;
    run_id?: string;
    request_id?: string;
  };
}

/**
 * Environment variables that mean a coding agent (not a person) is driving
 * the terminal. `AI_AGENT` is the cross-vendor convention @vercel/detect-agent
 * reads; the rest are set by the named tools in their shells.
 */
export const AGENT_ENV_VARS: ReadonlyArray<readonly [string, string]> = [
  ['GENFIRE_AGENT_MODE', 'Genfire (explicit opt-in)'],
  ['AI_AGENT', 'any agent (cross-vendor convention)'],
  ['CLAUDECODE', 'Claude Code'],
  ['CLAUDE_CODE_ENTRYPOINT', 'Claude Code'],
  ['CODEX_SANDBOX', 'Codex'],
  ['CODEX_SANDBOX_NETWORK_DISABLED', 'Codex'],
  ['CURSOR_AGENT', 'Cursor'],
  ['GEMINI_CLI', 'Gemini CLI'],
  ['OPENCODE', 'opencode'],
  ['AMP_AGENT', 'Amp'],
  ['CLINE_ACTIVE', 'Cline'],
  ['GOOSE_TERMINAL', 'Goose'],
  ['REPL_ID', 'Replit Agent'],
];

/** The agent driving this process, or null for a person (or plain script). */
export function detectAgent(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const [name, label] of AGENT_ENV_VARS) {
    const value = env[name];
    if (value === undefined || value === '' || value === '0' || value.toLowerCase() === 'false') continue;
    return label;
  }
  // Cursor marks its agent terminals through the extension host role.
  if (env.CURSOR_EXTENSION_HOST_ROLE === 'agent-exec') return 'Cursor';
  return null;
}

/**
 * True when nobody can answer a prompt or watch a spinner: stdin or stdout
 * is not a TTY, CI is set, or a coding agent is driving. Interactive-only
 * behaviour (the TUI shell, carriage-return progress lines) is skipped.
 */
export function isNonInteractive(
  env: NodeJS.ProcessEnv = process.env,
  stdio: { stdin?: { isTTY?: boolean }; stdout?: { isTTY?: boolean } } = process
): boolean {
  if (!stdio.stdin?.isTTY || !stdio.stdout?.isTTY) return true;
  if (env.CI && env.CI !== '0' && env.CI.toLowerCase() !== 'false') return true;
  return detectAgent(env) !== null;
}
