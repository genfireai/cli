import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliError } from './errors.js';
import { parseClients, runHostSetup, type SetupOptions } from './hostSetup.js';
import { ENDPOINTS, HOST_IDS, type HostContext, type HostId, type RunResult } from './mcpHosts.js';
import { readCodexEntry, removeCodexEntry, upsertCodexEntry } from './codexToml.js';

// `genfire mcp setup` / `genfire agent setup` against a throwaway HOME. The
// host context is injected, so no real config on this machine is read or
// written and no real `claude` / `npx` ever runs. Ported from the
// installer's own suite (installer/test/installer.test.js).

const KEY = 'gfa_live_TESTKEY0123456789abcdefSECRET';

interface Sandbox {
  home: string;
  ctx: HostContext;
  paths: Record<string, string>;
  calls: string[][];
  read(path: string): string | null;
  json(path: string): Record<string, any>;
  snapshot(): Record<string, string | null>;
  setup(opts: Partial<SetupOptions>, io?: { interactive?: boolean; confirm?: () => Promise<boolean>; storedKey?: string | null }): Promise<{ report: Awaited<ReturnType<typeof runHostSetup>>; log: string }>;
  failNext(pattern: RegExp, result: RunResult): void;
  cleanup(): void;
}

function sandbox({ hosts = [...HOST_IDS] as HostId[], npx = true }: { hosts?: HostId[]; npx?: boolean } = {}): Sandbox {
  const home = mkdtempSync(join(tmpdir(), 'genfire-hostsetup-'));
  const appSupport = join(home, 'Library', 'Application Support');
  const dirs: Record<string, string> = {
    'claude-desktop': join(appSupport, 'Claude'),
    cursor: join(home, '.cursor'),
    vscode: join(appSupport, 'Code', 'User'),
    codex: join(home, '.codex'),
    gemini: join(home, '.gemini'),
    windsurf: join(home, '.codeium', 'windsurf'),
  };
  for (const host of hosts) if (host !== 'claude-code') mkdirSync(dirs[host], { recursive: true });
  const bins: Record<string, string> = {};
  if (hosts.includes('claude-code')) bins.claude = '/fake/bin/claude';
  if (npx) bins.npx = '/fake/bin/npx';
  const paths = {
    claudeCode: join(home, '.claude.json'),
    claudeDesktop: join(dirs['claude-desktop'], 'claude_desktop_config.json'),
    cursor: join(dirs.cursor, 'mcp.json'),
    vscode: join(dirs.vscode, 'mcp.json'),
    codex: join(dirs.codex, 'config.toml'),
    gemini: join(dirs.gemini, 'settings.json'),
    windsurf: join(dirs.windsurf, 'mcp_config.json'),
  };
  const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : null);
  const calls: string[][] = [];
  const failures: Array<[RegExp, RunResult]> = [];

  // A stand-in `claude` that keeps user-scope servers in ~/.claude.json the
  // way the real one does and, like it, refuses to add a name that exists.
  const run = (cmd: string, args: string[]): RunResult => {
    calls.push([cmd, ...args]);
    const line = [cmd, ...args].join(' ');
    const failure = failures.findIndex(([re]) => re.test(line));
    if (failure >= 0) return failures.splice(failure, 1)[0][1];
    if (cmd === bins.claude && args[0] === 'mcp') {
      const cfg = JSON.parse(read(paths.claudeCode) || '{}');
      cfg.mcpServers = cfg.mcpServers || {};
      if (args[1] === 'add') {
        const pos: string[] = [];
        const entry: Record<string, any> = { headers: {} };
        for (let i = 2; i < args.length; i += 1) {
          if (args[i] === '--transport') entry.type = args[++i];
          else if (args[i] === '--scope') i += 1;
          else if (args[i] === '--header') {
            const h = args[++i];
            const at = h.indexOf(':');
            entry.headers[h.slice(0, at).trim()] = h.slice(at + 1).trim();
          } else pos.push(args[i]);
        }
        if (cfg.mcpServers[pos[0]]) return { status: 1, stdout: '', stderr: `MCP server ${pos[0]} already exists` };
        cfg.mcpServers[pos[0]] = { type: entry.type, url: pos[1], ...(Object.keys(entry.headers).length ? { headers: entry.headers } : {}) };
      } else if (args[1] === 'remove') {
        delete cfg.mcpServers[args[2]];
      }
      writeFileSync(paths.claudeCode, JSON.stringify(cfg, null, 2));
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const ctx: HostContext = { env: { HOME: home }, platform: 'darwin', home, which: (c) => bins[c] ?? null, run };

  return {
    home,
    ctx,
    paths,
    calls,
    read,
    json: (p) => JSON.parse(readFileSync(p, 'utf8')),
    snapshot: () => Object.fromEntries(Object.entries(paths).map(([k, p]) => [k, read(p)])),
    async setup(opts, io = {}) {
      let log = '';
      const report = await runHostSetup(
        { mode: 'mcp_setup', clients: [], ...opts },
        { ctx, log: (line) => { log += `${line}\n`; }, interactive: false, storedKey: null, ...io }
      );
      return { report, log };
    },
    failNext(pattern, result) {
      failures.push([pattern, result]);
    },
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

test('sets up every detected host, then a second run changes nothing byte for byte', async (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const first = await s.setup({});
  assert.equal(first.report.exit_code, 0, first.log);
  const url = ENDPOINTS.mcp;
  assert.equal(s.json(s.paths.cursor).mcpServers.genfire.url, url);
  assert.deepEqual(s.json(s.paths.vscode).servers.genfire, { type: 'http', url });
  assert.equal(s.json(s.paths.gemini).mcpServers.genfire.httpUrl, url);
  assert.equal(s.json(s.paths.windsurf).mcpServers.genfire.serverUrl, url);
  assert.deepEqual(s.json(s.paths.claudeDesktop).mcpServers.genfire.args, ['-y', 'mcp-remote', url, '--transport', 'http-only']);
  assert.match(s.read(s.paths.codex)!, /^\[mcp_servers\.genfire\]\nurl = "https:\/\/mcp\.genfire\.ai\/mcp"\n/m);
  assert.match(s.read(s.paths.codex)!, /^tool_timeout_sec = 300$/m);
  assert.deepEqual(s.json(s.paths.claudeCode).mcpServers.genfire, { type: 'http', url });
  assert.equal(s.calls.length, 1);

  const before = s.snapshot();
  const second = await s.setup({ json: true });
  assert.equal(second.report.exit_code, 0);
  assert.equal(second.report.mcp.length, 7);
  for (const entry of second.report.mcp) assert.equal(entry.status, 'unchanged', String(entry.client));
  assert.deepEqual(s.snapshot(), before, 'a second run must leave every file byte-identical');
  assert.equal(s.calls.length, 1, 'a second run must not call the claude CLI');
  assert.equal(second.log, '', '--json prints nothing on the log stream');
});

test('--dry-run writes nothing, runs nothing and reports what it would do', async (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const { report, log } = await s.setup({ dryRun: true, apiKey: KEY });
  assert.equal(report.dry_run, true);
  assert.ok(report.mcp.every((p) => p.status === 'added'));
  assert.deepEqual(s.snapshot(), Object.fromEntries(Object.keys(s.paths).map((k) => [k, null])));
  assert.equal(s.calls.length, 0);
  assert.ok(!log.includes(KEY) && !JSON.stringify(report).includes(KEY), 'dry-run output leaks the key');
});

test('keeps every key it does not own and the file indent, and backs up the original once', async (t) => {
  const s = sandbox({ hosts: ['cursor', 'gemini', 'vscode'] });
  t.after(s.cleanup);
  const cursorOriginal = JSON.stringify({ mcpServers: { other: { url: 'https://example.com/mcp' } }, theme: 'dark' }, null, 4) + '\n';
  writeFileSync(s.paths.cursor, cursorOriginal);
  const geminiOriginal = JSON.stringify({ ui: { theme: 'GitHub' }, mcpServers: { local: { command: 'node', args: ['x.js'] } } }, null, '\t') + '\n';
  writeFileSync(s.paths.gemini, geminiOriginal);

  assert.equal((await s.setup({})).report.exit_code, 0);
  const cursor = s.json(s.paths.cursor);
  assert.deepEqual(cursor.mcpServers.other, { url: 'https://example.com/mcp' });
  assert.equal(cursor.theme, 'dark');
  assert.match(s.read(s.paths.cursor)!, /^ {4}"mcpServers"/m);
  assert.deepEqual(s.json(s.paths.gemini).mcpServers.local, { command: 'node', args: ['x.js'] });
  assert.match(s.read(s.paths.gemini)!, /^\t"ui"/m);
  assert.equal(s.read(`${s.paths.cursor}.bak-genfire`), cursorOriginal);
  assert.equal(existsSync(`${s.paths.vscode}.bak-genfire`), false, 'a file we created has nothing to back up');

  assert.equal((await s.setup({ endpoint: 'lite' })).report.exit_code, 0);
  assert.equal(s.json(s.paths.cursor).mcpServers.genfire.url, ENDPOINTS.lite);
  assert.equal(s.read(`${s.paths.cursor}.bak-genfire`), cursorOriginal, 'the backup keeps the real original');
});

test('the stored CLI key lands in every config, masked in every line printed', async (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const { report, log } = await s.setup({}, { storedKey: KEY });
  assert.equal(report.exit_code, 0, log);
  assert.equal(report.auth, 'api_key');
  assert.ok(!log.includes(KEY) && !JSON.stringify(report).includes(KEY), 'output leaks the key');
  assert.match(log, /gfa_live_…CRET/);
  for (const p of [s.paths.cursor, s.paths.windsurf, s.paths.claudeCode]) {
    assert.equal(s.json(p).mcpServers.genfire.headers.Authorization, `Bearer ${KEY}`);
  }
  assert.equal(s.json(s.paths.vscode).servers.genfire.headers.Authorization, `Bearer ${KEY}`);
  assert.match(s.read(s.paths.codex)!, new RegExp(`http_headers = \\{ Authorization = "Bearer ${KEY}" \\}`));
  const desktop = s.json(s.paths.claudeDesktop).mcpServers.genfire;
  assert.equal(desktop.env.GENFIRE_AUTH_HEADER, `Bearer ${KEY}`);
  assert.ok(!desktop.args.join(' ').includes(KEY), 'on Claude Desktop the key rides env, never argv');
});

test('a re-run without a key keeps the one in the config; --oauth removes it', async (t) => {
  const s = sandbox({ hosts: ['cursor', 'codex', 'claude-code'] });
  t.after(s.cleanup);
  assert.equal((await s.setup({ apiKey: KEY })).report.exit_code, 0);
  const again = await s.setup({ endpoint: 'claude' });
  assert.equal(again.report.exit_code, 0);
  assert.equal(s.json(s.paths.cursor).mcpServers.genfire.url, ENDPOINTS.claude);
  assert.equal(s.json(s.paths.cursor).mcpServers.genfire.headers.Authorization, `Bearer ${KEY}`);
  assert.match(s.read(s.paths.codex)!, /Bearer gfa_live_TESTKEY/);
  assert.equal(s.json(s.paths.claudeCode).mcpServers.genfire.url, ENDPOINTS.claude);

  assert.equal((await s.setup({ oauth: true })).report.exit_code, 0);
  assert.equal(s.json(s.paths.cursor).mcpServers.genfire.headers, undefined);
  assert.doesNotMatch(s.read(s.paths.codex)!, /http_headers/);
  assert.equal(s.json(s.paths.claudeCode).mcpServers.genfire.headers, undefined);
  // An update through the claude CLI removes before it adds (it refuses duplicates).
  assert.deepEqual(s.calls.map((c) => c[2]), ['add', 'remove', 'add', 'remove', 'add']);
});

test('remove takes out only the genfire entries; a second remove finds nothing', async (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  writeFileSync(s.paths.cursor, JSON.stringify({ mcpServers: { other: { url: 'https://example.com/mcp' } } }, null, 2) + '\n');
  writeFileSync(s.paths.codex, 'model = "o4"\n\n[mcp_servers.other]\nurl = "https://example.com/mcp"\n');
  assert.equal((await s.setup({ apiKey: KEY })).report.exit_code, 0);
  const removed = await s.setup({ uninstall: true });
  assert.equal(removed.report.exit_code, 0);
  for (const entry of removed.report.mcp) assert.equal(entry.status, 'removed', String(entry.client));
  assert.deepEqual(s.json(s.paths.cursor), { mcpServers: { other: { url: 'https://example.com/mcp' } } });
  assert.equal(s.read(s.paths.codex), 'model = "o4"\n\n[mcp_servers.other]\nurl = "https://example.com/mcp"\n');
  assert.equal(s.json(s.paths.claudeCode).mcpServers.genfire, undefined);
  const again = await s.setup({ uninstall: true });
  assert.ok(again.report.mcp.every((p) => p.status === 'absent'));
});

test('a config it cannot edit safely is skipped, left byte-identical, and the entry printed with a placeholder', async (t) => {
  const s = sandbox({ hosts: ['vscode', 'codex'] });
  t.after(s.cleanup);
  const jsonc = '{\n  // my servers\n  "servers": {}\n}\n';
  writeFileSync(s.paths.vscode, jsonc);
  const inline = '[mcp_servers]\ngenfire = { url = "https://mcp.genfire.ai/mcp" }\n';
  writeFileSync(s.paths.codex, inline);
  const { report } = await s.setup({ apiKey: KEY, json: true });
  const byHost = Object.fromEntries(report.mcp.map((p) => [p.client, p]));
  assert.equal(byHost.vscode.status, 'skipped');
  assert.equal((byHost.vscode.manual as any).servers.genfire.headers.Authorization, 'Bearer YOUR_GENFIRE_API_KEY');
  assert.equal(byHost.codex.status, 'skipped');
  assert.equal(s.read(s.paths.vscode), jsonc);
  assert.equal(s.read(s.paths.codex), inline);
  assert.ok(!JSON.stringify(report).includes(KEY));
});

test('no host found exits 7 and writes nothing; --client sets one up anyway', async (t) => {
  const s = sandbox({ hosts: [] });
  t.after(s.cleanup);
  const none = await s.setup({});
  assert.equal(none.report.exit_code, 7);
  assert.deepEqual(none.report.mcp, []);
  const forced = await s.setup({ clients: ['cursor'] });
  assert.equal(forced.report.exit_code, 0);
  assert.equal(s.json(s.paths.cursor).mcpServers.genfire.url, ENDPOINTS.mcp);
});

test('--client takes aliases and commas; an unknown host or bad URL is a usage error (exit 2)', () => {
  assert.deepEqual(parseClients(['claude,desktop', 'gemini-cli']), ['claude-code', 'claude-desktop', 'gemini']);
  assert.deepEqual(parseClients(['all']), [...HOST_IDS]);
  assert.throws(() => parseClients(['notepad']), (err: unknown) => err instanceof CliError && err.exitCode === 2);
});

test('--url allows https anywhere and http only on this machine; --api-key with --oauth is refused', async (t) => {
  const s = sandbox({ hosts: ['cursor'] });
  t.after(s.cleanup);
  for (const url of ['http://example.com/mcp', 'ftp://x/mcp', 'not a url', 'https://user:pw@example.com/mcp']) {
    await assert.rejects(s.setup({ url }), (err: unknown) => err instanceof CliError && err.exitCode === 2, url);
  }
  assert.equal((await s.setup({ url: 'http://127.0.0.1:8080/mcp' })).report.exit_code, 0);
  await assert.rejects(s.setup({ apiKey: KEY, oauth: true }), (err: unknown) => err instanceof CliError && err.exitCode === 2);
  await assert.rejects(s.setup({ apiKey: 'has space' }), (err: unknown) => err instanceof CliError && err.exitCode === 2);
});

test('a person at a terminal is asked first, and "no" changes nothing; agents are never asked', async (t) => {
  const s = sandbox({ hosts: ['cursor'] });
  t.after(s.cleanup);
  let asked = 0;
  const declined = await s.setup({}, { interactive: true, confirm: async () => { asked += 1; return false; } });
  assert.equal(asked, 1);
  assert.equal(declined.report.declined, true);
  assert.notEqual(declined.report.exit_code, 0);
  assert.equal(s.read(s.paths.cursor), null);

  const agent = await s.setup({}, { interactive: false, confirm: async () => { asked += 1; return false; } });
  assert.equal(asked, 1, 'a non-interactive run must not prompt');
  assert.equal(agent.report.exit_code, 0);
  assert.equal(s.json(s.paths.cursor).mcpServers.genfire.url, ENDPOINTS.mcp);
});

test('a failing claude CLI marks that host failed (exit 1) and leaves the others set up', async (t) => {
  const s = sandbox({ hosts: ['claude-code', 'cursor'] });
  t.after(s.cleanup);
  s.failNext(/mcp add/, { status: 1, stdout: '', stderr: `boom ${KEY}` });
  const { report } = await s.setup({ apiKey: KEY });
  assert.equal(report.exit_code, 1);
  const byHost = Object.fromEntries(report.mcp.map((p) => [p.client, p]));
  assert.equal(byHost['claude-code'].status, 'error');
  assert.ok(!String(byHost['claude-code'].message).includes(KEY), 'a failure message leaks the key');
  assert.equal(byHost.cursor.status, 'added');
});

test('agent setup: installs the Claude Code plugin and the skills for the other hosts', async (t) => {
  const s = sandbox({ hosts: ['claude-code', 'codex', 'cursor', 'vscode'] });
  t.after(s.cleanup);
  const { report } = await s.setup({ mode: 'agent_setup' });
  assert.equal(report.exit_code, 0);
  assert.equal(report.object, 'agent_setup');
  const plugin = report.skills.find((p) => p.target === 'claude-code-plugin')!;
  const skills = report.skills.find((p) => p.target === 'agent-skills')!;
  assert.equal(plugin.status, 'added');
  assert.equal(skills.status, 'added');
  const lines = s.calls.map((c) => c.join(' '));
  assert.ok(lines.some((l) => /claude plugin marketplace add genfireai\/skills$/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /claude plugin install genfire@genfire --scope user$/.test(l)), lines.join('\n'));
  const npx = s.calls.find((c) => c[0] === '/fake/bin/npx')!;
  assert.ok(npx, 'npx skills was not run');
  assert.deepEqual(npx.slice(1, 5), ['-y', 'skills', 'add', 'genfireai/skills']);
  const agents = npx.slice(npx.indexOf('--agent') + 1);
  assert.deepEqual(agents.sort(), ['codex', 'cursor', 'github-copilot']);
  // The MCP side ran too.
  assert.ok(report.mcp.every((p) => p.status === 'added'));
});

test('agent setup: an installed plugin and skills are left alone; --no-mcp / --no-skills pick one side', async (t) => {
  const s = sandbox({ hosts: ['claude-code', 'codex'] });
  t.after(s.cleanup);
  mkdirSync(join(s.home, '.claude', 'plugins'), { recursive: true });
  writeFileSync(join(s.home, '.claude', 'plugins', 'known_marketplaces.json'), JSON.stringify({ gf: { source: { source: 'github', repo: 'genfireai/skills' } } }));
  writeFileSync(join(s.home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'genfire@gf': [{ scope: 'user' }] } }));
  mkdirSync(join(s.home, '.agents', 'skills', 'genfire-generate'), { recursive: true });

  const onlySkills = await s.setup({ mode: 'agent_setup', mcp: false });
  assert.equal(onlySkills.report.exit_code, 0);
  assert.deepEqual(onlySkills.report.mcp, []);
  assert.ok(onlySkills.report.skills.every((p) => p.status === 'unchanged'));
  assert.equal(s.calls.length, 0);

  const onlyMcp = await s.setup({ mode: 'agent_setup', skills: false });
  assert.deepEqual(onlyMcp.report.skills, []);
  assert.ok(onlyMcp.report.mcp.length > 0);
});

test('agent setup: no npx means the skills step is skipped with the command to run by hand', async (t) => {
  const s = sandbox({ hosts: ['cursor'], npx: false });
  t.after(s.cleanup);
  const { report } = await s.setup({ mode: 'agent_setup' });
  const skills = report.skills.find((p) => p.target === 'agent-skills')!;
  assert.equal(skills.status, 'skipped');
  assert.match(String(skills.manual), /^npx -y skills add genfireai\/skills /);
  assert.equal(report.exit_code, 0, 'a skipped optional step is not a failure');
});

test('agent setup: a failing skills install is reported (exit 1); "already added" is not a failure', async (t) => {
  const s = sandbox({ hosts: ['claude-code', 'cursor'] });
  t.after(s.cleanup);
  s.failNext(/plugin marketplace add/, { status: 1, stdout: '', stderr: 'Marketplace genfire is already added' });
  s.failNext(/skills add/, { status: 1, stdout: '', stderr: 'network down' });
  const { report } = await s.setup({ mode: 'agent_setup' });
  const plugin = report.skills.find((p) => p.target === 'claude-code-plugin')!;
  const skills = report.skills.find((p) => p.target === 'agent-skills')!;
  assert.equal(plugin.status, 'added');
  assert.equal(skills.status, 'error');
  assert.equal(report.exit_code, 1);
});

test('codexToml: upsert keeps user keys and sub-tables; remove takes our tables only', () => {
  const original = [
    'model = "gpt-5"',
    '',
    '[mcp_servers.genfire]',
    'url = "https://old.example.com/mcp"',
    'enabled = false',
    'tool_timeout_sec = 120',
    'http_headers = { "X-Team" = "a" }',
    '',
    '[mcp_servers.genfire.tools.generate_video]',
    'approval_mode = "approve"',
    '',
    '[mcp_servers.other]',
    'url = "https://example.com/mcp"',
    '',
  ].join('\n');
  const up = upsertCodexEntry(original, { url: ENDPOINTS.mcp, key: KEY, timeoutSec: 300 });
  assert.ok(up.text);
  assert.match(up.text, /^enabled = false$/m);
  assert.match(up.text, /^tool_timeout_sec = 120$/m, 'a timeout the user chose is kept');
  assert.doesNotMatch(up.text, /tool_timeout_sec = 300/);
  assert.match(up.text, new RegExp(`^http_headers = \\{ Authorization = "Bearer ${KEY}", X-Team = "a" \\}$`, 'm'));
  assert.match(up.text, /^\[mcp_servers\.genfire\.tools\.generate_video\]\napproval_mode = "approve"$/m);
  const entry = readCodexEntry(up.text);
  assert.equal(entry.url, ENDPOINTS.mcp);
  assert.equal(entry.key, KEY);
  const removed = removeCodexEntry(up.text);
  assert.equal(removed.text, 'model = "gpt-5"\n\n[mcp_servers.other]\nurl = "https://example.com/mcp"\n');
  assert.ok(readCodexEntry('[mcp_servers]\ngenfire = { url = "x" }\n').conflict);
});
