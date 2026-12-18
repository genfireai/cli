import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { publicApiRequest } from '../client.js';
import { CliError } from '../errors.js';
import { EXIT_CODES } from '../agentContract.js';
import { bold, cyan, dim, green, printResult, printTable, red, yellow } from '../output.js';
import { idempotencyKeyOf, numberFlag } from './billableRoute.js';

/**
 * AI Employees over `/v1/employees` and cross-host memory over `/v1/memory` +
 * `/v1/preferences`. Twins of the MCP genfire_*_employee* and
 * genfire_*_memory / *_preferences tools (WS-G2).
 *
 *   genfire employees list | templates | get | create | update | task | wait | report
 *   genfire memory get | save | forget | prefs
 *
 * SPEND (D2): `employees task` spends up to --max-credits per run (default
 * 100). A recurring cadence, --auto-approve or a ceiling over 150 credits
 * needs --yes; without it nothing is created and the command exits 5.
 */

/** D2: a request for one specific job is consent up to this many credits. */
export const CONSENT_CREDITS = 150;
const POLICY_LEVELS = ['auto', 'ask', 'never'] as const;
const CADENCES = ['once', 'daily', 'weekly', 'monthly'] as const;
const PERIODS = ['week', 'month', 'last_month', '30d'] as const;
const QUALITIES = ['draft', 'standard', 'high'] as const;
const MEMORY_KINDS = ['rule', 'preference', 'brand', 'fact'] as const;
const SETTLED = new Set(['ok', 'degraded', 'failed', 'needs_approval', 'canceled', 'cancelled']);

const seg = (id: string) => encodeURIComponent(id);

interface Employee {
  object: 'employee';
  id: string;
  name: string;
  subtitle?: string | null;
  monthly_budget?: number | null;
  budget?: { spent?: number; hold?: boolean; [k: string]: unknown };
  tool_policy?: Record<string, string>;
  weekly_report?: { enabled: boolean };
  recent_outputs?: Array<{ run_id: string; capability: string; url: string | null }>;
  shift?: { tasks?: Array<{ id: string; title?: string; cadence?: string; next_run_at?: string | null }> };
  hired_from_template?: boolean;
  already_installed?: boolean;
  warnings?: string[];
  [k: string]: unknown;
}

interface TaskRun { id: string; task_id?: string; status: string; outputs?: Array<{ run_id?: string; url?: string | null }>; [k: string]: unknown }
interface EmployeeTask { task: { id: string; cadence: string; next_run_at?: string | null }; run?: TaskRun; replayed?: boolean; next_step?: string; [k: string]: unknown }

/** Why this task needs --yes first (D2), or null. */
export function taskConsentReason(opts: { cadence?: string; autoApprove?: boolean; maxCredits?: number }): string | null {
  const reasons: string[] = [];
  if (opts.cadence && opts.cadence !== 'once') reasons.push(`it repeats ${opts.cadence} (recurring spend)`);
  if (opts.autoApprove) reasons.push('--auto-approve delivers finished work without review');
  if (typeof opts.maxCredits === 'number' && opts.maxCredits > CONSENT_CREDITS) reasons.push(`each run may spend up to ${opts.maxCredits} credits (over ${CONSENT_CREDITS})`);
  return reasons.length ? reasons.join('; ') : null;
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], flag: string): T | undefined {
  if (value === undefined) return undefined;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new CliError(`${flag} must be one of ${allowed.join(', ')} (got "${value}").`, 'invalid_arguments');
}

interface BundleFlags {
  name?: string; subtitle?: string; instructions?: string; instructionsFile?: string; brief?: string;
  skill?: string[]; brand?: string; budget?: string; spend?: string; publish?: string; ads?: string; weeklyReport?: string;
}

/** The bundle fields shared by create and update. */
export function bundleBody(opts: BundleFlags): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (opts.name) body.name = opts.name;
  if (opts.subtitle) body.subtitle = opts.subtitle;
  if (opts.instructionsFile) body.instructions = readFileSync(opts.instructionsFile, 'utf8');
  else if (opts.instructions) body.instructions = opts.instructions;
  if (opts.brief) body.brief = opts.brief;
  if (opts.skill?.length) body.skill_ids = opts.skill;
  if (opts.brand !== undefined) body.brand_id = opts.brand === 'none' ? null : opts.brand;
  const budget = numberFlag(opts.budget, '--budget', { integer: true, min: 0 });
  if (budget !== undefined) body.monthly_budget = budget;
  const policy: Record<string, string> = {};
  for (const key of ['spend', 'publish', 'ads'] as const) {
    const level = oneOf(opts[key], POLICY_LEVELS, `--${key}`);
    if (level) policy[key] = level;
  }
  if (Object.keys(policy).length) body.tool_policy = policy;
  if (opts.weeklyReport !== undefined) {
    const v = opts.weeklyReport.toLowerCase();
    if (v === 'off') body.weekly_report = { enabled: false };
    else {
      const channels = v === 'on' ? [] : v.split(',').map((c) => c.trim()).filter(Boolean);
      for (const c of channels) if (!['in_app', 'email', 'slack'].includes(c)) throw new CliError(`--weekly-report takes on, off, or channels (in_app,email,slack); got "${c}".`, 'invalid_arguments');
      body.weekly_report = { enabled: true, ...(channels.length ? { channels: Object.fromEntries(['in_app', 'email', 'slack'].map((c) => [c, channels.includes(c)])) } : {}) };
    }
  }
  return body;
}

function addBundleOptions(cmd: Command): Command {
  return cmd
    .option('--name <name>', 'Display name')
    .option('--subtitle <line>', 'One line: what it delivers')
    .option('--instructions <text>', 'Its method: steps, tools, quality bar')
    .option('--instructions-file <path>', 'Read --instructions from a file')
    .option('--brief <text>', 'The default job it starts on')
    .option('--skill <id...>', 'Skill ids (genfire skills list)')
    .option('--brand <id>', 'Brand it works for ("none" clears)')
    .option('--budget <credits>', 'Monthly credit budget (0 = none); unattended work pauses when spent')
    .option('--spend <level>', 'Spending: auto | ask | never')
    .option('--publish <level>', 'Posting to social accounts: auto | ask | never')
    .option('--ads <level>', 'Ad-budget changes: auto | ask | never')
    .option('--weekly-report <on|off|channels>', 'Weekly report card: on, off, or in_app,email,slack (default off)');
}

function renderEmployee(e: Employee): void {
  process.stdout.write(`${bold(e.name)} ${dim(e.id)}${e.subtitle ? `\n${e.subtitle}` : ''}\n`);
  const budget = e.monthly_budget ? `${e.budget?.spent ?? 0} / ${e.monthly_budget} credits this month${e.budget?.hold ? ` ${yellow('(on HOLD)')}` : ''}` : 'no monthly budget';
  process.stdout.write(`${dim('Budget:')} ${budget}\n`);
  if (e.tool_policy) process.stdout.write(`${dim('Policy:')} ${Object.entries(e.tool_policy).map(([k, v]) => `${k} ${v}`).join(' · ')}\n`);
  if (e.weekly_report) process.stdout.write(`${dim('Weekly report:')} ${e.weekly_report.enabled ? green('on') : 'off'}\n`);
  for (const t of e.shift?.tasks ?? []) process.stdout.write(`${dim('Shift:')} ${t.title || t.id} (${t.cadence}) next ${t.next_run_at || '—'}\n`);
  for (const o of e.recent_outputs ?? []) process.stdout.write(`${dim('Made:')} ${o.capability} ${o.url || o.run_id}\n`);
  if (e.already_installed) process.stdout.write(`${yellow('!')} Already hired — this is your existing copy.\n`);
  for (const w of e.warnings ?? []) process.stdout.write(`${yellow('!')} ${w}\n`);
}

async function waitTaskRun(taskId: string, runId: string, seconds: number): Promise<{ run: TaskRun; done: boolean }> {
  const deadline = Date.now() + Math.max(0, seconds) * 1000;
  for (;;) {
    const run = await publicApiRequest<TaskRun>('GET', `/tasks/${seg(taskId)}/runs/${seg(runId)}`);
    if (SETTLED.has(run.status)) return { run, done: true };
    if (Date.now() + 3000 > deadline) return { run, done: false };
    await new Promise((r) => setTimeout(r, 3000));
  }
}

function renderRun(run: TaskRun, done: boolean, taskId: string): void {
  const status = run.status === 'ok' ? green('done') : run.status === 'needs_approval' ? yellow('needs approval') : run.status === 'failed' ? red('failed') : cyan(run.status);
  process.stdout.write(`${dim(run.id)} ${status}\n`);
  for (const o of run.outputs ?? []) process.stdout.write(`  ${o.url || o.run_id}\n`);
  if (!done) process.stdout.write(dim(`Still working — genfire employees wait ${taskId} ${run.id}  (never re-run the task)\n`));
}

export function registerEmployeesCommand(program: Command): void {
  const employees = program
    .command('employees')
    .description('AI Employees: hire Genfire teammates, give them jobs (spends within --max-credits), read their report cards');

  employees
    .command('list')
    .description('Your AI Employees')
    .action(async () => {
      const out = await publicApiRequest<{ data: Employee[] }>('GET', '/employees');
      printResult(out, () => {
        if (!out.data?.length) {
          process.stdout.write(dim('No AI Employees yet. Hire one: genfire employees templates, then genfire employees create --template ugc-ads\n'));
          return;
        }
        printTable(out.data.map((e) => ({ id: e.id, name: e.name, budget: e.monthly_budget ?? '', hold: e.budget?.hold ? 'yes' : '' })), ['id', 'name', 'budget', 'hold']);
      });
    });

  employees
    .command('templates')
    .description('House employees you can hire')
    .action(async () => {
      const out = await publicApiRequest<{ data: Array<{ id: string; slug: string; name: string; subtitle?: string }> }>('GET', '/employees/templates');
      printResult(out, () => printTable(out.data.map((t) => ({ slug: t.slug, name: t.name, subtitle: (t.subtitle || '').slice(0, 60) })), ['slug', 'name', 'subtitle']));
    });

  employees
    .command('get <employeeId>')
    .description('One employee: bundle, budget, shift, recent outputs')
    .action(async (employeeId: string) => {
      const e = await publicApiRequest<Employee>('GET', `/employees/${seg(employeeId)}`);
      printResult(e, () => renderEmployee(e));
    });

  addBundleOptions(
    employees
      .command('create')
      .description('Hire an employee (free): --template <slug> and/or --name + --instructions')
      .option('--template <slug>', 'House template, e.g. ugc-ads (genfire employees templates)')
  ).action(async (opts: BundleFlags & { template?: string }) => {
    const body: Record<string, unknown> = { ...(opts.template ? { template: opts.template } : {}), ...bundleBody(opts) };
    if (!body.template && !body.name) throw new CliError('Give --template <slug> or --name (with --instructions).', 'usage_error');
    const e = await publicApiRequest<Employee>('POST', '/employees', { body });
    printResult(e, () => renderEmployee(e));
  });

  addBundleOptions(
    employees
      .command('update <employeeId>')
      .description('Change an employee (versioned; the previous version can be restored in the app)')
      .option('--note <text>', 'What changed, for the version history')
  ).action(async (employeeId: string, opts: BundleFlags & { note?: string }) => {
    const body = { ...bundleBody(opts), ...(opts.note ? { version_note: opts.note } : {}) };
    if (!Object.keys(body).length) throw new CliError('Nothing to change: pass at least one option.', 'usage_error');
    const e = await publicApiRequest<Employee>('PATCH', `/employees/${seg(employeeId)}`, { body });
    printResult(e, () => renderEmployee(e));
  });

  employees
    .command('task <employeeId> <prompt>')
    .description('Give an employee a job. SPENDS up to --max-credits per run (default 100). A one-off job starts now')
    .option('--cadence <cadence>', CADENCES.join(' | '), 'once')
    .option('--time <HH:mm>', 'Local time of the first or recurring run (with --timezone)')
    .option('--timezone <tz>', 'IANA timezone for --time')
    .option('--title <title>', 'Short name')
    .option('--max-credits <n>', 'Credit ceiling per run (default 100)')
    .option('--auto-approve', 'Autopilot: deliver without review (needs --yes)')
    .option('--no-run-now', 'Create the task without starting a run')
    .option('--email', 'Also report each run by email')
    .option('--slack', 'Also report each run to Slack')
    .option('--yes', `Confirm recurring, autopilot or over-${CONSENT_CREDITS}-credit spend`)
    .option('--idempotency-key <key>', 'Retry key: the same key returns the original task, never a second one')
    .option('--wait', 'Wait for the run to finish')
    .option('--timeout <seconds>', 'How long --wait waits', '300')
    .action(async (employeeId: string, prompt: string, opts: {
      cadence: string; time?: string; timezone?: string; title?: string; maxCredits?: string; autoApprove?: boolean;
      runNow: boolean; email?: boolean; slack?: boolean; yes?: boolean; idempotencyKey?: string; wait?: boolean; timeout: string;
    }) => {
      const cadence = oneOf(opts.cadence, CADENCES, '--cadence')!;
      const maxCredits = numberFlag(opts.maxCredits, '--max-credits', { integer: true, min: 1 });
      const reason = taskConsentReason({ cadence, autoApprove: opts.autoApprove, maxCredits });
      if (reason && !opts.yes) {
        throw new CliError(`Not created: ${reason}. Re-run with --yes once that spend is agreed.`, 'confirmation_required', EXIT_CODES.blocked);
      }
      const body: Record<string, unknown> = {
        prompt, cadence,
        ...(opts.time ? { time: opts.time } : {}),
        ...(opts.timezone ? { timezone: opts.timezone } : {}),
        ...(opts.title ? { title: opts.title } : {}),
        ...(maxCredits !== undefined ? { max_credits_per_run: maxCredits } : {}),
        ...(opts.autoApprove ? { auto_approve: true } : {}),
        ...(opts.runNow === false ? { run_now: false } : {}),
        ...(opts.email || opts.slack ? { delivery: { email: !!opts.email, slack: !!opts.slack } } : {}),
      };
      const out = await publicApiRequest<EmployeeTask>('POST', `/employees/${seg(employeeId)}/tasks`, { body, idempotencyKey: idempotencyKeyOf(opts) });
      let waited: { run: TaskRun; done: boolean } | null = null;
      if (opts.wait && out.run?.id) waited = await waitTaskRun(out.task.id, out.run.id, numberFlag(opts.timeout, '--timeout', { min: 0 }) ?? 300);
      const result = waited ? { ...out, run: waited.run, done: waited.done } : out;
      printResult(result, () => {
        process.stdout.write(`${green('✓')} Task ${dim(out.task.id)} (${out.task.cadence})${out.replayed ? dim(' — already given (same key)') : ''}\n`);
        if (waited) renderRun(waited.run, waited.done, out.task.id);
        else if (out.run) process.stdout.write(dim(`Running ${out.run.id} — genfire employees wait ${out.task.id} ${out.run.id}\n`));
        else if (out.task.next_run_at) process.stdout.write(dim(`Next run ${out.task.next_run_at}\n`));
      });
      if (waited && !waited.done) process.exitCode = EXIT_CODES.timeout;
    });

  employees
    .command('wait <taskId> <runId>')
    .description('Wait for a task run to finish (free)')
    .option('--timeout <seconds>', 'How long to wait', '300')
    .action(async (taskId: string, runId: string, opts: { timeout: string }) => {
      const { run, done } = await waitTaskRun(taskId, runId, numberFlag(opts.timeout, '--timeout', { min: 0 }) ?? 300);
      printResult({ ...run, done }, () => renderRun(run, done, taskId));
      if (!done) process.exitCode = EXIT_CODES.timeout;
    });

  employees
    .command('report <employeeId>')
    .description('The report card: outputs, approvals, published, engagement, credits vs budget, next jobs with quotes')
    .option('--period <period>', PERIODS.join(' | '), 'week')
    .action(async (employeeId: string, opts: { period: string }) => {
      const period = oneOf(opts.period, PERIODS, '--period')!;
      const r = await publicApiRequest<any>('GET', `/employees/${seg(employeeId)}/report?period=${period}`);
      printResult(r, () => {
        process.stdout.write(`${bold(r.employee?.name || employeeId)} — ${r.period?.label || period}\n${r.summary || ''}\n`);
        if (r.next_jobs?.length) {
          process.stdout.write(`\n${bold('Proposed next jobs')}\n`);
          for (const j of r.next_jobs) {
            const price = j.quote?.credits == null ? 'price on run' : `${j.quote.credits} credits`;
            process.stdout.write(`  ${j.title} ${dim(`(${price})`)}\n  ${dim(`genfire employees task ${employeeId} "${String(j.brief).replace(/"/g, '\\"').slice(0, 80)}…" --max-credits ${j.max_credits_per_run}`)}\n`);
          }
        }
      });
    });
}

export function registerMemoryCommand(program: Command): void {
  const memory = program
    .command('memory')
    .description('What Genfire remembers for you, shared with the Genfire app and every connected assistant; plus your preferences');

  memory
    .command('get')
    .description('List memories (and preferences)')
    .option('--employee <id>', "Also that AI Employee's own memory")
    .option('--q <words>', 'Only memories containing these words')
    .option('--limit <n>', 'At most this many (default 50)')
    .action(async (opts: { employee?: string; q?: string; limit?: string }) => {
      const params = new URLSearchParams();
      if (opts.employee) params.set('employee_id', opts.employee);
      if (opts.q) params.set('q', opts.q);
      const limit = numberFlag(opts.limit, '--limit', { integer: true, min: 1 });
      if (limit) params.set('limit', String(limit));
      const qs = params.toString();
      const out = await publicApiRequest<any>('GET', `/memory${qs ? `?${qs}` : ''}`);
      printResult(out, () => {
        if (!out.data?.length) process.stdout.write(dim('Nothing remembered yet. genfire memory save "Our brand color is #FF5A1F"\n'));
        else printTable(out.data.map((m: any) => ({ id: m.id, kind: m.confirmed === false ? `${m.kind} (not confirmed)` : m.kind, scope: m.scope, text: String(m.text).slice(0, 70) })), ['id', 'kind', 'scope', 'text']);
        for (const w of out.warnings ?? []) process.stdout.write(`${yellow('!')} ${w}\n`);
      });
    });

  memory
    .command('save <text>')
    .description('Remember one fact or rule (never passwords, keys or card numbers)')
    .option('--kind <kind>', MEMORY_KINDS.join(' | '))
    .option('--pin', 'Use it in every conversation')
    .option('--employee <id>', 'Only for this AI Employee')
    .action(async (text: string, opts: { kind?: string; pin?: boolean; employee?: string }) => {
      const body = {
        text,
        ...(opts.kind ? { kind: oneOf(opts.kind, MEMORY_KINDS, '--kind') } : {}),
        ...(opts.pin ? { pinned: true } : {}),
        ...(opts.employee ? { employee_id: opts.employee } : {}),
      };
      const out = await publicApiRequest<any>('POST', '/memory', { body });
      printResult(out, () => {
        if (!out.saved) process.stdout.write(`${yellow('!')} Not saved: ${out.warning || out.code}\n`);
        else process.stdout.write(`${green('✓')} ${out.merged ? 'Merged into' : 'Saved'} ${dim(out.memory.id)}: ${out.memory.text}\n`);
        // A rule or a pin waits for the user's yes in Genfire; until then it is a note.
        if (out.status === 'confirmation_required') process.stdout.write(`${yellow('!')} Not a ${opts.pin ? 'pinned memory' : 'rule'} until you confirm it in Genfire: ${out.confirm_url}\n`);
        else if (out.memory.confirmed === false) process.stdout.write(`${dim(out.note || 'Saved as a note you have not confirmed yet.')}\n`);
      });
      if (!out.saved) process.exitCode = EXIT_CODES.blocked;
    });

  memory
    .command('forget <memoryId>')
    .description('Delete one memory everywhere (cannot be undone)')
    .action(async (memoryId: string) => {
      const out = await publicApiRequest<any>('DELETE', `/memory/${seg(memoryId)}`);
      printResult(out, () => process.stdout.write(`${green('✓')} Forgot: ${out.text}\n`));
    });

  memory
    .command('prefs')
    .description('Show or change preferences: default brand/project, quality, spend consent budget')
    .option('--brand <id>', 'Default brand ("none" clears)')
    .option('--project <id>', 'Default project ("none" clears)')
    .option('--quality <q>', QUALITIES.join(' | ') + ' | none')
    .option('--consent-credits <n>', `A specific request is your go-ahead up to this (0–${CONSENT_CREDITS}; "none" clears)`)
    .action(async (opts: { brand?: string; project?: string; quality?: string; consentCredits?: string }) => {
      const clear = (v: string | undefined) => (v === 'none' ? null : v);
      const body: Record<string, unknown> = {};
      if (opts.brand !== undefined) body.default_brand_id = clear(opts.brand);
      if (opts.project !== undefined) body.default_project_id = clear(opts.project);
      if (opts.quality !== undefined) body.quality = opts.quality === 'none' ? null : oneOf(opts.quality, QUALITIES, '--quality');
      if (opts.consentCredits !== undefined) body.spend_consent_credits = opts.consentCredits === 'none' ? null : numberFlag(opts.consentCredits, '--consent-credits', { integer: true, min: 0 });
      const out = await publicApiRequest<any>(Object.keys(body).length ? 'PATCH' : 'GET', '/preferences', Object.keys(body).length ? { body } : {});
      printResult(out, () => {
        process.stdout.write(`${dim('Brand:')} ${out.brand?.name || out.default_brand_id || '—'}\n`);
        process.stdout.write(`${dim('Project:')} ${out.project?.name || out.default_project_id || '—'}\n`);
        process.stdout.write(`${dim('Quality:')} ${out.quality || '—'}\n`);
        process.stdout.write(`${dim('Spend consent:')} ${out.spend_consent_credits ?? '—'}\n`);
        for (const w of out.warnings ?? []) process.stdout.write(`${yellow('!')} ${w}\n`);
      });
    });
}
