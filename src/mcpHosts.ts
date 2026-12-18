// Where each AI host keeps its MCP config, how to detect it, and the exact
// entry it needs. Ported from installer/src/clients.js (the unpublished
// @genfire/mcp-installer), so `genfire mcp setup` / `genfire agent setup`
// cover the same seven hosts. Every plan() is pure: it reads, computes the
// change and returns it; the command decides whether to apply it.
//
// Config shapes, from each host's own documentation (checked 2026-10-27,
// re-read 2026-12-17):
//   Claude Code    `claude mcp add --transport http --scope user` (code.claude.com/docs/en/mcp)
//   Claude Desktop claude_desktop_config.json is stdio-only; remote servers go
//                  through Settings → Connectors, or the `mcp-remote` stdio bridge
//   Cursor         ~/.cursor/mcp.json  { mcpServers: { name: { url, headers } } }
//   VS Code        user-profile mcp.json  { servers: { name: { type: "http", url, headers } } }
//   Codex          ~/.codex/config.toml  [mcp_servers.name] url / http_headers
//   Gemini CLI     ~/.gemini/settings.json  { mcpServers: { name: { httpUrl, headers } } }
//   Windsurf       mcp_config.json  { mcpServers: { name: { serverUrl, headers } } } — the
//                  legacy ~/.codeium/windsurf path and the current ~/.config/devin path
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { readCodexEntry, removeCodexEntry, upsertCodexEntry } from './codexToml.js';

export const SERVER_NAME = 'genfire';

/** Public Genfire MCP endpoints, by --endpoint value. */
export const ENDPOINTS = {
  mcp: 'https://mcp.genfire.ai/mcp',
  claude: 'https://mcp.genfire.ai/claude',
  lite: 'https://mcp.genfire.ai/lite',
} as const;
export type EndpointName = keyof typeof ENDPOINTS;
export const MCP_SERVER_URL = ENDPOINTS.mcp;

export const HOST_IDS = ['claude-code', 'claude-desktop', 'cursor', 'vscode', 'codex', 'gemini', 'windsurf'] as const;
export type HostId = (typeof HOST_IDS)[number];

export const HOST_ALIASES: Record<string, HostId> = {
  'claude-code': 'claude-code',
  claudecode: 'claude-code',
  claude: 'claude-code',
  'claude-desktop': 'claude-desktop',
  desktop: 'claude-desktop',
  cursor: 'cursor',
  vscode: 'vscode',
  'vs-code': 'vscode',
  code: 'vscode',
  copilot: 'vscode',
  codex: 'codex',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  windsurf: 'windsurf',
  devin: 'windsurf',
};

export interface RunResult { status: number; stdout: string; stderr: string }

export interface HostContext {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home: string;
  which(command: string): string | null;
  run(cmd: string, args: string[]): RunResult;
}

export interface Desired {
  url: string;
  apiKey: string | null;
  oauth: boolean;
  uninstall: boolean;
  serverName?: string;
  toolTimeoutSec?: number;
}

export type PlanStatus = 'added' | 'updated' | 'removed' | 'unchanged' | 'absent' | 'skipped' | 'error';

export interface HostCommand { cmd: string; args: string[] }

export interface HostPlan {
  client: HostId;
  status: PlanStatus;
  path?: string;
  key?: string | null;
  file?: { path: string; before: string | null; after: string };
  commands?: HostCommand[];
  message?: string;
  manual?: Record<string, unknown>;
  backup?: string | null;
}

export interface Host {
  id: HostId;
  label: string;
  detect(ctx: HostContext): boolean;
  plan(ctx: HostContext, desired: Desired, opts?: { forced?: boolean }): HostPlan[];
}

// ── small helpers (installer/src/util.js + files.js) ────────────────────────

export function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Resolve a command on PATH the way a shell would (PATHEXT on Windows). */
export function which(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const pathVar = env.PATH ?? env.Path ?? '';
  const sep = platform === 'win32' ? ';' : delimiter;
  const exts = platform === 'win32' ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const dir of pathVar.split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, command + ext);
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
      } catch {
        /* unreadable entry: keep looking */
      }
    }
  }
  return null;
}

/** Quote one argument for cmd.exe (only used for .cmd/.bat shims on Windows). */
function quoteForCmd(arg: string): string {
  if (/^[A-Za-z0-9._:/=@+*-]+$/.test(arg)) return arg;
  return `"${String(arg).replace(/"/g, '""')}"`;
}

export function makeHostContext(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): HostContext {
  const home = env.HOME || env.USERPROFILE || homedir();
  return {
    env,
    platform,
    home,
    which: (command) => which(command, env, platform),
    run(cmd, args) {
      // Windows resolves `claude` / `npx` to a .cmd shim, which Node only
      // starts through a shell; everywhere else no shell is involved at all.
      const viaShell = platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
      const result = viaShell
        ? spawnSync([cmd, ...args].map(quoteForCmd).join(' '), { shell: true, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 })
        : spawnSync(cmd, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 });
      return {
        status: typeof result.status === 'number' ? result.status : 1,
        stdout: result.stdout || '',
        stderr: result.stderr || (result.error ? result.error.message : ''),
      };
    },
  };
}

/** Order-sensitive structural equality for JSON values. */
function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Copy of `headers` with Authorization set to the key, or removed when key is null. */
export function withAuthorization(headers: unknown, key: string | null): Record<string, string> | undefined {
  const next: Record<string, string> = {};
  if (isObject(headers)) {
    for (const [name, value] of Object.entries(headers)) {
      if (name.toLowerCase() === 'authorization') continue;
      next[name] = String(value);
    }
  }
  if (key) next.Authorization = `Bearer ${key}`;
  return Object.keys(next).length > 0 ? next : undefined;
}

function bearerFrom(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

function bearerFromHeaders(headers: unknown): string | null {
  if (!isObject(headers)) return null;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === 'authorization') return bearerFrom(value);
  }
  return null;
}

/** gfa_live_abc…wxyz — enough to recognise a key, never enough to use it. */
export function maskKey(key: string | null | undefined): string | null {
  if (!key) return null;
  if (key.length <= 12) return '****';
  return `${key.slice(0, 9)}…${key.slice(-4)}`;
}

/** Replace every occurrence of the key in a string with its masked form. */
export function redact(text: string, key: string | null | undefined): string {
  if (!key) return text;
  return text.split(key).join(maskKey(key) ?? '****');
}

/** Raw file text, or null when the file does not exist. */
export function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function detectIndent(text: string | null): string | number {
  if (!text) return 2;
  const match = text.match(/^([ \t]+)\S/m);
  if (!match) return 2;
  return match[1].startsWith('\t') ? '\t' : match[1].length;
}

/**
 * Parse a JSON config. VS Code and Cursor accept comments, and rewriting such
 * a file through JSON.stringify would delete them, so a non-plain-JSON file is
 * reported and skipped (the entry is printed to paste by hand instead).
 */
export function parseJsonConfig(text: string | null): { root: Record<string, unknown>; error?: undefined } | { error: string; root?: undefined } {
  if (text === null || text.trim() === '') return { root: {} };
  try {
    const root = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!isObject(root)) return { error: 'the file is not a JSON object' };
    return { root };
  } catch {
    return { error: 'the file is not plain JSON (comments or trailing commas?), so it was left untouched' };
  }
}

/** Serialize in the file's own style (indent, line endings), one trailing newline. */
export function serializeJson(root: unknown, originalText: string | null): string {
  const eol = originalText && originalText.includes('\r\n') ? '\r\n' : '\n';
  const body = JSON.stringify(root, null, detectIndent(originalText));
  return (eol === '\n' ? body : body.replace(/\n/g, '\r\n')) + eol;
}

export const BACKUP_SUFFIX = '.bak-genfire';

/**
 * Write `after` to `path`, backing the original up to <path>.bak-genfire the
 * first time only, so repeated runs never overwrite the user's real original.
 */
export function writeWithBackup(path: string, after: string, before: string | null): string | null {
  mkdirSync(dirname(path), { recursive: true });
  let backup: string | null = null;
  if (before !== null && !existsSync(path + BACKUP_SUFFIX)) {
    copyFileSync(path, path + BACKUP_SUFFIX);
    backup = path + BACKUP_SUFFIX;
  }
  writeFileSync(path, after, 'utf8');
  return backup;
}

// ── hosts ────────────────────────────────────────────────────────────────────

// Genfire's synchronous generations can run for minutes. Codex's default tool
// timeout is 60s, which would cut a long image or music run off mid-flight.
const CODEX_TOOL_TIMEOUT_SEC = 300;

// Keys earlier `genfire mcp setup` builds or other shapes left behind.
const STDIO_KEYS = ['command', 'args', 'env', 'envFile', 'cwd'];
const STALE_KEYS = ['transport'];

function omit(obj: unknown, keys: string[]): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(isObject(obj) ? obj : {}) };
  for (const key of keys) delete next[key];
  return next;
}

const nameOf = (desired: Desired) => desired.serverName || SERVER_NAME;

function userConfigDir(ctx: HostContext): string {
  if (ctx.platform === 'win32') return ctx.env.APPDATA || join(ctx.home, 'AppData', 'Roaming');
  if (ctx.platform === 'darwin') return join(ctx.home, 'Library', 'Application Support');
  return ctx.env.XDG_CONFIG_HOME || join(ctx.home, '.config');
}

function xdgConfigDir(ctx: HostContext): string {
  if (ctx.platform === 'win32') return ctx.env.APPDATA || join(ctx.home, 'AppData', 'Roaming');
  return ctx.env.XDG_CONFIG_HOME || join(ctx.home, '.config');
}

/** Which key to write: the one passed, else (unless --oauth) the one already there. */
function chooseKey(desired: Desired, existingKey: string | null): string | null {
  if (desired.apiKey) return desired.apiKey;
  if (desired.oauth) return null;
  return existingKey || null;
}

interface JsonHostSpec {
  id: HostId;
  label: string;
  container: string;
  detect(ctx: HostContext): boolean;
  paths(ctx: HostContext, opts: { forced: boolean }): string[];
  existingKey(entry: unknown): string | null;
  build(existing: unknown, url: string, key: string | null): Record<string, unknown>;
}

function planJsonFile(spec: JsonHostSpec, desired: Desired, path: string): HostPlan {
  const before = readText(path);
  const parsed = parseJsonConfig(before);
  const name = nameOf(desired);
  const base = { client: spec.id, path };
  if (parsed.error !== undefined) {
    return {
      ...base,
      status: 'skipped',
      message: `${path}: ${parsed.error}.`,
      // Printed for the user to paste: a placeholder, never the key itself.
      manual: desired.uninstall ? undefined : {
        [spec.container]: { [name]: spec.build({}, desired.url, desired.apiKey ? 'YOUR_GENFIRE_API_KEY' : null) },
      },
    };
  }
  const root = parsed.root;
  const container = root[spec.container];
  if (container !== undefined && !isObject(container)) {
    return { ...base, status: 'skipped', message: `${path}: "${spec.container}" is not an object, so it was left untouched.` };
  }
  const existing = isObject(container) ? container[name] : undefined;

  if (desired.uninstall) {
    if (existing === undefined) return { ...base, status: 'absent' };
    const nextContainer = { ...(container as Record<string, unknown>) };
    delete nextContainer[name];
    return { ...base, status: 'removed', file: { path, before, after: serializeJson({ ...root, [spec.container]: nextContainer }, before) } };
  }

  const key = chooseKey(desired, spec.existingKey(existing));
  const entry = spec.build(existing, desired.url, key);
  if (existing !== undefined && sameJson(existing, entry)) return { ...base, status: 'unchanged', key };
  const next = { ...root, [spec.container]: { ...(isObject(container) ? container : {}), [name]: entry } };
  return {
    ...base,
    status: existing === undefined ? 'added' : 'updated',
    key,
    file: { path, before, after: serializeJson(next, before) },
  };
}

const JSON_SPECS = new Map<HostId, JsonHostSpec>();

function jsonHost(spec: JsonHostSpec): Host {
  JSON_SPECS.set(spec.id, spec);
  return {
    id: spec.id,
    label: spec.label,
    detect: spec.detect,
    plan(ctx, desired, { forced = false } = {}) {
      const paths = spec.paths(ctx, { forced });
      if (paths.length === 0) return [{ client: spec.id, status: 'absent', message: `${spec.label} not found` }];
      return paths.map((path) => planJsonFile(spec, desired, path));
    },
  };
}

const cursor = jsonHost({
  id: 'cursor',
  label: 'Cursor',
  container: 'mcpServers',
  detect: (ctx) => isDir(join(ctx.home, '.cursor')) || Boolean(ctx.which('cursor')),
  paths: (ctx) => [join(ctx.home, '.cursor', 'mcp.json')],
  existingKey: (entry) => bearerFromHeaders(isObject(entry) ? entry.headers : undefined),
  build(existing, url, key) {
    const entry = omit(existing, [...STDIO_KEYS, ...STALE_KEYS, 'type', 'serverUrl', 'httpUrl']);
    entry.url = url;
    const headers = withAuthorization(entry.headers, key);
    if (headers) entry.headers = headers;
    else delete entry.headers;
    return entry;
  },
});

function vscodeUserDir(ctx: HostContext): string {
  return join(userConfigDir(ctx), 'Code', 'User');
}

const vscode = jsonHost({
  id: 'vscode',
  label: 'VS Code',
  container: 'servers',
  detect: (ctx) => isDir(vscodeUserDir(ctx)) || Boolean(ctx.which('code')),
  paths: (ctx) => [join(vscodeUserDir(ctx), 'mcp.json')],
  existingKey: (entry) => bearerFromHeaders(isObject(entry) ? entry.headers : undefined),
  build(existing, url, key) {
    const entry = omit(existing, [...STDIO_KEYS, ...STALE_KEYS, 'serverUrl', 'httpUrl']);
    entry.type = 'http';
    entry.url = url;
    const headers = withAuthorization(entry.headers, key);
    if (headers) entry.headers = headers;
    else delete entry.headers;
    return entry;
  },
});

const gemini = jsonHost({
  id: 'gemini',
  label: 'Gemini CLI',
  container: 'mcpServers',
  detect: (ctx) => isDir(join(ctx.home, '.gemini')) || Boolean(ctx.which('gemini')),
  paths: (ctx) => [join(ctx.home, '.gemini', 'settings.json')],
  existingKey: (entry) => bearerFromHeaders(isObject(entry) ? entry.headers : undefined),
  build(existing, url, key) {
    // `url` means SSE to Gemini CLI; Streamable HTTP is `httpUrl`.
    const entry = omit(existing, [...STDIO_KEYS, ...STALE_KEYS, 'url', 'type', 'serverUrl']);
    entry.httpUrl = url;
    const headers = withAuthorization(entry.headers, key);
    if (headers) entry.headers = headers;
    else delete entry.headers;
    return entry;
  },
});

/** Every Windsurf install present: the legacy Codeium path and the current one. */
function windsurfPaths(ctx: HostContext, { forced }: { forced: boolean }): string[] {
  const legacyDir = join(ctx.home, '.codeium', 'windsurf');
  const currentDir = join(xdgConfigDir(ctx), 'devin');
  const found: string[] = [];
  if (isDir(legacyDir)) found.push(join(legacyDir, 'mcp_config.json'));
  if (isDir(currentDir)) found.push(join(currentDir, 'mcp_config.json'));
  if (found.length === 0 && forced) found.push(join(currentDir, 'mcp_config.json'));
  return found;
}

const windsurf = jsonHost({
  id: 'windsurf',
  label: 'Windsurf',
  container: 'mcpServers',
  detect: (ctx) => windsurfPaths(ctx, { forced: false }).length > 0,
  paths: (ctx, opts) => windsurfPaths(ctx, opts),
  existingKey: (entry) => bearerFromHeaders(isObject(entry) ? entry.headers : undefined),
  build(existing, url, key) {
    const entry = omit(existing, [...STDIO_KEYS, ...STALE_KEYS, 'url', 'type', 'httpUrl']);
    entry.serverUrl = url;
    const headers = withAuthorization(entry.headers, key);
    if (headers) entry.headers = headers;
    else delete entry.headers;
    return entry;
  },
});

function claudeDesktopDir(ctx: HostContext): string {
  return join(userConfigDir(ctx), 'Claude');
}

// Claude Desktop launches local (stdio) servers from this file and connects
// to remote ones only as Connectors. `mcp-remote` bridges the two: a stdio
// process that speaks Streamable HTTP to our server and runs the OAuth flow
// itself when no key is given. The key travels in env, not argv, so it is not
// visible in the process list.
export const DESKTOP_AUTH_ENV = 'GENFIRE_AUTH_HEADER';

const claudeDesktop = jsonHost({
  id: 'claude-desktop',
  label: 'Claude Desktop',
  container: 'mcpServers',
  detect: (ctx) => isDir(claudeDesktopDir(ctx)),
  paths: (ctx) => [join(claudeDesktopDir(ctx), 'claude_desktop_config.json')],
  existingKey: (entry) => {
    const record = isObject(entry) ? entry : {};
    const env = isObject(record.env) ? record.env : {};
    const transport = isObject(record.transport) ? record.transport : {};
    // Older `genfire mcp setup` builds wrote a { transport: { headers } } shape
    // Desktop never read. Carry its key across while replacing the shape.
    return bearerFrom(env[DESKTOP_AUTH_ENV]) || bearerFromHeaders(transport.headers);
  },
  build(existing, url, key) {
    const entry = omit(existing, ['transport', 'url', 'type', 'headers', 'serverUrl', 'httpUrl']);
    entry.command = 'npx';
    const args = ['-y', 'mcp-remote', url, '--transport', 'http-only'];
    const env = omit(entry.env, [DESKTOP_AUTH_ENV]);
    if (key) {
      args.push('--header', `Authorization:\${${DESKTOP_AUTH_ENV}}`);
      env[DESKTOP_AUTH_ENV] = `Bearer ${key}`;
    }
    entry.args = args;
    if (Object.keys(env).length > 0) entry.env = env;
    else delete entry.env;
    return entry;
  },
});

function codexHome(ctx: HostContext): string {
  return ctx.env.CODEX_HOME || join(ctx.home, '.codex');
}

const codex: Host = {
  id: 'codex',
  label: 'Codex',
  detect: (ctx) => isDir(codexHome(ctx)) || Boolean(ctx.which('codex')),
  plan(ctx, desired) {
    const path = join(codexHome(ctx), 'config.toml');
    const before = readText(path);
    const base = { client: 'codex' as const, path };
    const name = nameOf(desired);
    const current = readCodexEntry(before, name);
    if (current.conflict) {
      return [{ ...base, status: 'skipped', message: `${path}: ${current.conflict}; edit it by hand.` }];
    }
    if (desired.uninstall) {
      if (!current.exists) return [{ ...base, status: 'absent' }];
      const result = removeCodexEntry(before, name);
      if (result.conflict !== undefined) return [{ ...base, status: 'skipped', message: `${path}: ${result.conflict}.` }];
      return [{ ...base, status: 'removed', file: { path, before, after: result.text } }];
    }
    const key = chooseKey(desired, current.exists ? current.key ?? null : null);
    const result = upsertCodexEntry(before, {
      url: desired.url, key, timeoutSec: desired.toolTimeoutSec || CODEX_TOOL_TIMEOUT_SEC, name,
    });
    if (result.conflict !== undefined) return [{ ...base, status: 'skipped', message: `${path}: ${result.conflict}; edit it by hand.` }];
    if (before !== null && result.text === before) return [{ ...base, status: 'unchanged', key }];
    const plan: HostPlan = {
      ...base,
      status: current.exists ? 'updated' : 'added',
      key,
      file: { path, before, after: result.text },
    };
    if (result.keptUnreadableHeaders && key) {
      plan.message = `${path}: kept your existing http_headers line as written; add the Authorization header there yourself.`;
    }
    return [plan];
  },
};

// Claude Code owns its config file and rewrites it while running, so we never
// edit it — we read it to decide, and change it through the `claude` CLI.
function claudeCodeConfigPath(ctx: HostContext): string {
  return ctx.env.CLAUDE_CONFIG_DIR ? join(ctx.env.CLAUDE_CONFIG_DIR, '.claude.json') : join(ctx.home, '.claude.json');
}

/** `claude mcp add … --scope user`: every project on this machine, not only the current folder. */
export function claudeCodeAddArgs(name: string, url: string, headers?: Record<string, string>): string[] {
  return [
    'mcp', 'add',
    '--transport', 'http',
    '--scope', 'user',
    name, url,
    // Headers go LAST: `--header <header...>` is variadic, so anything after
    // it — the name and URL included — would be read as more header values.
    ...Object.entries(headers || {}).flatMap(([header, value]) => ['--header', `${header}: ${value}`]),
  ];
}

const claudeCode: Host = {
  id: 'claude-code',
  label: 'Claude Code',
  detect: (ctx) => Boolean(ctx.which('claude')),
  plan(ctx, desired) {
    const binary = ctx.which('claude');
    const base = { client: 'claude-code' as const };
    if (!binary) {
      return [{ ...base, status: 'skipped', message: 'the claude CLI is not on PATH. Install Claude Code first: https://code.claude.com' }];
    }
    const parsed = parseJsonConfig(readText(claudeCodeConfigPath(ctx)));
    const servers = parsed.root && isObject(parsed.root.mcpServers) ? parsed.root.mcpServers : {};
    const name = nameOf(desired);
    const existing = servers[name];
    const remove: HostCommand = { cmd: binary, args: ['mcp', 'remove', name, '--scope', 'user'] };

    if (desired.uninstall) {
      if (existing === undefined) return [{ ...base, status: 'absent' }];
      return [{ ...base, status: 'removed', commands: [remove] }];
    }
    const existingHeaders = isObject(existing) ? existing.headers : undefined;
    const key = chooseKey(desired, bearerFromHeaders(existingHeaders));
    const headers = withAuthorization(existingHeaders, key);
    const wanted = { type: 'http', url: desired.url, ...(headers ? { headers } : {}) };
    const current = isObject(existing)
      ? { type: existing.type, url: existing.url, ...(existing.headers ? { headers: existing.headers } : {}) }
      : undefined;
    if (current && sameJson(current, wanted)) return [{ ...base, status: 'unchanged', key }];
    const add: HostCommand = { cmd: binary, args: claudeCodeAddArgs(name, desired.url, headers) };
    return [{
      ...base,
      status: existing === undefined ? 'added' : 'updated',
      key,
      commands: existing === undefined ? [add] : [remove, add],
    }];
  },
};

export const HOSTS: Host[] = [claudeCode, claudeDesktop, cursor, vscode, codex, gemini, windsurf];

export function hostById(id: HostId): Host {
  const host = HOSTS.find((h) => h.id === id);
  if (!host) throw new Error(`Unknown host ${id}`);
  return host;
}

export function labelOf(id: HostId): string {
  return HOSTS.find((h) => h.id === id)?.label || id;
}

export type JsonHostId = 'claude-desktop' | 'cursor' | 'vscode' | 'gemini' | 'windsurf';

/** The entry one JSON-config host needs, built from whatever entry is there now. */
export function buildJsonEntry(id: JsonHostId, existing: unknown, url: string, key: string | null): Record<string, unknown> {
  const spec = JSON_SPECS.get(id);
  if (!spec) throw new Error(`${id} is not a JSON-config host`);
  return spec.build(existing, url, key);
}

/** What to tell the user after a successful change. */
export function nextStep(id: HostId, { usesKey, url, serverName = SERVER_NAME }: { usesKey: boolean; url: string; serverName?: string }): string {
  if (usesKey) {
    if (id === 'claude-code') return 'Start a new Claude Code session to load it.';
    return `Restart ${labelOf(id)} to load it.`;
  }
  switch (id) {
    case 'claude-code': return `In Claude Code, run /mcp, pick ${serverName} and choose Authenticate (or: claude mcp login ${serverName}).`;
    case 'claude-desktop': return `Restart Claude Desktop; a browser window opens to sign in. Simpler alternative: Settings → Connectors → Add custom connector → ${url}`;
    case 'cursor': return 'Restart Cursor; it asks you to sign in to Genfire the first time the agent uses it.';
    case 'vscode': return 'Reload VS Code; it opens a browser to sign in to Genfire on first use.';
    case 'codex': return `Run: codex mcp login ${serverName}`;
    case 'gemini': return `Start gemini and run: /mcp auth ${serverName}`;
    case 'windsurf': return 'Refresh MCP servers in Windsurf; it asks you to sign in to Genfire.';
    default: return '';
  }
}
