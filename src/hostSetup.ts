// `genfire mcp setup` and `genfire agent setup`: detect the AI hosts on this
// machine, add the Genfire MCP server to each in its own config format, and
// (agent setup) install the Genfire skills — idempotently, with --dry-run.
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { EXIT_CODES } from './agentContract.js';
import { CliError } from './errors.js';
import {
  ENDPOINTS, HOSTS, HOST_ALIASES, HOST_IDS, SERVER_NAME, isDir, isObject, labelOf, makeHostContext, maskKey,
  nextStep, parseJsonConfig, readText, redact, writeWithBackup,
  type EndpointName, type HostCommand, type HostContext, type HostId, type HostPlan,
} from './mcpHosts.js';

/** The public skills repo: a Claude Code marketplace + Agent Plugins bundle. */
export const SKILLS_REPO = 'genfireai/skills';
export const SKILLS_PLUGIN = 'genfire';
export const SKILLS_MARKETPLACE = 'genfire';
/** A skill every Genfire skills release ships; its presence means "installed". */
const MARKER_SKILL = 'genfire-generate';

/** `npx skills` agent ids for the hosts it serves (vercel-labs/skills docs/agents.md). */
const SKILLS_AGENT_IDS: Partial<Record<HostId, string>> = {
  codex: 'codex',
  cursor: 'cursor',
  vscode: 'github-copilot',
  gemini: 'gemini-cli',
  windsurf: 'windsurf',
};

export interface SkillsPlan {
  target: 'claude-code-plugin' | 'agent-skills';
  hosts: HostId[];
  status: 'added' | 'unchanged' | 'skipped' | 'error';
  commands?: HostCommand[];
  message?: string;
  manual?: string;
}

function claudeDir(ctx: HostContext): string {
  return ctx.env.CLAUDE_CONFIG_DIR || join(ctx.home, '.claude');
}

/** The name Claude Code registered the genfireai/skills marketplace under, if it did. */
function knownSkillsMarketplace(ctx: HostContext): string | null {
  const parsed = parseJsonConfig(readText(join(claudeDir(ctx), 'plugins', 'known_marketplaces.json')));
  if (!parsed.root) return null;
  for (const [name, value] of Object.entries(parsed.root)) {
    const source = isObject(value) && isObject(value.source) ? value.source : null;
    const where = String(source?.repo ?? source?.url ?? '').toLowerCase();
    if (where.includes(SKILLS_REPO)) return name;
  }
  return null;
}

function pluginInstalled(ctx: HostContext, marketplace: string): boolean {
  const parsed = parseJsonConfig(readText(join(claudeDir(ctx), 'plugins', 'installed_plugins.json')));
  const plugins = parsed.root && isObject(parsed.root.plugins) ? parsed.root.plugins : {};
  const entry = plugins[`${SKILLS_PLUGIN}@${marketplace}`];
  return Array.isArray(entry) ? entry.length > 0 : Boolean(entry);
}

/**
 * The skills step for the chosen hosts: Claude Code gets the plugin (skills
 * plus the plugin's own OAuth MCP entry, which Claude Code dedupes against a
 * user-scope `genfire` server with the same URL); Codex, Cursor, VS Code
 * (Copilot), Gemini CLI and Windsurf get the same skills through `npx skills`.
 * Claude Desktop has no local skills folder: skills there are uploaded in
 * claude.ai (Settings → Capabilities), so it is reported, not installed.
 */
export function planSkills(ctx: HostContext, hosts: HostId[]): SkillsPlan[] {
  const plans: SkillsPlan[] = [];
  if (hosts.includes('claude-code')) {
    const binary = ctx.which('claude');
    const manual = `claude plugin marketplace add ${SKILLS_REPO} && claude plugin install ${SKILLS_PLUGIN}@${SKILLS_MARKETPLACE}`;
    if (!binary) {
      plans.push({ target: 'claude-code-plugin', hosts: ['claude-code'], status: 'skipped', message: 'the claude CLI is not on PATH', manual });
    } else {
      const marketplace = knownSkillsMarketplace(ctx);
      if (marketplace && pluginInstalled(ctx, marketplace)) {
        plans.push({
          target: 'claude-code-plugin', hosts: ['claude-code'], status: 'unchanged',
          message: `plugin ${SKILLS_PLUGIN}@${marketplace} is installed (update: claude plugin update ${SKILLS_PLUGIN}@${marketplace})`,
        });
      } else {
        const commands: HostCommand[] = [];
        if (!marketplace) commands.push({ cmd: binary, args: ['plugin', 'marketplace', 'add', SKILLS_REPO] });
        commands.push({ cmd: binary, args: ['plugin', 'install', `${SKILLS_PLUGIN}@${marketplace || SKILLS_MARKETPLACE}`, '--scope', 'user'] });
        plans.push({ target: 'claude-code-plugin', hosts: ['claude-code'], status: 'added', commands, manual });
      }
    }
  }

  const agentHosts = hosts.filter((h) => SKILLS_AGENT_IDS[h]);
  if (agentHosts.length > 0) {
    const ids = [...new Set(agentHosts.map((h) => SKILLS_AGENT_IDS[h] as string))];
    const args = ['-y', 'skills', 'add', SKILLS_REPO, '--global', '--yes', '--skill', '*', '--agent', ...ids];
    const manual = `npx ${args.map((a) => (a === '*' ? "'*'" : a)).join(' ')}`;
    const npx = ctx.which('npx');
    if (isDir(join(ctx.home, '.agents', 'skills', MARKER_SKILL))) {
      plans.push({
        target: 'agent-skills', hosts: agentHosts, status: 'unchanged',
        message: `skills are in ~/.agents/skills (refresh: npx -y skills update)`,
      });
    } else if (!npx) {
      plans.push({ target: 'agent-skills', hosts: agentHosts, status: 'skipped', message: 'npx is not on PATH (install Node.js 20+)', manual });
    } else {
      plans.push({ target: 'agent-skills', hosts: agentHosts, status: 'added', commands: [{ cmd: npx, args }], manual });
    }
  }
  return plans;
}

export interface SetupOptions {
  /** `mcp_setup` configures MCP only; `agent_setup` adds the skills step. */
  mode: 'mcp_setup' | 'agent_setup';
  clients: string[];
  apiKey?: string | null;
  oauth?: boolean;
  url?: string | null;
  endpoint?: string | null;
  dryRun?: boolean;
  uninstall?: boolean;
  yes?: boolean;
  json?: boolean;
  mcp?: boolean;
  skills?: boolean;
}

export interface SetupIo {
  ctx?: HostContext;
  /** The CLI's own key (stored login or GENFIRE_API_KEY), when there is one. */
  storedKey?: string | null;
  interactive?: boolean;
  confirm?: (question: string) => Promise<boolean>;
  log?: (line: string) => void;
}

export interface SetupReport {
  object: 'mcp_setup' | 'agent_setup';
  url: string;
  auth: 'api_key' | 'oauth' | 'oauth_or_existing_key' | null;
  api_key: string | null;
  dry_run: boolean;
  uninstall: boolean;
  declined: boolean;
  detected: HostId[];
  mcp: Array<Record<string, unknown>>;
  skills: Array<Record<string, unknown>>;
  next_steps: string[];
  exit_code: number;
}

const VERB: Record<string, [string, string]> = {
  added: ['added', 'would add'],
  updated: ['updated', 'would update'],
  removed: ['removed', 'would remove'],
  unchanged: ['already set up', 'already set up'],
  absent: ['not configured', 'not configured'],
  skipped: ['skipped', 'would skip'],
  error: ['failed', 'would fail'],
};

/** Parse `--client a,b --client c` into host ids, refusing unknown names. */
export function parseClients(values: string[]): HostId[] {
  const out: HostId[] = [];
  for (const raw of values.flatMap((v) => v.split(','))) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    if (name === 'all') {
      out.push(...HOST_IDS);
      continue;
    }
    const id = HOST_ALIASES[name];
    if (!id) {
      throw new CliError(`Unknown client "${raw.trim()}". Choose from: ${HOST_IDS.join(', ')} (or all).`, 'invalid_client', EXIT_CODES.usage);
    }
    out.push(id);
  }
  return [...new Set(out)];
}

export function resolveServerUrl(opts: { url?: string | null; endpoint?: string | null }): string {
  if (opts.url) {
    let parsed: URL;
    try {
      parsed = new URL(opts.url);
    } catch {
      throw new CliError('--url must be an absolute https URL (or http://127.0.0.1 / http://localhost).', 'invalid_url', EXIT_CODES.usage);
    }
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
    if (parsed.username || parsed.password || !(parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback))) {
      throw new CliError('--url must be an absolute https URL (or http://127.0.0.1 / http://localhost).', 'invalid_url', EXIT_CODES.usage);
    }
    return parsed.href;
  }
  const endpoint = (opts.endpoint || 'mcp').toLowerCase();
  if (!(endpoint in ENDPOINTS)) {
    throw new CliError(`--endpoint must be one of: ${Object.keys(ENDPOINTS).join(', ')}.`, 'invalid_endpoint', EXIT_CODES.usage);
  }
  return ENDPOINTS[endpoint as EndpointName];
}

async function askYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await new Promise<string>((resolve) => rl.question(question, resolve));
  rl.close();
  return !/^n/i.test(String(answer).trim());
}

function commandLine(c: HostCommand, scrub: (s: string) => string): string {
  return scrub([c.cmd, ...c.args].map((a) => (/[\s*]/.test(a) ? JSON.stringify(a) : a)).join(' '));
}

/**
 * Plan, confirm (a person at a terminal only), apply and report. Pure enough
 * to test: every side effect goes through `io.ctx` (files under ctx.home,
 * commands through ctx.run).
 */
export async function runHostSetup(opts: SetupOptions, io: SetupIo = {}): Promise<SetupReport> {
  const ctx = io.ctx ?? makeHostContext();
  const log = io.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const human = !opts.json;
  const url = resolveServerUrl(opts);
  const forced = opts.clients.length > 0;
  const selectedIds = forced ? parseClients(opts.clients) : HOSTS.filter((h) => h.detect(ctx)).map((h) => h.id);
  const detected = HOSTS.filter((h) => h.detect(ctx)).map((h) => h.id);
  const doMcp = opts.mcp !== false;
  const doSkills = opts.mode === 'agent_setup' && opts.skills !== false && !opts.uninstall;

  if (opts.apiKey && opts.oauth) throw new CliError('Pass --api-key or --oauth, not both.', 'conflicting_flags', EXIT_CODES.usage);
  let apiKey: string | null = null;
  if (!opts.uninstall && !opts.oauth) {
    const raw = (opts.apiKey ?? io.storedKey ?? '').trim();
    if (raw) {
      if (!/^[A-Za-z0-9._~+/=-]+$/.test(raw)) {
        throw new CliError('The API key contains characters a key never has (spaces, quotes or line breaks).', 'invalid_api_key', EXIT_CODES.usage);
      }
      apiKey = raw;
    }
  }
  const desired = { url, apiKey, oauth: Boolean(opts.oauth), uninstall: Boolean(opts.uninstall), serverName: SERVER_NAME };

  const mcpPlans: HostPlan[] = [];
  if (doMcp) {
    for (const id of selectedIds) {
      try {
        mcpPlans.push(...HOSTS.find((h) => h.id === id)!.plan(ctx, desired, { forced }));
      } catch (err) {
        mcpPlans.push({ client: id, status: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  const skillPlans = doSkills ? planSkills(ctx, selectedIds) : [];

  // Every key this run has seen is masked in everything printed.
  const secrets = new Set([apiKey, ...mcpPlans.map((p) => p.key)].filter((k): k is string => Boolean(k)));
  const scrub = (text: string) => [...secrets].reduce((acc, key) => redact(acc, key), String(text));
  const say = (text = '') => { if (human) log(scrub(text)); };

  const authLabel = apiKey ? `API key ${maskKey(apiKey)}` : opts.oauth ? 'OAuth sign-in' : 'OAuth sign-in unless a key is already set';
  say(`Genfire ${opts.mode === 'agent_setup' ? 'agent' : 'MCP'} setup — ${opts.uninstall ? 'uninstall' : `${url} (${authLabel})`}`);
  if (selectedIds.length === 0) {
    say('No supported AI hosts found (Claude Code, Claude Desktop, Cursor, VS Code, Codex, Gemini CLI, Windsurf).');
    say('Pass --client to set one up anyway, e.g. --client cursor,codex. In claude.ai: Settings → Connectors → Add custom connector → ' + url);
  }

  const describeMcp = (plan: HostPlan, applied: boolean) => {
    const verb = (VERB[plan.status] || [plan.status, plan.status])[applied ? 0 : 1];
    const where = plan.path ? `  ${plan.path.startsWith(ctx.home) ? `~${plan.path.slice(ctx.home.length)}` : plan.path}` : '';
    say(`  MCP     ${labelOf(plan.client).padEnd(15)}${verb}${where}`);
    if (!applied && plan.commands) for (const c of plan.commands) say(`                          $ ${commandLine(c, scrub)}`);
    if (plan.message) say(`                          ${plan.message}`);
    if (plan.manual) say(`                          Add this by hand:\n${JSON.stringify(plan.manual, null, 2).replace(/^/gm, '                            ')}`);
  };
  const describeSkills = (plan: SkillsPlan, applied: boolean) => {
    const verb = (VERB[plan.status] || [plan.status, plan.status])[applied ? 0 : 1];
    const label = plan.target === 'claude-code-plugin' ? 'Claude Code plugin' : plan.hosts.map(labelOf).join(', ');
    say(`  Skills  ${label.padEnd(15)}${verb}`);
    if (!applied && plan.commands) for (const c of plan.commands) say(`                          $ ${commandLine(c, scrub)}`);
    if (plan.message) say(`                          ${plan.message}`);
    if (plan.status !== 'unchanged' && plan.status !== 'added' && plan.manual) say(`                          By hand: ${plan.manual}`);
  };

  const changing = mcpPlans.filter((p) => p.file || p.commands).length + skillPlans.filter((p) => p.commands).length;
  let declined = false;
  // A person at a terminal confirms first; an agent or script that ran setup
  // already asked for exactly this (and --dry-run shows the plan without it).
  const prompted = !opts.dryRun && changing > 0 && Boolean(io.interactive) && !opts.yes && human;

  if (prompted) {
    for (const plan of mcpPlans) describeMcp(plan, false);
    for (const plan of skillPlans) describeSkills(plan, false);
    if (apiKey) say(`  The key is written into each host's config file. To sign in per host instead: --oauth`);
    const ok = await (io.confirm ?? askYesNo)('Apply these changes? [Y/n] ');
    if (!ok) {
      declined = true;
      say('Nothing changed.');
    }
  }

  const apply = !opts.dryRun && !declined;
  if (apply) {
    for (const plan of mcpPlans) {
      if (!plan.file && !plan.commands) continue;
      try {
        if (plan.file) plan.backup = writeWithBackup(plan.file.path, plan.file.after, plan.file.before);
        for (const command of plan.commands || []) {
          const result = ctx.run(command.cmd, command.args);
          if (result.status !== 0) {
            plan.status = 'error';
            plan.message = `${commandLine(command, scrub)} exited ${result.status}: ${scrub((result.stderr || result.stdout).trim().split('\n').slice(-3).join(' '))}`;
            break;
          }
        }
      } catch (err) {
        plan.status = 'error';
        plan.message = err instanceof Error ? err.message : String(err);
      }
    }
    for (const plan of skillPlans) {
      for (const command of plan.commands || []) {
        const result = ctx.run(command.cmd, command.args);
        const out = `${result.stderr}\n${result.stdout}`;
        // Re-adding a marketplace Claude Code already knows is not a failure.
        if (result.status !== 0 && !/already/i.test(out)) {
          plan.status = 'error';
          plan.message = `${commandLine(command, scrub)} exited ${result.status}: ${scrub(out.trim().split('\n').slice(-3).join(' '))}`;
          break;
        }
      }
    }
  }

  if (apply || !prompted) {
    if (prompted) say('');
    for (const plan of mcpPlans) describeMcp(plan, apply);
    for (const plan of skillPlans) describeSkills(plan, apply);
  }

  const nextSteps: string[] = [];
  if (apply) {
    for (const plan of mcpPlans) {
      if (plan.status === 'added' || plan.status === 'updated') {
        nextSteps.push(`${labelOf(plan.client)}: ${nextStep(plan.client, { usesKey: Boolean(plan.key), url })}`);
      }
    }
    if (skillPlans.some((p) => p.target === 'claude-code-plugin' && p.status === 'added')) {
      nextSteps.push('Claude Code: restart the session to load the Genfire skills plugin.');
    }
  }
  nextSteps.push('Verify for free: genfire credits --json  (in chat: ask for your Genfire credit balance)');
  if (human && apply) {
    say('');
    for (const step of nextSteps) say(`→ ${step}`);
  }

  const failed = mcpPlans.some((p) => p.status === 'error') || skillPlans.some((p) => p.status === 'error');
  const exitCode = failed
    ? EXIT_CODES.generic
    : declined
      ? EXIT_CODES.generic
      : selectedIds.length === 0
        ? EXIT_CODES.not_found
        : EXIT_CODES.ok;

  return {
    object: opts.mode,
    url,
    auth: opts.uninstall ? null : apiKey ? 'api_key' : opts.oauth ? 'oauth' : 'oauth_or_existing_key',
    api_key: maskKey(apiKey),
    dry_run: Boolean(opts.dryRun),
    uninstall: Boolean(opts.uninstall),
    declined,
    detected,
    mcp: mcpPlans.map((p) => ({
      client: p.client,
      status: p.status,
      ...(p.path ? { path: p.path } : {}),
      ...(p.backup ? { backup: p.backup } : {}),
      ...(p.commands ? { commands: p.commands.map((c) => commandLine(c, scrub)) } : {}),
      ...(p.message ? { message: scrub(p.message) } : {}),
      ...(p.manual ? { manual: p.manual } : {}),
      uses_api_key: Boolean(p.key),
      ...(apply && (p.status === 'added' || p.status === 'updated')
        ? { next_step: nextStep(p.client, { usesKey: Boolean(p.key), url }) } : {}),
    })),
    skills: skillPlans.map((p) => ({
      target: p.target,
      hosts: p.hosts,
      status: p.status,
      ...(p.commands ? { commands: p.commands.map((c) => commandLine(c, scrub)) } : {}),
      ...(p.message ? { message: p.message } : {}),
      ...(p.manual ? { manual: p.manual } : {}),
    })),
    next_steps: nextSteps,
    exit_code: exitCode,
  };
}
