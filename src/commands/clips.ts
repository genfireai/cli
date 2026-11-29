import { Command } from 'commander';
import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createClient, publicApiRequest } from '../client.js';
import { readConfig, resolveApiKey, resolveBaseUrl } from '../config.js';
import { CliError } from '../errors.js';
import { bold, cyan, dim, green, printResult, printTable, yellow } from '../output.js';
import { uploadLocalFile } from '../upload.js';

/**
 * Genfire Clips — `/v1/clips` (backend routes/publicClips.ts, contract
 * types/clipStudio.ts): one long video → ranked, captioned, reframed shorts.
 *
 * Two brains, one engine. `create` (brain genfire, the default) lets Genfire's
 * model pick the clips. `create --agent` hands the picking to YOU (or the agent
 * driving this CLI): `read` every page of the transcript, `frames` for what is
 * on screen, then `specs` with Clip Specs — the engine is billed, the brain is
 * not. Drafts are free; `render` bills per final clip and is QUOTE, THEN
 * CONFIRM (without --yes it prints the price and starts nothing). `export`
 * (free) saves a clip's captions (SRT/VTT) or an editor timeline (Premiere /
 * Resolve XML, FCPXML) that relinks to the original source file.
 *
 * `{ hidden: true }`, like `drama`: the backend flag `clipStudioV1` opens to
 * admins first, so every other account gets an ordinary 404. Drop `hidden`
 * when it is on for everyone. Every call goes through `publicApiRequest` (the
 * pinned SDK has no Clips methods yet).
 *
 * B-roll (`clips broll …`): footage placed in a clip — a split-screen backdrop
 * (gameplay or a satisfying loop under the speaker, muted and looping, captions
 * on the seam) or cutaways (inserts at SOURCE times over the speaker's audio).
 * `add` takes a link, a local file or a run id (free); `generate` makes one
 * with AI at the video model's own price and is QUOTE, THEN CONFIRM like
 * `render`. Place it with `create --backdrop`, `edit --backdrop / --cutaway`, or
 * `backdrop` / `cutaways` in a specs file. A missing item is skipped, never fatal.
 */

export const CLIP_ASPECTS = ['9:16', '1:1', '4:5', '16:9'] as const;
export const CLIP_LAYOUTS = ['auto', 'track', 'split', 'facecam_gameplay', 'screencast', 'fit_blur'] as const;
export const CAPTION_PRESET_IDS = [
  'bold-pop', 'clean', 'karaoke', 'boxed', 'neon', 'serif', 'minimal', 'gaming',
  'headline', 'cinematic', 'bubble', 'marker', 'impact', 'news',
  'redline', 'pastel', 'retro', 'loud', 'podcast', 'story',
] as const;
export const CAPTION_POSITIONS = ['upper', 'middle', 'lower'] as const;
export const CAPTION_EMPHASIS = ['keywords', 'active_word', 'none'] as const;
export const CLIP_LENGTHS = ['short', 'standard', 'long', 'any'] as const;
export const CLIP_GENRES = ['auto', 'podcast', 'interview', 'talking_head', 'gaming', 'sports', 'education', 'webinar', 'vlog'] as const;
export const CLIP_PLATFORMS = ['tiktok', 'youtube_shorts', 'instagram_reels', 'x'] as const;
export const CLIP_ZOOM_STYLES = ['off', 'cuts', 'dynamic'] as const;
export const CLIP_EXPORT_FORMATS = ['srt', 'vtt', 'fcpxml', 'premiere_xml'] as const;
export type ClipExportFormat = (typeof CLIP_EXPORT_FORMATS)[number];
/** Where a split-screen B-roll sits; the speaker takes the other half. */
export const BROLL_POSITIONS = ['bottom', 'top'] as const;
/** AI B-roll: text to video, integer seconds, at the model's own credit price (contract BROLL_AI). */
export const BROLL_AI = { minSeconds: 5, maxSeconds: 10, defaultSeconds: 5 } as const;
/** The API takes at most this many specs per submit; a longer file is sent in batches. */
export const MAX_SPECS_PER_SUBMIT = 50;
/** Most clips the Genfire brain delivers per project (CLIP_LIMITS.maxBrainClips). */
export const MAX_BRAIN_CLIPS = 50;

interface ClipMedia { url: string | null; thumbnail_url?: string | null; width?: number; height?: number; duration_ms?: number; quality?: string }
interface ClipView {
  id: string; project_id?: string; rank: number; percentile?: number | null; status: string;
  spec: { title: string; segments: Array<{ start_ms: number; end_ms: number; role?: string }>; hook?: { text: string } | null; why?: { note?: string } };
  transcript?: string; duration_ms: number; draft: ClipMedia | null; final: ClipMedia | null;
  approved?: boolean | null; rev?: number; error?: string | null; warnings?: Array<{ code: string; message: string }>;
}
interface SourceView {
  id: string; status: string; title: string; duration_ms: number | null; language?: string | null;
  progress: { pct: number; message: string }; stats?: { words: number; speakers: number; shots: number; pages: number; speech_wpm: number } | null;
  engine_credits?: number; error?: string | null;
  /** "Process only part": the window of the original video this source holds (null = all of it). */
  range?: { start_ms: number; end_ms: number } | null;
  /** Set once the video files were removed (status 'removed'): by the user, or unused for 30 days. */
  removed_at?: string | null; removed_reason?: 'user' | 'idle' | null;
  /** When an unused video's files are removed (ISO); null when not ready. */
  keep_until?: string | null;
}
interface ProjectView {
  id: string; source_id: string; title: string; brain: string; status: string; stage?: string;
  progress?: { pct: number; message: string };
  counts?: Record<string, number>; credits?: { engine?: number; brain?: number; renders?: number };
  /** Seconds from the project's start to each milestone. */
  timing?: { source_ready_s?: number; picks_s?: number; first_draft_s?: number; all_drafts_s?: number };
  source?: SourceView; clips?: ClipView[]; next_step?: string; app_url?: string; error?: string | null;
}
interface QuoteView {
  minutes: number; engine: number; brain: number; total: number;
  prices: { engine_minute: number; brain_minute: number; render_1080: number; render_4k: number; engine_minimum: number };
  note?: string;
}
interface PageView { source_id: string; page: number; pages: number; start_ms: number; end_ms: number; text: string }
/** A B-roll item (ClipBrollWire). */
export interface BrollView {
  id: string; status: string; title: string; kind: 'upload' | 'url' | 'run' | 'ai';
  duration_ms: number | null; width?: number | null; height?: number | null;
  thumbnail_url?: string | null; preview_url?: string | null; progress?: { pct: number; message: string };
  ai?: { model: string; prompt: string; seconds: number; run_id: string | null } | null; error?: string | null; created_at?: string;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const RUN_REF = /^(?:run_[0-9a-f]{32}|dash_[a-z0-9]+_[A-Za-z0-9_-]+)$/;
const ACTIVE_PROJECT = new Set(['waiting_source', 'finding', 'judging', 'rendering']);
const CLIP_RENDERING = new Set(['queued', 'rendering', 'final_rendering']);
const SOURCE_WORKING = new Set(['queued', 'ingesting', 'transcribing', 'analyzing']);

const projectPath = (id: string, suffix = '') => `/clips/projects/${pathId(id, 'project id')}${suffix}`;
const sourcePath = (id: string, suffix = '') => `/clips/sources/${pathId(id, 'source id')}${suffix}`;
const brollPath = (id: string) => `/clips/broll/${pathId(id, 'B-roll id')}`;

function pathId(raw: string, what: string): string {
  const id = String(raw ?? '').trim();
  if (!ID.test(id)) throw new CliError(`That ${what} is not valid: use the id the API returned.`, 'invalid_argument');
  return encodeURIComponent(id);
}

function int(raw: string | undefined, what: string): number | undefined {
  if (raw === undefined) return undefined;
  const v = Number(raw);
  if (!Number.isFinite(v)) throw new CliError(`${what} must be a number.`, 'invalid_argument');
  return Math.round(v);
}

function oneOf<T extends string>(raw: string | undefined, allowed: readonly T[], what: string): T | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase().replace(/-/g, (m) => (allowed.some((a) => a.includes('-')) ? m : '_')) as T;
  if (!(allowed as readonly string[]).includes(v)) throw new CliError(`${what} must be one of: ${allowed.join(', ')}.`, 'invalid_argument');
  return v;
}

/**
 * A time as people type it, in ms (exported for the tests): `1:02`, `01:02:03.4`,
 * `95s`, `95.5`, `95000ms`. A bare number is seconds.
 */
export function parseTimeMs(raw: string, what = 'time'): number {
  const s = String(raw ?? '').trim().toLowerCase();
  let ms: number;
  if (/^\d+(\.\d+)?ms$/.test(s)) ms = Number(s.slice(0, -2));
  else if (/^\d+(\.\d+)?s?$/.test(s)) ms = Number(s.replace(/s$/, '')) * 1000;
  else if (/^\d+(:\d{1,2}){1,2}(\.\d+)?$/.test(s)) {
    const parts = s.split(':').map(Number);
    const secs = parts.reduce((acc, p) => acc * 60 + p, 0);
    ms = secs * 1000;
  } else {
    throw new CliError(`${what} "${raw}" is not a time: use 1:02, 01:02:03.4, 95s or 95000ms.`, 'invalid_argument');
  }
  return Math.round(ms);
}

/** 1862400 → "31:02.4" / "1:31:02.4". */
export function formatMs(ms: number | null | undefined): string {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const h = Math.floor(safe / 3_600_000);
  const m = Math.floor((safe % 3_600_000) / 60_000);
  const sec = Math.floor((safe % 60_000) / 1000);
  const t = Math.floor((safe % 1000) / 100);
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? `${h}:` : ''}${mm}:${String(sec).padStart(2, '0')}.${t}`;
}

/**
 * The /v1 source fields for a value that is not a local file (exported for the
 * tests): a run id, a Genfire upload (signed storage URL), any other link, or —
 * when allowed — the id of a source already ingested.
 */
export function sourceFieldsFor(value: string, allowSourceId = true): Record<string, string> {
  const v = value.trim();
  if (RUN_REF.test(v)) return { run_id: v };
  if (/^https?:\/\//i.test(v)) {
    let signed = false;
    let host = '';
    try { const u = new URL(v); host = u.hostname.toLowerCase(); signed = u.searchParams.has('X-Goog-Signature'); } catch { /* the API says why */ }
    return signed || host === 'storage.googleapis.com' || host.endsWith('.storage.googleapis.com') ? { asset_url: v } : { url: v };
  }
  if (allowSourceId && ID.test(v)) return { source_id: v };
  throw new CliError(
    `${v} is not a video link, a local file, a run id${allowSourceId ? ' or a source id' : ''}.`,
    'invalid_media_input'
  );
}

/** A local file is uploaded first (`/v1/uploads`) and sent as its asset_url. */
async function resolveSource(value: string, allowSourceId = true): Promise<Record<string, string>> {
  const v = value.trim();
  if (!/^https?:\/\//i.test(v) && existsSync(v) && statSync(v).isFile()) {
    const upload = await uploadLocalFile(await createClient(), v);
    return { asset_url: upload.asset_url };
  }
  return sourceFieldsFor(v, allowSourceId);
}

export interface ClipCreateFlags {
  agent?: boolean; count?: string; length?: string; aspect?: string; layout?: string;
  captions?: string | boolean; captionPosition?: string; emphasis?: string; hook?: boolean; keepFillers?: boolean;
  genre?: string; platform?: string; prompt?: string; language?: string; from?: string; to?: string; rights?: boolean;
  zoom?: string; emoji?: boolean; progressBar?: boolean; sfx?: boolean;
  backdrop?: string; backdropPosition?: string;
}

/** `top` / `upper` → top, `bottom` / `lower` → bottom; anything else is refused. */
function brollPosition(raw: string | undefined, what: string): (typeof BROLL_POSITIONS)[number] | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (/^(top|upper|above)$/.test(v)) return 'top';
  if (/^(bottom|lower|below)$/.test(v)) return 'bottom';
  throw new CliError(`${what} must be one of: ${BROLL_POSITIONS.join(', ')}.`, 'invalid_argument');
}

/** `--zoom/--emoji/--progress-bar/--sfx` → the wire `polish` object, or undefined when none was passed. */
function polishFromFlags(opts: { zoom?: string; emoji?: boolean; progressBar?: boolean; sfx?: boolean }): Record<string, unknown> | undefined {
  const p: Record<string, unknown> = {};
  const zoom = oneOf(opts.zoom, CLIP_ZOOM_STYLES, '--zoom');
  if (zoom) p.zoom = zoom;
  if (typeof opts.emoji === 'boolean') p.emoji = opts.emoji;
  if (typeof opts.progressBar === 'boolean') p.progress_bar = opts.progressBar;
  if (typeof opts.sfx === 'boolean') p.sfx = opts.sfx;
  return Object.keys(p).length ? p : undefined;
}

/**
 * `--from` / `--to` → the top-level `range` of POST /v1/clips/projects, /sources
 * and /quote ("Process only part": only that part is processed and billed), in
 * ms of the original video (exported for the tests). Either alone works: no
 * --to runs to the end, no --from starts at 0. The API adapts odd windows.
 */
export function rangeFromFlags(opts: { from?: string; to?: string }): { start_ms?: number; end_ms?: number } | undefined {
  if (opts.from === undefined && opts.to === undefined) return undefined;
  return {
    ...(opts.from !== undefined ? { start_ms: parseTimeMs(opts.from, '--from') } : {}),
    ...(opts.to !== undefined ? { end_ms: parseTimeMs(opts.to, '--to') } : {}),
  };
}

/** The snake_case `options` of POST /v1/clips/projects the flags describe (exported for the tests). */
export function optionsFromFlags(opts: ClipCreateFlags): Record<string, unknown> | undefined {
  const o: Record<string, unknown> = {};
  const count = int(opts.count, '--count');
  if (count !== undefined) o.count = count;
  const length = oneOf(opts.length, CLIP_LENGTHS, '--length');
  if (length) o.length = length;
  if (opts.aspect) {
    const aspect = opts.aspect.trim().replace('x', ':');
    if (!(CLIP_ASPECTS as readonly string[]).includes(aspect)) throw new CliError(`--aspect must be one of: ${CLIP_ASPECTS.join(', ')}.`, 'invalid_argument');
    o.aspect = aspect;
  }
  const layout = oneOf(opts.layout, CLIP_LAYOUTS, '--layout');
  if (layout) o.layout = layout;
  const captions: Record<string, unknown> = {};
  if (opts.captions === false) captions.enabled = false;
  else if (typeof opts.captions === 'string') captions.preset = oneOf(opts.captions, CAPTION_PRESET_IDS, '--captions');
  const position = oneOf(opts.captionPosition, CAPTION_POSITIONS, '--caption-position');
  if (position) captions.position = position;
  const emphasis = oneOf(opts.emphasis, CAPTION_EMPHASIS, '--emphasis');
  if (emphasis) captions.emphasis = emphasis;
  if (Object.keys(captions).length) o.captions = captions;
  if (opts.hook === false) o.hook_overlay = false;
  if (opts.keepFillers) o.remove_fillers = false;
  const genre = oneOf(opts.genre, CLIP_GENRES, '--genre');
  if (genre) o.genre = genre;
  const platform = oneOf(opts.platform, CLIP_PLATFORMS, '--platform');
  if (platform) o.platform = platform;
  if (opts.prompt) o.prompt = opts.prompt;
  if (opts.language) o.language = opts.language.trim().toLowerCase();
  const polish = polishFromFlags(opts);
  if (polish) o.polish = polish;
  const backdropPosition = brollPosition(opts.backdropPosition, '--backdrop-position');
  if (opts.backdrop) o.backdrop = { broll_id: opts.backdrop.trim(), ...(backdropPosition ? { position: backdropPosition } : {}) };
  else if (backdropPosition) throw new CliError('--backdrop-position needs --backdrop <brollId> (the split-screen B-roll).', 'invalid_argument');
  return Object.keys(o).length ? o : undefined;
}

export interface ClipEditFlags {
  ops?: string; trim?: string; nudgeStart?: string; nudgeEnd?: string; hook?: string | boolean; title?: string;
  layout?: string; subject?: string; aspect?: string; captions?: string; coldOpen?: boolean; keepFillers?: boolean; cutFillers?: boolean;
  cut?: string[]; restore?: string | boolean; zoom?: string; emoji?: boolean; progressBar?: boolean; sfx?: boolean;
  beat?: string[]; unbeat?: string[]; fix?: string[]; unfix?: string[]; ifRev?: string;
  backdrop?: string | boolean; backdropPosition?: string; backdropOffset?: string; cutaway?: string[]; uncutaway?: string[];
}

/** `START-END` (`31:02.4-31:44`, `1862400ms-1863100ms`) → SOURCE ms. */
function parseRange(raw: string, what: string): { start_ms: number; end_ms: number } {
  const m = String(raw).split(/\s*(?:-|–|\.\.)\s*(?=\d)/);
  if (m.length !== 2) throw new CliError(`${what} takes START-END, e.g. 31:02.4-31:44.`, 'invalid_argument');
  return { start_ms: parseTimeMs(m[0], `${what} start`), end_ms: parseTimeMs(m[1], `${what} end`) };
}

/** `TIME=VALUE` (`31:04.2=🔥`, `31:04.2=Genfire`, `31:04.2=`) → [ms, value]; no `=` → [ms, undefined]. */
function parseAt(raw: string, what: string): [number, string | undefined] {
  const eq = String(raw).indexOf('=');
  const time = eq < 0 ? raw : raw.slice(0, eq);
  return [parseTimeMs(time.trim(), what), eq < 0 ? undefined : raw.slice(eq + 1).trim()];
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

/** Edit ops from --ops (JSON or a .json file) then the shortcut flags, in that order (exported for the tests). */
export async function opsFromFlags(opts: ClipEditFlags): Promise<Array<Record<string, unknown>>> {
  const ops: Array<Record<string, unknown>> = [];
  if (opts.ops) {
    const parsed = await readJson(opts.ops, '--ops');
    const list = Array.isArray(parsed) ? parsed : Array.isArray((parsed as any)?.ops) ? (parsed as any).ops : [parsed];
    for (const op of list) {
      if (!op || typeof op !== 'object' || typeof (op as any).op !== 'string') throw new CliError('--ops must be edit ops like {"op":"nudge","edge":"end","delta_ms":-400}.', 'invalid_argument');
      ops.push(op as Record<string, unknown>);
    }
  }
  if (opts.trim) ops.push({ op: 'trim', ...parseRange(opts.trim, '--trim') });
  if (opts.nudgeStart !== undefined) ops.push({ op: 'nudge', edge: 'start', delta_ms: int(opts.nudgeStart, '--nudge-start') });
  if (opts.nudgeEnd !== undefined) ops.push({ op: 'nudge', edge: 'end', delta_ms: int(opts.nudgeEnd, '--nudge-end') });
  if (opts.hook === false) ops.push({ op: 'set_hook', text: null });
  else if (typeof opts.hook === 'string') ops.push({ op: 'set_hook', text: opts.hook });
  if (opts.title) ops.push({ op: 'set_title', title: opts.title });
  if (opts.layout) ops.push({ op: 'set_layout', template: oneOf(opts.layout, CLIP_LAYOUTS, '--layout'), ...(opts.subject ? { subject: opts.subject } : {}) });
  if (opts.aspect) ops.push({ op: 'set_aspect', aspect: opts.aspect.trim().replace('x', ':') });
  if (opts.captions) ops.push({ op: 'set_captions', preset: oneOf(opts.captions, CAPTION_PRESET_IDS, '--captions') });
  if (opts.coldOpen !== undefined) ops.push({ op: 'cold_open', enabled: opts.coldOpen });
  if (opts.cutFillers) ops.push({ op: 'remove_fillers', enabled: true });
  else if (opts.keepFillers) ops.push({ op: 'remove_fillers', enabled: false });
  // Transcript edits: delete words by SOURCE time, or bring them back.
  for (const c of opts.cut ?? []) ops.push({ op: 'cut', ...parseRange(c, '--cut') });
  if (opts.restore === true) ops.push({ op: 'restore' });
  else if (typeof opts.restore === 'string') {
    if (/\d\s*(?:-|–|\.\.)\s*\d/.test(opts.restore)) ops.push({ op: 'restore', ...parseRange(opts.restore, '--restore') });
    else { const at = parseTimeMs(opts.restore, '--restore'); ops.push({ op: 'restore', start_ms: at, end_ms: at }); }
  }
  const polish = polishFromFlags(opts);
  if (polish) ops.push({ op: 'set_polish', ...polish });
  for (const b of opts.beat ?? []) {
    const [at, emoji] = parseAt(b, '--beat');
    ops.push({ op: 'set_beat', at_ms: at, zoom: true, ...(emoji ? { emoji } : {}) });
  }
  for (const b of opts.unbeat ?? []) ops.push({ op: 'set_beat', at_ms: parseTimeMs(b, '--unbeat'), zoom: false, emoji: null });
  const fixes: Array<{ at_ms: number; w: string | null }> = [];
  for (const f of opts.fix ?? []) {
    const [at, w] = parseAt(f, '--fix');
    if (w === undefined) throw new CliError('--fix takes TIME=WORD, e.g. --fix 31:04.2=Genfire (TIME= hides the word).', 'invalid_argument');
    fixes.push({ at_ms: at, w });
  }
  for (const f of opts.unfix ?? []) fixes.push({ at_ms: parseTimeMs(f, '--unfix'), w: null });
  if (fixes.length) ops.push({ op: 'fix_words', fixes });
  // B-roll: a split-screen backdrop for this clip, and cutaways at SOURCE times.
  const position = brollPosition(opts.backdropPosition, '--backdrop-position');
  if (opts.backdrop === false) ops.push({ op: 'set_backdrop', broll_id: null });
  else if (typeof opts.backdrop === 'string') {
    ops.push({
      op: 'set_backdrop', broll_id: opts.backdrop.trim(),
      ...(position ? { position } : {}),
      ...(opts.backdropOffset !== undefined ? { offset_ms: parseTimeMs(opts.backdropOffset, '--backdrop-offset') } : {}),
    });
  } else if (position || opts.backdropOffset !== undefined) {
    throw new CliError('--backdrop-position and --backdrop-offset need --backdrop <brollId>.', 'invalid_argument');
  }
  for (const c of opts.cutaway ?? []) ops.push(cutawayOp(c));
  for (const c of opts.uncutaway ?? []) ops.push({ op: 'set_cutaway', at_ms: parseTimeMs(c, '--uncutaway'), broll_id: null });
  return ops;
}

/** `START[-END]=BROLL_ID[@OFFSET]` (`31:05-31:08=cs_br1`, `31:05=cs_br1@4s`) → a set_cutaway op (exported for the tests). */
export function cutawayOp(raw: string): Record<string, unknown> {
  const eq = String(raw).indexOf('=');
  const right = eq < 0 ? '' : raw.slice(eq + 1).trim();
  const [id, offset] = right.split('@').map((x) => x.trim());
  if (eq < 0 || !id) throw new CliError('--cutaway takes START-END=BROLL_ID, e.g. --cutaway 31:05-31:08=cs_br1 (add @OFFSET to start inside the B-roll).', 'invalid_argument');
  const time = raw.slice(0, eq).trim();
  const range = /\d\s*(?:-|–|\.\.)\s*\d/.test(time) ? parseRange(time, '--cutaway') : null;
  return {
    op: 'set_cutaway',
    at_ms: range ? range.start_ms : parseTimeMs(time, '--cutaway'),
    ...(range ? { end_ms: range.end_ms } : {}),
    broll_id: id,
    ...(offset ? { offset_ms: parseTimeMs(offset, '--cutaway offset') } : {}),
  };
}

/** GET …/clips/:clip_id/words: every word of the clip, SOURCE ms. */
export interface WordsView {
  rev: number;
  words: Array<{ i: number; w: string; s: number; e: number; spk: string; cut: 'user' | 'cleanup' | null; fixed?: string }>;
  cuts: Array<{ start_ms: number; end_ms: number }>;
}

/** A word's state for the table: cut by the user or by cleanup, caption fixed or hidden. */
export function wordMarks(w: WordsView['words'][number]): string {
  return [
    w.cut === 'user' ? 'cut' : w.cut === 'cleanup' ? 'cleanup' : '',
    w.fixed === undefined ? '' : w.fixed === '' ? 'hidden' : `→ ${w.fixed}`,
  ].filter(Boolean).join(' · ');
}

/** Any spelling of an export format → the one the API takes; the same aliases as the backend (exported for the tests). */
export function exportFormat(value: unknown): ClipExportFormat {
  const v = String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if ((CLIP_EXPORT_FORMATS as readonly string[]).includes(v)) return v as ClipExportFormat;
  if (/^(premiere|premierexml|xmeml|xml|davinci|resolve|fcp7)/.test(v)) return 'premiere_xml';
  if (/^(fcpx|finalcut|fcp)/.test(v)) return 'fcpxml';
  if (/^(webvtt|vtt)/.test(v)) return 'vtt';
  return 'srt';
}

const EXPORT_EXTENSION: Record<ClipExportFormat, string> = { srt: 'srt', vtt: 'vtt', fcpxml: 'fcpxml', premiere_xml: 'xml' };

/** `filename="…"` (or RFC 5987 `filename*=`) from a Content-Disposition header (exported for the tests). */
export function dispositionFileName(header: string | null | undefined): string | null {
  const h = String(header ?? '');
  const star = h.match(/filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i);
  if (star) { try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { /* fall through */ } }
  const plain = h.match(/filename\s*=\s*"([^"]*)"|filename\s*=\s*([^;]+)/i);
  const name = (plain?.[1] ?? plain?.[2] ?? '').trim();
  return name ? name.replace(/[\\/]/g, '_') : null;
}

/** GET a non-JSON body (the export file) with the same auth as publicApiRequest. */
async function publicApiFile(path: string): Promise<{ body: string; contentType: string; fileName: string | null }> {
  const auth = await resolveApiKey();
  if (!auth) throw new CliError('Not authenticated. Run `genfire auth login` or set GENFIRE_API_KEY.', 'not_authenticated');
  const baseUrl = resolveBaseUrl(await readConfig()).replace(/\/+$/, '');
  const response = await fetch(`${baseUrl}${path}`, { method: 'GET', headers: { Authorization: `Bearer ${auth.apiKey}`, Accept: '*/*' } });
  const text = await response.text();
  if (!response.ok) {
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    throw new CliError(String(parsed?.detail || parsed?.title || text || `Request failed with ${response.status}`), String(parsed?.code || 'request_failed'));
  }
  return { body: text, contentType: response.headers.get('content-type') || '', fileName: dispositionFileName(response.headers.get('content-disposition')) };
}

async function readJson(raw: string, what: string): Promise<unknown> {
  const t = raw.trim();
  const text = t.startsWith('{') || t.startsWith('[') ? t : await readFile(t, 'utf8').catch(() => {
    throw new CliError(`${what} must be JSON or the path of a .json file.`, 'invalid_argument');
  });
  try { return JSON.parse(text); } catch { throw new CliError(`${what} is not valid JSON.`, 'invalid_argument'); }
}

/** Specs from a file: a JSON array, or { "specs": [...] } (exported for the tests). */
export async function readSpecs(file: string): Promise<Array<Record<string, unknown>>> {
  const parsed = await readJson(file, '--file');
  const specs = Array.isArray(parsed) ? parsed : Array.isArray((parsed as any)?.specs) ? (parsed as any).specs : null;
  if (!specs || specs.length === 0) throw new CliError('The specs file must hold a non-empty JSON array of Clip Specs (or { "specs": [...] }).', 'invalid_argument');
  return specs;
}

const projectSettled = (p: ProjectView) => !ACTIVE_PROJECT.has(p.status) && !(p.clips ?? []).some((c) => CLIP_RENDERING.has(c.status));
const sourceSettled = (s: SourceView) => !SOURCE_WORKING.has(s.status);

async function waitFor<T>(path: string, settled: (v: T) => boolean, label: (v: T) => string, timeoutSec: number, intervalMs: number): Promise<T> {
  const deadline = Date.now() + timeoutSec * 1000;
  let last = '';
  let v = await publicApiRequest<T>('GET', path);
  while (!settled(v) && Date.now() + intervalMs <= deadline) {
    const line = label(v);
    if (line !== last) { last = line; process.stderr.write(`${dim(`  · ${line}`)}\n`); }
    await new Promise((r) => setTimeout(r, intervalMs));
    v = await publicApiRequest<T>('GET', path);
  }
  return v;
}

const progressLabel = (x: { status: string; progress?: { pct: number; message: string } }) =>
  `${x.status}${x.progress ? ` ${Math.round(x.progress.pct)}%${x.progress.message ? ` ${x.progress.message}` : ''}` : ''}`;

function printSource(s: SourceView): void {
  process.stdout.write(`${bold(s.title || s.id)} ${dim(s.id)}\n`);
  process.stdout.write(`  status   ${s.status === 'ready' ? green(s.status) : s.status === 'failed' ? yellow(s.status) : s.status}${SOURCE_WORKING.has(s.status) ? dim(` (${progressLabel(s)})`) : ''}\n`);
  if (s.duration_ms) process.stdout.write(`  length   ${formatMs(s.duration_ms)}\n`);
  if (s.range) process.stdout.write(`  part     ${formatMs(s.range.start_ms)}–${formatMs(s.range.end_ms)} of the original ${dim('(times in this source count from its start)')}\n`);
  if (s.stats) process.stdout.write(`  text     ${s.stats.pages} page${s.stats.pages === 1 ? '' : 's'} · ${s.stats.words} words · ${s.stats.speakers} speaker${s.stats.speakers === 1 ? '' : 's'} · ${s.stats.shots} shots\n`);
  if (typeof s.engine_credits === 'number') process.stdout.write(`  charged  ${s.engine_credits} credits (engine)\n`);
  if (s.error) process.stdout.write(`  ${yellow(s.error)}\n`);
  if (s.status === 'ready' && s.keep_until) process.stdout.write(`  kept     until ${s.keep_until.slice(0, 10)} ${dim('(an unused video is removed after 30 days; clips stay)')}\n`);
  if (s.status === 'removed') process.stdout.write(`  ${yellow(`The video files were removed${s.removed_reason === 'idle' ? ' (unused for 30 days)' : ''}. Clips and exports stay; edits and new exports need the video again.`)}\n`);
  if (s.status === 'ready') process.stdout.write(`${dim(`Read it: genfire clips read ${s.id} --page 1`)}\n`);
}

function printProject(p: ProjectView): void {
  process.stdout.write(`${bold(p.title || p.id)} ${dim(p.id)} ${dim(`· brain ${p.brain}`)}\n`);
  process.stdout.write(`  status   ${p.status === 'ready' ? green(p.status) : p.status}${ACTIVE_PROJECT.has(p.status) ? dim(` (${progressLabel(p)})`) : ''}\n`);
  if (p.credits) process.stdout.write(`  credits  engine ${p.credits.engine ?? 0} · brain ${p.credits.brain ?? 0} · renders ${p.credits.renders ?? 0}\n`);
  const timing = timingLine(p.timing);
  if (timing) process.stdout.write(`  timing   ${timing}\n`);
  if (p.app_url) process.stdout.write(`  open     ${cyan(p.app_url)}\n`);
  if (p.error) process.stdout.write(`  ${yellow(p.error)}\n`);
  const clips = p.clips ?? [];
  if (clips.length) {
    process.stdout.write('\n');
    printTable(clips.map((c) => ({
      rank: c.rank,
      id: c.id,
      status: c.status,
      length: formatMs(c.duration_ms),
      title: c.spec?.title,
      url: c.final?.url ?? c.draft?.url ?? '',
    })), ['rank', 'id', 'status', 'length', 'title', 'url']);
  }
  if (p.status === 'awaiting_specs') {
    process.stdout.write(`\n${dim(`Waiting for your Clip Specs: genfire clips read ${p.source_id} --page 1, then genfire clips specs ${p.id} --file specs.json`)}\n`);
  } else if (p.next_step) {
    process.stdout.write(`\n${dim(p.next_step)}\n`);
  }
}

/** `source ready 1:35 · picks 2:20 · first draft 2:52 · all drafts 4:20` (exported for the tests). */
export function timingLine(t: ProjectView['timing']): string {
  if (!t || typeof t !== 'object') return '';
  const secs = (s: number) => {
    const r = Math.max(0, Math.round(s));
    return r < 60 ? `${r} s` : `${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')}`;
  };
  return ([['source ready', t.source_ready_s], ['picks', t.picks_s], ['first draft', t.first_draft_s], ['all drafts', t.all_drafts_s]] as const)
    .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
    .map(([label, v]) => `${label} ${secs(v as number)}`)
    .join(' · ');
}

function printQuote(q: QuoteView): void {
  process.stdout.write(`${bold(`${q.total} credits`)} ${dim(`for ${q.minutes} minute${q.minutes === 1 ? '' : 's'}: engine ${q.engine} + brain ${q.brain}`)}\n`);
  process.stdout.write(`${dim(`Rates: engine ${q.prices.engine_minute}/min (min ${q.prices.engine_minimum}) · Genfire brain ${q.prices.brain_minute}/min · finals ${q.prices.render_1080} (1080p) / ${q.prices.render_4k} (4K) per clip. Drafts are free.`)}\n`);
}

const brollSettled = (b: BrollView) => !SOURCE_WORKING.has(b.status);

function printBroll(b: BrollView): void {
  process.stdout.write(`${bold(b.title || b.id)} ${dim(b.id)} ${dim(`· ${b.kind}`)}\n`);
  process.stdout.write(`  status   ${b.status === 'ready' ? green(b.status) : b.status === 'failed' ? yellow(b.status) : b.status}${SOURCE_WORKING.has(b.status) ? dim(` (${progressLabel(b)})`) : ''}\n`);
  if (b.duration_ms) process.stdout.write(`  length   ${formatMs(b.duration_ms)}\n`);
  if (b.ai) process.stdout.write(`  ai       ${b.ai.seconds} s · ${dim(b.ai.prompt)}\n`);
  if (b.preview_url) process.stdout.write(`  preview  ${cyan(b.preview_url)}\n`);
  if (b.error) process.stdout.write(`  ${yellow(b.error)}\n`);
  if (b.status === 'ready') {
    process.stdout.write(`${dim(`Place it: genfire clips edit <project> <clip> --backdrop ${b.id} (split screen) or --cutaway 31:05-31:08=${b.id}; for every clip: genfire clips create <video> --backdrop ${b.id}`)}\n`);
  } else if (!brollSettled(b)) {
    process.stdout.write(`${dim(`Follow it: genfire clips broll get ${b.id} --wait`)}\n`);
  }
}

/** `--seconds` for AI B-roll: an integer in BROLL_AI's range (exported for the tests). */
export function brollSeconds(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const v = Number(String(raw).trim().replace(/s$/i, ''));
  if (!Number.isInteger(v) || v < BROLL_AI.minSeconds || v > BROLL_AI.maxSeconds) {
    throw new CliError(`--seconds must be a whole number from ${BROLL_AI.minSeconds} to ${BROLL_AI.maxSeconds}.`, 'invalid_argument');
  }
  return v;
}

function slug(title: string): string {
  return (title || 'clip').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'clip';
}

/** Which file each clip downloads to, and from where (exported for the tests). */
export function downloadPlan(p: ProjectView, opts: { clipIds?: string[]; which: 'auto' | 'finals' | 'drafts' }): Array<{ clip: string; url: string; file: string; kind: 'final' | 'draft' }> {
  const wanted = opts.clipIds?.length ? new Set(opts.clipIds) : null;
  const plan: Array<{ clip: string; url: string; file: string; kind: 'final' | 'draft' }> = [];
  for (const c of p.clips ?? []) {
    if (wanted && !wanted.has(c.id)) continue;
    const final = opts.which !== 'drafts' && c.final?.url ? c.final.url : null;
    const draft = opts.which !== 'finals' && c.draft?.url ? c.draft.url : null;
    const url = final ?? draft;
    if (!url) continue;
    const kind = final ? 'final' : 'draft';
    plan.push({ clip: c.id, url, kind, file: `${String(c.rank).padStart(2, '0')}-${slug(c.spec?.title)}${kind === 'draft' ? '-draft' : ''}.mp4` });
  }
  return plan;
}

async function save(url: string, path: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new CliError(`Download failed (${res.status}) for ${url}`, 'download_failed');
  await pipeline(Readable.fromWeb(res.body as any), createWriteStream(path));
}

export function registerClipsCommand(program: Command, deps: { pollMs?: number } = {}): void {
  const pollMs = deps.pollMs ?? 5000;
  const clips = program
    .command('clips', { hidden: true })
    .description('Genfire Clips: turn a long video into ranked, captioned short clips (Genfire picks, or your agent does with --agent)');

  clips.command('quote')
    .description('Price a clip job without starting anything (free)')
    .option('--source <sourceId>', 'An ingested source (its engine part is already paid)')
    .option('--duration <time>', 'The video\'s length: 1:02:00, 3720s, 62:00')
    .option('--agent', 'Your agent picks the clips (engine only, no brain charge)')
    .option('--from <time>', 'Price only part: from here (with --to, or --duration for "to the end")')
    .option('--to <time>', 'Price only part: up to here')
    .action(async (opts: { source?: string; duration?: string; agent?: boolean; from?: string; to?: string }) => {
      if (!opts.source && !opts.duration && opts.to === undefined) throw new CliError('Pass --duration (the video\'s length), --from/--to (the part), or --source (an ingested source id).', 'invalid_argument');
      const body: Record<string, unknown> = { brain: opts.agent ? 'agent' : 'genfire' };
      if (opts.source) body.source_id = opts.source;
      if (opts.duration) body.duration_ms = parseTimeMs(opts.duration, '--duration');
      const range = rangeFromFlags(opts);
      if (range) body.range = range;
      const q = await publicApiRequest<QuoteView>('POST', '/clips/quote', { body });
      printResult(q, () => printQuote(q));
    });

  clips.command('create <video>')
    .description('Start a clip project from a link, a local file, a run id or a source id (bills the engine; plus the brain unless --agent)')
    .option('--agent', 'You pick the clips: read the transcript and submit specs (no brain charge)')
    .option('-n, --count <n>', `How many clips (Genfire brain), 1–${MAX_BRAIN_CLIPS}. Default 10`)
    .option('-l, --length <bucket>', 'short (15–30 s) | standard (30–60 s, default) | long (60–90 s) | any')
    .option('-a, --aspect <ratio>', '9:16 (default) | 1:1 | 4:5 | 16:9')
    .option('--layout <layout>', 'auto (default) | track | split | facecam_gameplay | screencast | fit_blur')
    .option('--captions <preset>', `${CAPTION_PRESET_IDS.join(' | ')} (default bold-pop)`)
    .option('--no-captions', 'No burned-in captions')
    .option('--caption-position <pos>', 'upper | middle | lower (default)')
    .option('--emphasis <mode>', 'active_word (default) | keywords | none')
    .option('--no-hook', 'No headline overlay on the first seconds')
    .option('--keep-fillers', 'Keep ums and pauses (default: cut them)')
    .option('--genre <genre>', `${CLIP_GENRES.join(' | ')}`)
    .option('--platform <platform>', `${CLIP_PLATFORMS.join(' | ')}`)
    .option('-p, --prompt <text>', 'Direction in your words ("only the parts about pricing")')
    .option('--language <code>', 'Spoken language (en, es, …) or auto (default)')
    .option('--from <time>', 'Process only part: start here (1:00:00, 3600s). Only that part is processed and billed')
    .option('--to <time>', 'Process only part: stop here (default: the end of the video)')
    .option('--zoom <style>', 'Motion polish: off | cuts (reframe at each jump cut) | dynamic (default: cuts + punch-ins on emphasis)')
    .option('--emoji', 'Pop-up emoji on emphasis beats (default off)')
    .option('--progress-bar', 'A thin progress bar along the top edge (default off)')
    .option('--sfx', 'A soft whoosh on punch-ins and a pop on emoji (default off)')
    .option('--backdrop <brollId>', 'Split screen in every clip: this B-roll (from `genfire clips broll add`) beside the speaker, muted and looping (free)')
    .option('--backdrop-position <pos>', 'With --backdrop: bottom (default) | top, where the B-roll sits')
    .option('--rights', 'Confirm you own the video or may use it')
    .option('--team <teamId>', 'Bill a workspace credit pool instead of your own balance: the engine, the brain and this project\'s later finals (ids: genfire workspaces list)')
    .option('--key <key>', 'Idempotency key (a retry with the same key returns the same project, never a second charge)')
    .option('-w, --wait', 'Wait until the clips are ready (or, with --agent, until the source is ready for your specs)')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 3600)')
    .action(async (video: string, opts: ClipCreateFlags & { team?: string; key?: string; wait?: boolean; timeout?: string }) => {
      const options = optionsFromFlags(opts);
      const source = await resolveSource(video);
      const key = opts.key || `cli_clips_${randomUUID()}`;
      const body: Record<string, unknown> = { ...source, brain: opts.agent ? 'agent' : 'genfire' };
      if (options) body.options = options;
      const range = rangeFromFlags(opts);
      if (range) body.range = range;
      if (opts.rights) body.rights_confirmed = true;
      if (opts.team?.trim()) body.team_id = opts.team.trim();
      body.idempotency_key = key;
      const p = await publicApiRequest<ProjectView>('POST', '/clips/projects', { body, idempotencyKey: key });
      await finishProject(p, opts, pollMs, `Started ${bold(p.id)}${dim(` (retry key ${key})`)}`);
    });

  clips.command('ingest <video>')
    .description('Prepare a video\'s transcript, shots and frames without a project (bills the engine once per source)')
    .option('--language <code>', 'Spoken language (en, es, …) or auto (default)')
    .option('--rights', 'Confirm you own the video or may use it')
    .option('--team <teamId>', 'Bill the engine charge to a workspace credit pool instead of your own balance')
    .option('--from <time>', 'Ingest only part: start here (1:00:00, 3600s). Only that part is billed')
    .option('--to <time>', 'Ingest only part: stop here (default: the end of the video)')
    .option('--key <key>', 'Idempotency key')
    .option('-w, --wait', 'Wait until the source is ready')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 3600)')
    .action(async (video: string, opts: { language?: string; rights?: boolean; team?: string; from?: string; to?: string; key?: string; wait?: boolean; timeout?: string }) => {
      const source = await resolveSource(video, false);
      const key = opts.key || `cli_clips_${randomUUID()}`;
      const body: Record<string, unknown> = { ...source };
      if (opts.language) body.language = opts.language.trim().toLowerCase();
      if (opts.rights) body.rights_confirmed = true;
      if (opts.team?.trim()) body.team_id = opts.team.trim();
      const range = rangeFromFlags(opts);
      if (range) body.range = range;
      const s = await publicApiRequest<SourceView>('POST', '/clips/sources', { body, idempotencyKey: key });
      const done = opts.wait ? await waitFor<SourceView>(sourcePath(s.id), sourceSettled, progressLabel, int(opts.timeout, '--timeout') ?? 3600, pollMs) : s;
      printResult(done, () => {
        if (!opts.wait) process.stdout.write(`${green('✓')} Ingesting ${bold(done.id)}\n`);
        printSource(done);
        if (!sourceSettled(done)) process.stdout.write(`${dim(`Follow it: genfire clips source ${done.id} --wait`)}\n`);
      });
    });

  clips.command('source <sourceId>')
    .description('Show a source: status, length, pages of transcript')
    .option('-w, --wait', 'Wait until it is ready')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 3600)')
    .action(async (sourceId: string, opts: { wait?: boolean; timeout?: string }) => {
      const s = opts.wait
        ? await waitFor<SourceView>(sourcePath(sourceId), sourceSettled, progressLabel, int(opts.timeout, '--timeout') ?? 3600, pollMs)
        : await publicApiRequest<SourceView>('GET', sourcePath(sourceId));
      printResult(s, () => printSource(s));
    });

  clips.command('delete-source <sourceId>')
    .alias('rm-source')
    .description('Delete a source\'s video files (clips, drafts and finals stay; edits and new exports stop)')
    .action(async (sourceId: string) => {
      const s = await publicApiRequest<SourceView>('DELETE', sourcePath(sourceId));
      printResult(s, () => {
        process.stdout.write(`${green('✓')} Deleted the video files of ${sourceId}\n`);
        printSource(s);
      });
    });

  clips.command('read <sourceId>')
    .description('Print one page of the transcript verbatim ([time speaker] words ‹word index›), about 15 minutes of speech')
    .option('--page <n>', 'Page number (default 1)')
    .option('--all', 'Every page, in order')
    .action(async (sourceId: string, opts: { page?: string; all?: boolean }) => {
      const first = await publicApiRequest<PageView>('GET', sourcePath(sourceId, `/text?page=${int(opts.page, '--page') ?? 1}`));
      const pages = [first];
      if (opts.all) {
        for (let n = first.page + 1; n <= first.pages; n += 1) {
          pages.push(await publicApiRequest<PageView>('GET', sourcePath(sourceId, `/text?page=${n}`)));
        }
      }
      printResult(opts.all ? { pages } : first, () => {
        for (const pg of pages) {
          process.stdout.write(`${dim(`# page ${pg.page} of ${pg.pages} · ${formatMs(pg.start_ms)}–${formatMs(pg.end_ms)}`)}\n${pg.text}\n`);
        }
        const last = pages[pages.length - 1];
        if (last.page < last.pages) process.stdout.write(`${dim(`Next: genfire clips read ${sourceId} --page ${last.page + 1}`)}\n`);
      });
    });

  clips.command('search <sourceId> <query...>')
    .description('Find where words are said in a source')
    .option('--limit <n>', 'Most hits (default 20, up to 50)')
    .action(async (sourceId: string, query: string[], opts: { limit?: string }) => {
      const limit = int(opts.limit, '--limit');
      const r = await publicApiRequest<{ hits: Array<{ word_index: number; start_ms: number; end_ms: number; speaker: string | null; line: string }> }>(
        'GET', sourcePath(sourceId, `/search?q=${encodeURIComponent(query.join(' '))}${limit ? `&limit=${limit}` : ''}`));
      printResult(r, () => printTable((r.hits ?? []).map((h) => ({ at: formatMs(h.start_ms), speaker: h.speaker ?? '', word: h.word_index, line: h.line })), ['at', 'speaker', 'word', 'line']));
    });

  clips.command('frames <sourceId>')
    .description('Still frames from a source (free): --at times, or --from/--to/--count across a window')
    .option('--at <times>', 'Comma-separated times, up to 12: 1:02,5:30.5,1:12:04')
    .option('--from <time>', 'Window start')
    .option('--to <time>', 'Window end')
    .option('--count <n>', 'Frames across the window (default 4, up to 12)')
    .option('-o, --out <dir>', 'Save the frames into this folder')
    .action(async (sourceId: string, opts: { at?: string; from?: string; to?: string; count?: string; out?: string }) => {
      const params: string[] = [];
      if (opts.at) params.push(`at_ms=${opts.at.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 12).map((t) => parseTimeMs(t, '--at')).join(',')}`);
      else {
        if (opts.from !== undefined) params.push(`start_ms=${parseTimeMs(opts.from, '--from')}`);
        if (opts.to !== undefined) params.push(`end_ms=${parseTimeMs(opts.to, '--to')}`);
        const count = int(opts.count, '--count');
        if (count !== undefined) params.push(`count=${count}`);
      }
      const r = await publicApiRequest<{ frames: Array<{ at_ms: number; url: string }> }>('GET', sourcePath(sourceId, `/frames${params.length ? `?${params.join('&')}` : ''}`));
      const saved: string[] = [];
      if (opts.out) {
        await mkdir(opts.out, { recursive: true });
        for (const f of r.frames ?? []) {
          const path = join(opts.out, `frame-${String(f.at_ms).padStart(8, '0')}.jpg`);
          await save(f.url, path);
          saved.push(path);
        }
      }
      printResult(opts.out ? { ...r, saved } : r, () => {
        printTable((r.frames ?? []).map((f, i) => ({ at: formatMs(f.at_ms), at_ms: f.at_ms, [opts.out ? 'file' : 'url']: opts.out ? saved[i] : f.url })), ['at', 'at_ms', opts.out ? 'file' : 'url']);
      });
    });

  clips.command('specs <projectId>')
    .description('Submit Clip Specs you wrote (free: drafts render at no charge). Resubmit only the rejected ones.')
    .requiredOption('-f, --file <path>', 'A JSON array of Clip Specs, or { "specs": [...] } (see the clip-studio skill)')
    .option('--key <key>', 'Idempotency key')
    .action(async (projectId: string, opts: { file: string; key?: string }) => {
      const specs = await readSpecs(opts.file);
      const merged: { clips: ClipView[]; rejected: Array<{ index: number; errors: Array<{ code: string; message: string; field?: string }> }>; warnings: Array<{ index: number; warnings: Array<{ code: string; message: string }> }> } = { clips: [], rejected: [], warnings: [] };
      // The API takes 50 per call; a longer file goes in batches, indexes kept relative to the file.
      for (let offset = 0; offset < specs.length; offset += MAX_SPECS_PER_SUBMIT) {
        const batch = specs.slice(offset, offset + MAX_SPECS_PER_SUBMIT);
        const key = opts.key ? (offset ? `${opts.key}_${offset / MAX_SPECS_PER_SUBMIT}` : opts.key) : `cli_clips_${randomUUID()}`;
        const r = await publicApiRequest<typeof merged>('POST', projectPath(projectId, '/specs'), { body: { specs: batch }, idempotencyKey: key });
        merged.clips.push(...(r.clips ?? []));
        merged.rejected.push(...(r.rejected ?? []).map((x) => ({ ...x, index: x.index + offset })));
        merged.warnings.push(...(r.warnings ?? []).map((x) => ({ ...x, index: x.index + offset })));
      }
      printResult(merged, () => {
        process.stdout.write(`${green('✓')} ${merged.clips.length} accepted${merged.rejected.length ? `, ${yellow(`${merged.rejected.length} rejected`)}` : ''}\n`);
        for (const r of merged.rejected) process.stdout.write(`  ${yellow(`#${r.index}`)} ${r.errors.map((e) => e.message).join('; ')}\n`);
        for (const w of merged.warnings) process.stdout.write(`  ${dim(`#${w.index} ${w.warnings.map((e) => e.message).join('; ')}`)}\n`);
        if (merged.rejected.length) process.stdout.write(`${dim('Fix the rejected specs and submit only those again (an accepted spec sent twice makes a duplicate clip).')}\n`);
        process.stdout.write(`${dim(`Follow the drafts: genfire clips project ${projectId} --wait`)}\n`);
      });
    });

  clips.command('project <projectId>')
    .description('Show a project and its clips, best first')
    .option('-w, --wait', 'Wait until nothing is running')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 3600)')
    .action(async (projectId: string, opts: { wait?: boolean; timeout?: string }) => {
      const p = opts.wait
        ? await waitFor<ProjectView>(projectPath(projectId), projectSettled, progressLabel, int(opts.timeout, '--timeout') ?? 3600, pollMs)
        : await publicApiRequest<ProjectView>('GET', projectPath(projectId));
      printResult(p, () => {
        if (opts.wait && !projectSettled(p)) process.stdout.write(`${yellow('Still running')} ${dim(`— check again: genfire clips project ${p.id} --wait`)}\n`);
        printProject(p);
      });
    });

  clips.command('update <projectId>')
    .description('Rename a project or set its own split screen (free). Clips added later follow it; existing clips keep theirs (genfire clips edit --backdrop).')
    .option('--title <title>', 'The project title')
    .option('--backdrop <brollId>', 'Split screen for the project: the B-roll beside the speaker, muted and looping')
    .option('--no-backdrop', 'Turn the project\'s split screen off')
    .option('--backdrop-position <pos>', 'With --backdrop: bottom (default) | top')
    .option('--backdrop-offset <time>', 'With --backdrop: start this far into the B-roll')
    .action(async (projectId: string, opts: { title?: string; backdrop?: string | boolean; backdropPosition?: string; backdropOffset?: string }) => {
      const body: Record<string, unknown> = {};
      if (typeof opts.title === 'string' && opts.title.trim()) body.title = opts.title.trim();
      const position = brollPosition(opts.backdropPosition, '--backdrop-position');
      if (opts.backdrop === false) body.backdrop = null;
      else if (typeof opts.backdrop === 'string') {
        body.backdrop = {
          broll_id: opts.backdrop.trim(),
          ...(position ? { position } : {}),
          ...(opts.backdropOffset !== undefined ? { offset_ms: parseTimeMs(opts.backdropOffset, '--backdrop-offset') } : {}),
        };
      } else if (position || opts.backdropOffset !== undefined) {
        throw new CliError('--backdrop-position and --backdrop-offset need --backdrop <brollId>.', 'invalid_argument');
      }
      if (!Object.keys(body).length) throw new CliError('Nothing to change: pass --title, --backdrop <brollId> or --no-backdrop.', 'invalid_argument');
      const p = await publicApiRequest<ProjectView & { warnings?: Array<{ message: string }> }>('PATCH', projectPath(projectId), { body });
      printResult(p, () => {
        process.stdout.write(`${green('✓')} ${bold(p.title || p.id)}\n`);
        for (const w of p.warnings ?? []) process.stdout.write(`  ${dim(w.message)}\n`);
      });
    });

  clips.command('projects')
    .description('List your clip projects, newest first')
    .option('--limit <n>', 'Default 20')
    .option('--cursor <cursor>', 'next_cursor from the previous page')
    .action(async (opts: { limit?: string; cursor?: string }) => {
      const q: string[] = [];
      const limit = int(opts.limit, '--limit');
      if (limit) q.push(`limit=${limit}`);
      if (opts.cursor) q.push(`cursor=${encodeURIComponent(opts.cursor)}`);
      const r = await publicApiRequest<{ projects: Array<ProjectView & { source_title?: string; source_duration_ms?: number | null }>; next_cursor: string | null }>('GET', `/clips/projects${q.length ? `?${q.join('&')}` : ''}`);
      printResult(r, () => {
        printTable((r.projects ?? []).map((p) => ({ id: p.id, status: p.status, brain: p.brain, clips: p.counts?.clips ?? '', finals: p.counts?.finals ?? '', title: p.title || p.source_title || '' })), ['id', 'status', 'brain', 'clips', 'finals', 'title']);
        if (r.next_cursor) process.stdout.write(`${dim(`More: genfire clips projects --cursor ${r.next_cursor}`)}\n`);
      });
    });

  clips.command('edit <projectId> <clipId>')
    .description('Change one clip; its draft re-renders for free. Ops apply in order to the clip as it is now.')
    .option('--ops <json>', 'Edit ops as JSON (inline or a .json file): [{"op":"nudge","edge":"end","delta_ms":-400}] — any op: trim, nudge, set_hook, set_title, set_captions, set_layout, set_aspect, remove_fillers, cold_open, cut, restore, set_polish, set_beat, fix_words, set_backdrop, set_cutaway')
    .option('--trim <start-end>', 'Replace the clip with one source window: 31:02.4-31:44')
    .option('--nudge-start <ms>', 'Move the start edge (+ later, − earlier), ms')
    .option('--nudge-end <ms>', 'Move the end edge, ms')
    .option('--hook <text>', 'The headline overlay')
    .option('--no-hook', 'Remove the headline overlay')
    .option('--title <title>', 'The clip title')
    .option('--layout <layout>', `${CLIP_LAYOUTS.join(' | ')}`)
    .option('--subject <speaker>', 'With --layout track: the speaker letter to follow')
    .option('--aspect <ratio>', `${CLIP_ASPECTS.join(' | ')}`)
    .option('--captions <preset>', `${CAPTION_PRESET_IDS.join(' | ')}`)
    .option('--cold-open', 'Pull a strong later line to the front').option('--no-cold-open', 'No cold open')
    .option('--keep-fillers', 'Keep ums and pauses').option('--cut-fillers', 'Cut ums and pauses')
    .option('--cut <start-end>', 'Delete the words in this SOURCE range (repeatable): 31:05.2-31:06.0', collect)
    .option('--restore [time|start-end]', 'Bring back cut words: all of them, the cut around a time, or those in a range')
    .option('--zoom <style>', `Motion polish: ${CLIP_ZOOM_STYLES.join(' | ')}`)
    .option('--emoji', 'Emoji pop-ups on').option('--no-emoji', 'Emoji pop-ups off')
    .option('--progress-bar', 'Progress bar on').option('--no-progress-bar', 'Progress bar off')
    .option('--sfx', 'Sound effects on').option('--no-sfx', 'Sound effects off')
    .option('--beat <time[=emoji]>', 'Punch in on the word at this SOURCE time, with an emoji if given (repeatable): 31:04.2=🔥', collect)
    .option('--unbeat <time>', 'Remove the beat at this SOURCE time (repeatable)', collect)
    .option('--fix <time=word>', 'Correct the caption of the word starting at this SOURCE time (repeatable): 31:04.2=Genfire; TIME= hides it', collect)
    .option('--unfix <time>', 'Undo a caption fix (repeatable)', collect)
    .option('--backdrop <brollId>', 'Split screen for this clip: the B-roll beside the speaker, muted and looping, captions on the seam')
    .option('--no-backdrop', 'No split screen for this clip (even when the project has one)')
    .option('--backdrop-position <pos>', 'With --backdrop: bottom (default) | top')
    .option('--backdrop-offset <time>', 'With --backdrop: start this far into the B-roll')
    .option('--cutaway <start-end=brollId>', 'Cut to B-roll over the speaker\'s audio at these SOURCE times (repeatable): 31:05-31:08=cs_br1, @4s to start inside it', collect)
    .option('--uncutaway <time>', 'Remove the cutaways covering this SOURCE time (repeatable)', collect)
    .option('--if-rev <n>', 'Only edit if the clip is still at this rev (from `genfire clips words`); else it is refused (rev_mismatch)')
    .action(async (projectId: string, clipId: string, opts: ClipEditFlags) => {
      const ops = await opsFromFlags(opts);
      if (!ops.length) throw new CliError('Nothing to change: pass --ops or a flag such as --nudge-end -400, --cut 31:05.2-31:06, --backdrop cs_br1 or --hook "…".', 'invalid_argument');
      const ifRev = int(opts.ifRev, '--if-rev');
      const c = await publicApiRequest<ClipView>('POST', projectPath(projectId, `/clips/${pathId(clipId, 'clip id')}/edit`), { body: { ops, ...(ifRev !== undefined ? { if_rev: ifRev } : {}) } });
      printResult(c, () => {
        process.stdout.write(`${green('✓')} ${bold(c.spec?.title || c.id)} ${dim(`rev ${c.rev ?? '?'} · ${c.status} · ${formatMs(c.duration_ms)}`)}\n`);
        for (const w of c.warnings ?? []) process.stdout.write(`  ${dim(w.message)}\n`);
        process.stdout.write(`${dim(`The draft re-renders for free: genfire clips project ${projectId} --wait`)}\n`);
      });
    });

  clips.command('render <projectId> [clipIds...]')
    .description('Render final clips (billed per clip). Without --yes it prints the price and starts nothing.')
    .option('--all', 'Every clip with a draft')
    .option('-q, --quality <q>', '1080p (default) | 4k')
    .option('-y, --yes', 'Accept the price and start')
    .option('--key <key>', 'Idempotency key')
    .option('-w, --wait', 'Wait for the finals')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 3600)')
    .action(async (projectId: string, clipIds: string[], opts: { all?: boolean; quality?: string; yes?: boolean; key?: string; wait?: boolean; timeout?: string }) => {
      const quality = (opts.quality ?? '1080p').toLowerCase() === '4k' ? '4k' : (opts.quality ?? '1080p').toLowerCase() === '1080p' ? '1080p' : null;
      if (!quality) throw new CliError('--quality must be 1080p or 4k.', 'invalid_argument');
      const project = await publicApiRequest<ProjectView>('GET', projectPath(projectId));
      const all = project.clips ?? [];
      const ids = opts.all ? all.filter((c) => c.draft?.url).map((c) => c.id) : clipIds;
      if (!ids.length) throw new CliError('Name the clips to render (ids from `genfire clips project`), or pass --all.', 'invalid_argument');
      // What the API will actually charge: not clips already rendering or delivered at this quality.
      const billable = ids.filter((id) => {
        const c = all.find((x) => x.id === id);
        return c && c.status !== 'final_rendering' && c.status !== 'failed' && !(c.final?.url && c.final.quality === quality);
      });
      if (!opts.yes) {
        const q = await publicApiRequest<QuoteView>('POST', '/clips/quote', { body: { source_id: project.source_id, brain: 'agent' } });
        const each = quality === '4k' ? q.prices.render_4k : q.prices.render_1080;
        const total = each * billable.length;
        const view = { quality, clip_ids: ids, billable_clip_ids: billable, credits_each: each, total, started: false };
        printResult(view, () => {
          process.stdout.write(`${bold(`${billable.length} clip${billable.length === 1 ? '' : 's'} × ${each} = ${total} credits`)} ${dim(`at ${quality}`)}${billable.length < ids.length ? dim(` (${ids.length - billable.length} already rendering or delivered: free)`) : ''}\n`);
          process.stdout.write(`${yellow('Nothing started.')} Re-run with --yes to render: genfire clips render ${projectId} ${opts.all ? '--all' : ids.join(' ')}${quality === '4k' ? ' --quality 4k' : ''} --yes\n`);
        });
        return;
      }
      const key = opts.key || `cli_clips_${randomUUID()}`;
      const p = await publicApiRequest<ProjectView>('POST', projectPath(projectId, '/render'), { body: { clip_ids: ids, quality }, idempotencyKey: key });
      await finishProject(p, opts, pollMs, `Rendering ${ids.length} final${ids.length === 1 ? '' : 's'} at ${quality}`);
    });

  clips.command('words <projectId> <clipId>')
    .description('List a clip\'s words with their SOURCE times, speaker, and cut / caption-fix marks (free): what to --cut or --fix')
    .option('--from <time>', 'Only words after this SOURCE time')
    .option('--to <time>', 'Only words before this SOURCE time')
    .action(async (projectId: string, clipId: string, opts: { from?: string; to?: string }) => {
      const r = await publicApiRequest<WordsView>('GET', projectPath(projectId, `/clips/${pathId(clipId, 'clip id')}/words`));
      const from = opts.from ? parseTimeMs(opts.from, '--from') : undefined;
      const to = opts.to ? parseTimeMs(opts.to, '--to') : undefined;
      const words = (r.words ?? []).filter((w) => (from === undefined || w.e > from) && (to === undefined || w.s < to));
      printResult(from === undefined && to === undefined ? r : { ...r, words }, () => {
        const cuts = r.cuts ?? [];
        process.stdout.write(`${bold(`rev ${r.rev}`)} ${dim(`· ${(r.words ?? []).length} words · ${cuts.length} cut${cuts.length === 1 ? '' : 's'}${cuts.length ? `: ${cuts.map((c) => `${formatMs(c.start_ms)}–${formatMs(c.end_ms)}`).join(', ')}` : ''}`)}\n`);
        printTable(words.map((w) => ({ at: formatMs(w.s), ms: `${w.s}-${w.e}`, speaker: w.spk, word: w.w, marks: wordMarks(w) })), ['at', 'ms', 'speaker', 'word', 'marks']);
        process.stdout.write(`${dim(`Cut: genfire clips edit ${projectId} ${clipId} --cut <first word's start>-<last word's end> --if-rev ${r.rev} · fix a caption: --fix <start>=<word>`)}\n`);
      });
    });

  clips.command('export <projectId> <clipId>')
    .description('Export a clip\'s captions or editor timeline (free): SRT/VTT on the clip\'s own timeline, or Premiere/Resolve XML and FCPXML that relink to the original source file')
    .option('-f, --format <format>', `${CLIP_EXPORT_FORMATS.join(' | ')} (default srt; also premiere, davinci, resolve, fcpx, webvtt)`)
    .option('-o, --out <path>', 'Save to this file, or into this folder under the API\'s file name (default: print to stdout)')
    .action(async (projectId: string, clipId: string, opts: { format?: string; out?: string }) => {
      const format = exportFormat(opts.format ?? 'srt');
      const file = await publicApiFile(projectPath(projectId, `/clips/${pathId(clipId, 'clip id')}/export?format=${format}`));
      const fileName = file.fileName ?? `${clipId}.${EXPORT_EXTENSION[format]}`;
      let saved: string | null = null;
      if (opts.out) {
        const isDir = /[\\/]$/.test(opts.out) || (await stat(opts.out).then((s) => s.isDirectory()).catch(() => false));
        if (isDir) await mkdir(opts.out, { recursive: true });
        saved = isDir ? join(opts.out, fileName) : opts.out;
        await writeFile(saved, file.body, 'utf8');
      }
      printResult({ format, file_name: fileName, content_type: file.contentType, ...(saved ? { saved } : { body: file.body }) }, () => {
        if (!saved) { process.stdout.write(file.body.endsWith('\n') ? file.body : `${file.body}\n`); return; }
        process.stdout.write(`${green('✓')} ${saved} ${dim(`(${format})`)}\n`);
        if (format === 'fcpxml' || format === 'premiere_xml') process.stdout.write(`${dim('Import it in your editor and relink the original source video when it asks.')}\n`);
      });
    });

  clips.command('download <projectId> [clipIds...]')
    .description('Save the clips as MP4s: finals where rendered, else drafts')
    .option('-o, --out <dir>', 'Folder (default ./clips-<projectId>)')
    .option('--finals', 'Only finals')
    .option('--drafts', 'Only drafts')
    .action(async (projectId: string, clipIds: string[], opts: { out?: string; finals?: boolean; drafts?: boolean }) => {
      const p = await publicApiRequest<ProjectView>('GET', projectPath(projectId));
      const plan = downloadPlan(p, { clipIds, which: opts.drafts ? 'drafts' : opts.finals ? 'finals' : 'auto' });
      if (!plan.length) {
        throw new CliError(opts.finals ? 'No finals yet: render them with `genfire clips render`, or pass --drafts.' : 'Nothing to download yet: no clip has a draft or a final.', 'nothing_to_download');
      }
      const dir = opts.out ?? `clips-${p.id}`;
      await mkdir(dir, { recursive: true });
      const saved: Array<{ clip: string; kind: string; path: string }> = [];
      for (const item of plan) {
        const path = join(dir, item.file);
        await save(item.url, path);
        saved.push({ clip: item.clip, kind: item.kind, path });
      }
      printResult({ saved }, () => {
        for (const s of saved) process.stdout.write(`${green('✓')} ${s.path}${s.kind === 'draft' ? dim(' (draft)') : ''}\n`);
      });
    });

  // ── B-roll: footage for split-screen backdrops and cutaways ───────────────
  const broll = clips.command('broll')
    .description('B-roll for your clips: gameplay or a satisfying loop as a split screen, or cutaways. Free to add and render; `generate` makes one with AI (billed)');

  broll.command('list')
    .description('Your B-roll library, newest first')
    .option('--limit <n>', 'Default 20')
    .option('--cursor <cursor>', 'next_cursor from the previous page')
    .action(async (opts: { limit?: string; cursor?: string }) => {
      const q: string[] = [];
      const limit = int(opts.limit, '--limit');
      if (limit) q.push(`limit=${limit}`);
      if (opts.cursor) q.push(`cursor=${encodeURIComponent(opts.cursor)}`);
      const r = await publicApiRequest<{ broll: BrollView[]; next_cursor: string | null }>('GET', `/clips/broll${q.length ? `?${q.join('&')}` : ''}`);
      printResult(r, () => {
        printTable((r.broll ?? []).map((b) => ({ id: b.id, status: b.status, kind: b.kind, length: b.duration_ms ? formatMs(b.duration_ms) : '', title: b.title })), ['id', 'status', 'kind', 'length', 'title']);
        if (r.next_cursor) process.stdout.write(`${dim(`More: genfire clips broll list --cursor ${r.next_cursor}`)}\n`);
      });
    });

  broll.command('add <video>')
    .description('Add B-roll from a link (YouTube, TikTok, Vimeo, an MP4), a local file or a run id (free)')
    .option('--title <title>', 'A short name ("GTA driving")')
    .option('--rights', 'Confirm you own the footage or may use it')
    .option('-w, --wait', 'Wait until it is ready to place')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 900)')
    .action(async (video: string, opts: { title?: string; rights?: boolean; wait?: boolean; timeout?: string }) => {
      const source = await resolveSource(video, false);
      const body: Record<string, unknown> = { ...source };
      if (opts.title) body.title = opts.title;
      if (opts.rights) body.rights_confirmed = true;
      const b = await publicApiRequest<BrollView>('POST', '/clips/broll', { body });
      const done = opts.wait ? await waitFor<BrollView>(brollPath(b.id), brollSettled, progressLabel, int(opts.timeout, '--timeout') ?? 900, pollMs) : b;
      printResult(done, () => {
        if (!opts.wait) process.stdout.write(`${green('✓')} Adding ${bold(done.id)}\n`);
        printBroll(done);
      });
    });

  broll.command('generate <prompt...>')
    .description('Make B-roll with AI (text to video, billed at the video model\'s price). Without --yes it prints the price and starts nothing.')
    .option('-s, --seconds <n>', `Length, ${BROLL_AI.minSeconds}–${BROLL_AI.maxSeconds} s (default ${BROLL_AI.defaultSeconds}); a backdrop loops`)
    .option('-y, --yes', 'Accept the price and generate')
    .option('--key <key>', 'Idempotency key (a retry with the same key never bills twice)')
    .option('-w, --wait', 'Wait until it is ready to place')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 900)')
    .action(async (words: string[], opts: { seconds?: string; yes?: boolean; key?: string; wait?: boolean; timeout?: string }) => {
      const prompt = words.join(' ').trim();
      if (!prompt) throw new CliError('Describe the footage, e.g. genfire clips broll generate "top-down kinetic sand being sliced".', 'invalid_argument');
      const seconds = brollSeconds(opts.seconds);
      const body: Record<string, unknown> = { prompt, ...(seconds !== undefined ? { duration_s: seconds } : {}) };
      const secs = seconds ?? BROLL_AI.defaultSeconds;
      if (!opts.yes) {
        const q = await publicApiRequest<{ credits: number; model?: string; broll: BrollView | null }>('POST', '/clips/broll/generate', { body: { ...body, quote_only: true } });
        const again = `genfire clips broll generate ${JSON.stringify(prompt)}${seconds !== undefined ? ` --seconds ${seconds}` : ''} --yes`;
        printResult({ ...q, seconds: secs, started: false }, () => {
          process.stdout.write(`${bold(`${q.credits} credits`)} ${dim(`for a ${secs} s AI B-roll clip${q.model ? ` (${q.model})` : ''}`)}\n`);
          process.stdout.write(`${yellow('Nothing started.')} Re-run with --yes to generate: ${again}\n`);
        });
        return;
      }
      const key = opts.key || `cli_clips_${randomUUID()}`;
      const r = await publicApiRequest<{ credits: number; model?: string; broll: BrollView | null }>('POST', '/clips/broll/generate', { body, idempotencyKey: key });
      const item = r.broll && opts.wait ? await waitFor<BrollView>(brollPath(r.broll.id), brollSettled, progressLabel, int(opts.timeout, '--timeout') ?? 900, pollMs) : r.broll;
      printResult({ ...r, broll: item }, () => {
        process.stdout.write(`${green('✓')} Generating ${dim(`(${r.credits} credits, retry key ${key})`)}\n`);
        if (item) printBroll(item);
      });
    });

  broll.command('get <brollId>')
    .description('Show one B-roll item: status, length, preview')
    .option('-w, --wait', 'Wait until it is ready (or failed)')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 900)')
    .action(async (brollId: string, opts: { wait?: boolean; timeout?: string }) => {
      const b = opts.wait
        ? await waitFor<BrollView>(brollPath(brollId), brollSettled, progressLabel, int(opts.timeout, '--timeout') ?? 900, pollMs)
        : await publicApiRequest<BrollView>('GET', brollPath(brollId));
      printResult(b, () => printBroll(b));
    });

  broll.command('rm <brollId>')
    .alias('delete')
    .description('Delete a B-roll item (clips that use it render without it)')
    .action(async (brollId: string) => {
      const r = await publicApiRequest<{ ok?: boolean }>('DELETE', brollPath(brollId));
      printResult(r ?? { ok: true }, () => process.stdout.write(`${green('✓')} Deleted B-roll ${brollId}\n`));
    });
}

async function finishProject(p: ProjectView, opts: { wait?: boolean; timeout?: string }, pollMs: number, headline: string): Promise<void> {
  if (opts.wait) {
    const done = await waitFor<ProjectView>(projectPath(p.id), projectSettled, progressLabel, int(opts.timeout, '--timeout') ?? 3600, pollMs);
    printResult(done, () => {
      if (!projectSettled(done)) process.stdout.write(`${yellow('Still running')} ${dim(`— check again: genfire clips project ${p.id} --wait`)}\n`);
      printProject(done);
    });
    return;
  }
  printResult(p, () => {
    process.stdout.write(`${green('✓')} ${headline}\n`);
    printProject(p);
    if (!projectSettled(p)) process.stdout.write(`${dim(`Follow it: genfire clips project ${p.id} --wait`)}\n`);
  });
}
