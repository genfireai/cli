// Just enough TOML to own ONE table in Codex's config.toml — [mcp_servers.genfire]
// and its sub-tables — without a TOML library and without touching anything
// else in the file. Ported from installer/src/toml.js (same behaviour, typed).
// It works line by line: a table runs from its [header] to the next [header].
// Within our table only `url`, `http_headers` and a first `tool_timeout_sec`
// are managed; every other line (enabled, tool approval modes, comments) is
// kept exactly as written. Anything this cannot read safely is reported as a
// conflict and left alone rather than guessed at.

export const DEFAULT_SERVER = 'genfire';

/** Server names this module will write: bare TOML keys only, so no quoting is ever needed. */
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

function checkName(name: string): string {
  if (!NAME_RE.test(name)) throw new Error(`Invalid MCP server name: ${name}`);
  return name;
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
}

/** Split a dotted TOML key path, honouring "quoted" and 'literal' segments. */
export function parseKeyPath(raw: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (const ch of raw) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '.') {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current.trim());
  return parts;
}

const TABLE_HEADER = /^\s*\[\s*([^[\]]+?)\s*\]\s*(?:#.*)?$/;
const ARRAY_HEADER = /^\s*\[\[\s*([^[\]]+?)\s*\]\]\s*(?:#.*)?$/;

function samePrefix(path: string[], prefix: string[]): boolean {
  return prefix.every((part, i) => path[i] === part);
}

interface Header { index: number; path: string[]; array: boolean }
interface Range { start: number; end: number }

/** Index every table header, skipping lines inside multi-line strings. */
function scan(lines: string[]): Header[] {
  const headers: Header[] = [];
  let inMultiline: string | null = null;
  lines.forEach((line, index) => {
    if (!inMultiline) {
      const array = line.match(ARRAY_HEADER);
      const table = array ? null : line.match(TABLE_HEADER);
      const match = array || table;
      if (match) headers.push({ index, path: parseKeyPath(match[1]), array: Boolean(array) });
    }
    for (const delim of ['"""', "'''"]) {
      const count = line.split(delim).length - 1;
      if (count % 2 === 1) {
        if (!inMultiline) inMultiline = delim;
        else if (inMultiline === delim) inMultiline = null;
      }
    }
  });
  return headers;
}

/** Locate our table, its sub-tables, and any definition we cannot safely edit. */
function locate(lines: string[], name: string = DEFAULT_SERVER): { main: Range | null; subtables: Range[]; conflict: string | null } {
  const serverPath = ['mcp_servers', checkName(name)];
  const keyRe = `(?:"${escapeRe(name)}"|'${escapeRe(name)}'|${escapeRe(name)})`;
  const inlineRe = new RegExp(`^\\s*${keyRe}\\s*[.=]`);
  const dottedRe = new RegExp(`^\\s*mcp_servers\\s*\\.\\s*${keyRe}\\s*[.=]`);
  const headers = scan(lines);
  const endOf = (i: number) => (i + 1 < headers.length ? headers[i + 1].index : lines.length);
  let main: Range | null = null;
  const subtables: Range[] = [];
  let conflict: string | null = null;
  headers.forEach((header, i) => {
    const range = { start: header.index, end: endOf(i) };
    if (!header.array && header.path.length === 2 && samePrefix(header.path, serverPath)) {
      if (main) conflict = `the [mcp_servers.${name}] table appears more than once`;
      main = range;
    } else if (header.path.length > 2 && samePrefix(header.path, serverPath)) {
      subtables.push(range);
    } else if (!header.array && header.path.length === 1 && header.path[0] === 'mcp_servers') {
      for (let l = range.start + 1; l < range.end; l += 1) {
        if (inlineRe.test(lines[l])) conflict = `${name} is defined inline under [mcp_servers]`;
      }
    }
  });
  const rootEnd = headers.length > 0 ? headers[0].index : lines.length;
  for (let l = 0; l < rootEnd; l += 1) {
    if (dottedRe.test(lines[l])) conflict = `${name} is defined with dotted keys at the top of the file`;
  }
  return { main, subtables, conflict };
}

const URL_LINE = /^\s*url\s*=/;
const HEADERS_LINE = /^\s*http_headers\s*=/;
const TIMEOUT_LINE = /^\s*tool_timeout_sec\s*=/;

function unescapeBasic(value: string): string {
  return value.replace(/\\(["\\])/g, '$1');
}

export function tomlString(value: string): string {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

/**
 * Parse `http_headers = { "A" = "b", C = "d" }` into ordered pairs. Returns
 * null when the line holds anything other than string pairs, so the caller
 * keeps it verbatim instead of rewriting something it did not understand.
 */
export function parseInlineHeaders(line: string): Array<[string, string]> | null {
  const match = line.match(/^\s*http_headers\s*=\s*\{(.*)\}\s*(?:#.*)?$/);
  if (!match) return null;
  const pairs: Array<[string, string]> = [];
  const pairRe = /("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*"((?:[^"\\]|\\.)*)"/g;
  const leftover = match[1].replace(pairRe, (_all, rawKey: string, rawValue: string) => {
    const key = rawKey.startsWith('"') ? unescapeBasic(rawKey.slice(1, -1))
      : rawKey.startsWith("'") ? rawKey.slice(1, -1) : rawKey;
    pairs.push([key, unescapeBasic(rawValue)]);
    return '';
  });
  if (leftover.replace(/[\s,]/g, '') !== '') return null;
  return pairs;
}

function renderHeaders(pairs: Array<[string, string]>): string {
  return `http_headers = { ${pairs.map(([k, v]) => `${tomlKey(k)} = ${tomlString(v)}`).join(', ')} }`;
}

function splitLines(text: string): { lines: string[]; eol: string } {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return { lines, eol };
}

function joinLines(lines: string[], eol: string): string {
  return lines.length === 0 ? '' : lines.join(eol) + eol;
}

export type CodexEntry =
  | { exists: false; conflict?: undefined; url?: undefined; key?: undefined }
  | { exists: true; conflict: string; url?: undefined; key?: undefined }
  | { exists: true; conflict?: undefined; url: string | null; key: string | null };

/** What the file currently says about our server. */
export function readCodexEntry(text: string | null, name: string = DEFAULT_SERVER): CodexEntry {
  const { lines } = splitLines(text || '');
  const { main, conflict } = locate(lines, name);
  if (conflict) return { exists: true, conflict };
  if (!main) return { exists: false };
  const range: Range = main;
  let url: string | null = null;
  let key: string | null = null;
  for (let l = range.start + 1; l < range.end; l += 1) {
    const line = lines[l];
    const urlMatch = line.match(/^\s*url\s*=\s*"((?:[^"\\]|\\.)*)"/);
    if (urlMatch) url = unescapeBasic(urlMatch[1]);
    if (HEADERS_LINE.test(line)) {
      for (const [header, value] of parseInlineHeaders(line) || []) {
        if (header.toLowerCase() !== 'authorization') continue;
        const bearer = value.trim().match(/^Bearer\s+(\S+)$/i);
        if (bearer) key = bearer[1];
      }
    }
  }
  return { exists: true, url, key };
}

/**
 * Insert or update [mcp_servers.<name>]. Returns { text } or { conflict }.
 * `timeoutSec` is written only when the table has no tool_timeout_sec yet, so
 * a value the user chose is never overridden.
 */
export function upsertCodexEntry(
  text: string | null,
  { url, key, timeoutSec, name = DEFAULT_SERVER }: { url: string; key: string | null; timeoutSec?: number; name?: string }
): { text: string; keptUnreadableHeaders?: boolean; conflict?: undefined } | { conflict: string; text?: undefined } {
  const { lines, eol } = splitLines(text || '');
  const { main, conflict } = locate(lines, name);
  if (conflict) return { conflict };

  const managed = [`url = ${tomlString(url)}`];
  if (!main) {
    if (key) managed.push(renderHeaders([['Authorization', `Bearer ${key}`]]));
    if (timeoutSec) managed.push(`tool_timeout_sec = ${timeoutSec}`);
    const out = lines.slice();
    if (out.length > 0 && out[out.length - 1].trim() !== '') out.push('');
    out.push(`[mcp_servers.${name}]`, ...managed);
    return { text: joinLines(out, eol) };
  }
  const range: Range = main;
  const body = lines.slice(range.start + 1, range.end);
  const kept: string[] = [];
  let headerPairs: Array<[string, string]> | null = null;
  let unreadableHeaders: string | null = null;
  for (const line of body) {
    if (URL_LINE.test(line)) continue;
    if (HEADERS_LINE.test(line)) {
      const pairs = parseInlineHeaders(line);
      if (pairs) headerPairs = pairs;
      else unreadableHeaders = line;
      continue;
    }
    kept.push(line);
  }
  if (unreadableHeaders !== null) {
    kept.unshift(unreadableHeaders);
  } else {
    const pairs = (headerPairs || []).filter(([header]) => header.toLowerCase() !== 'authorization');
    if (key) pairs.unshift(['Authorization', `Bearer ${key}`]);
    if (pairs.length > 0) managed.push(renderHeaders(pairs));
  }
  if (timeoutSec && !kept.some((line) => TIMEOUT_LINE.test(line))) {
    managed.push(`tool_timeout_sec = ${timeoutSec}`);
  }
  const out = [...lines.slice(0, range.start + 1), ...managed, ...kept, ...lines.slice(range.end)];
  return { text: joinLines(out, eol), keptUnreadableHeaders: unreadableHeaders !== null };
}

/** Remove [mcp_servers.<name>] and every [mcp_servers.<name>.*] sub-table. */
export function removeCodexEntry(
  text: string | null,
  name: string = DEFAULT_SERVER
): { text: string; removed: boolean; conflict?: undefined } | { conflict: string; text?: undefined } {
  const { lines, eol } = splitLines(text || '');
  const { main, subtables, conflict } = locate(lines, name);
  if (conflict) return { conflict };
  const ranges = [main, ...subtables].filter((r): r is Range => r !== null);
  if (ranges.length === 0) return { text: text || '', removed: false };
  const merged: Range[] = [];
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  const blank = (i: number) => i >= lines.length || lines[i].trim() === '';
  const drop = new Set<number>();
  for (const { start, end } of merged) {
    for (let l = start; l < end; l += 1) drop.add(l);
    if (start > 0 && blank(start - 1) && blank(end)) drop.add(start - 1);
  }
  const out = lines.filter((_line, index) => !drop.has(index));
  return { text: joinLines(out, eol), removed: true };
}
