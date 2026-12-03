import { Command } from 'commander';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { createClient, publicApiRequest } from '../client.js';
import { CliError } from '../errors.js';
import { bold, cyan, dim, green, printResult, printTable, yellow } from '../output.js';
import { uploadLocalFile } from '../upload.js';

/**
 * Drama Studio — `/v1/dramas` (backend routes/dramaPublicRoutes.ts): a script
 * (or an idea) becomes a series of short video episodes with one cast.
 * `create` starts the free analysis; then one job at a time — faces, cast,
 * plan, clips, final, edit, revise, auto — and `get` to follow it.
 *
 * Paid jobs are QUOTE, THEN CONFIRM: `run` without --yes or --max-credits
 * prints the price and starts nothing (a free job starts at once).
 *
 * `{ hidden: true }`, like `blade`: the backend flag `dramaV1` ships OFF and
 * opens to admins first, so every other account gets 503 `drama_unavailable`.
 * Drop `hidden` when the flag is on for everyone. Every call goes through
 * `publicApiRequest` (the pinned SDK has no Drama methods).
 */

export const DRAMA_JOB_KINDS = ['faces', 'cast', 'plan', 'clips', 'final', 'edit', 'revise', 'auto'] as const;
export const DRAMA_EXPORT_KINDS = ['episode', 'season', 'pack'] as const;

/** Script files read as text; anything else (PDF, DOCX, FDX) is uploaded and read by the server. */
const TEXT_SCRIPT_EXTENSIONS = new Set(['', '.txt', '.text', '.md', '.markdown', '.fountain', '.spmd']);

interface DramaStep {
  action: string;
  billable: boolean;
  job?: Record<string, unknown>;
  update?: Record<string, unknown>;
  export?: Record<string, unknown>;
  cast_ids?: string[];
  episode_ids?: string[];
  choices?: Array<{ cast_id: string; name: string; version_ids: string[] }>;
  note?: string;
}

interface DramaView {
  object: 'drama';
  id: string;
  title: string;
  logline: string;
  status: string;
  url: string;
  analysis: { status: string; stage: string; progress: number; episodes_done: number; episodes_total: number; error: string | null };
  settings: Record<string, unknown>;
  spent_credits: number;
  job: { running: boolean; kind: string | null; stage: string | null; done: number; total: number; error: string | null; stop_requested: boolean; skipped: Array<{ label: string; reason: string }> };
  cast: Array<{
    id: string; kind: string; name: string; role: string; optional: boolean;
    face_chosen?: boolean; face_options?: Array<{ id: string; url: string }>; voice_ready?: boolean | null;
    looks: Array<{ id: string; name: string; ready: boolean; url: string | null }>;
  }>;
  episodes: Array<{ id: string; index: number; title: string; plan_status: string; seconds: number; clip_count: number; clips_ready: number; clips_failed: number; film_url: string | null }>;
  next_steps: DramaStep[];
  replayed?: boolean;
}

interface DramaListRow {
  id: string; title: string; status: string; style: string; aspect_ratio: string;
  episode_count: number; episodes_ready: number; updated_at: string;
}

interface DramaQuoteView {
  object: 'drama_cost_estimate';
  job: Record<string, unknown>;
  lines: Array<{ unit: string; label: string; count: number; seconds: number; total: number }>;
  total: number;
  estimated: boolean;
  free: string[];
  current_credits?: number | null;
  affordable?: boolean | null;
}

interface DramaEpisodeView {
  object: 'drama_episode';
  id: string;
  index: number;
  title: string;
  plan_status: string;
  film_url: string | null;
  clips: Array<{
    id: string; index: number; title: string; seconds: number; status: string; error: string | null;
    lines: Array<{ speaker: string | null; text: string }>;
    current_take_id: string | null;
    takes: Array<{ id: string; number: number; resolution: string; status: string; draft: boolean; url: string | null }>;
  }>;
}

const dramaPath = (id: string, suffix = '') => `/dramas/${encodeURIComponent(id)}${suffix}`;
const list = (raw: string | undefined): string[] | undefined => {
  const items = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return items.length ? items : undefined;
};
/** "2" → 2 (an episode number); anything else stays an id. */
const episodeRef = (raw: string): string | number => (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw.trim());

function num(raw: string | undefined, what: string): number | undefined {
  if (raw === undefined) return undefined;
  const v = Number(raw);
  if (!Number.isFinite(v)) throw new CliError(`${what} must be a number.`, 'invalid_argument');
  return v;
}

const shellArg = (v: unknown): string => {
  const s = String(v);
  return /^[A-Za-z0-9._#:/,=@+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
};

/** A JSON object from inline text or a .json file path (exported for the tests). */
export async function readJsonObject(raw: string, what: string): Promise<Record<string, unknown>> {
  const text = raw.trim().startsWith('{') ? raw : await readFile(raw, 'utf8').catch(() => {
    throw new CliError(`${what} must be a JSON object or the path of a .json file.`, 'invalid_argument');
  });
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new CliError(`${what} is not valid JSON.`, 'invalid_argument'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new CliError(`${what} must be a JSON object.`, 'invalid_argument');
  return parsed as Record<string, unknown>;
}

export interface DramaJobFlags {
  episode?: string; episodes?: string; cast?: string; looks?: string; clips?: string; redo?: boolean;
  quality?: string; resolution?: string; instruction?: string;
  tighten?: boolean; nameCards?: boolean; subtitles?: boolean; music?: boolean;
  targetCast?: string; targetLook?: string; targetClip?: string;
}

/**
 * The `job` body the flags describe (exported for the tests). Only a kind the
 * API does not have is refused here; the rest (a clip job with no episode, a
 * revise with no instruction) is left to the API, which says what is missing.
 */
export function jobFromFlags(kind: string, opts: DramaJobFlags): Record<string, unknown> {
  const k = kind.trim().toLowerCase();
  if (!(DRAMA_JOB_KINDS as readonly string[]).includes(k)) {
    throw new CliError(`Job kind must be one of: ${DRAMA_JOB_KINDS.join(', ')}.`, 'invalid_argument');
  }
  const job: Record<string, unknown> = { kind: k };
  const episodes = list(opts.episodes)?.map(episodeRef);
  const castIds = list(opts.cast);
  const lookIds = list(opts.looks);
  const clipIds = list(opts.clips);
  if (opts.episode !== undefined) job.episode_id = episodeRef(opts.episode);
  if (episodes) job.episode_ids = episodes;
  if (castIds) job.cast_ids = castIds;
  if (lookIds) job.look_ids = lookIds;
  if (clipIds) job.clip_ids = clipIds;
  if (opts.redo) job.redo = true;
  if (opts.quality) job.quality = opts.quality.toLowerCase();
  if (opts.resolution) job.resolution = opts.resolution.toLowerCase();
  if (opts.instruction) job.instruction = opts.instruction;
  const options: Record<string, boolean> = {};
  if (opts.tighten !== undefined) options.tighten = opts.tighten;
  if (opts.nameCards !== undefined) options.name_cards = opts.nameCards;
  if (opts.subtitles !== undefined) options.subtitles = opts.subtitles;
  if (opts.music !== undefined) options.music = opts.music;
  if (Object.keys(options).length) job.options = options;
  if (k === 'revise') {
    if (opts.targetClip) {
      job.target = { episode_id: job.episode_id ?? null, clip_id: opts.targetClip };
      delete job.episode_id;
    } else if (opts.targetCast) {
      job.target = { cast_id: opts.targetCast, ...(opts.targetLook ? { look_id: opts.targetLook } : {}) };
    }
  }
  return job;
}

/** The CLI line that sends a suggested job (exported for the tests). */
export function jobCommand(dramaId: string, job: Record<string, unknown>, verb: 'run' | 'estimate' = 'run'): string {
  const parts = ['genfire', 'drama', verb, shellArg(dramaId), shellArg(job.kind)];
  if (job.episode_id !== undefined) parts.push('--episode', shellArg(job.episode_id));
  const joined = (v: unknown) => (Array.isArray(v) ? v.map(String).join(',') : String(v));
  if (job.episode_ids) parts.push('--episodes', shellArg(joined(job.episode_ids)));
  if (job.cast_ids) parts.push('--cast', shellArg(joined(job.cast_ids)));
  if (job.look_ids) parts.push('--looks', shellArg(joined(job.look_ids)));
  if (job.clip_ids) parts.push('--clips', shellArg(joined(job.clip_ids)));
  if (job.redo) parts.push('--redo');
  if (job.quality) parts.push('--quality', shellArg(job.quality));
  if (job.resolution) parts.push('--resolution', shellArg(job.resolution));
  const options = (job.options ?? {}) as Record<string, boolean>;
  for (const [wire, flag] of [['tighten', 'tighten'], ['name_cards', 'name-cards'], ['subtitles', 'subtitles'], ['music', 'music']] as const) {
    if (options[wire] === true) parts.push(`--${flag}`);
    else if (options[wire] === false) parts.push(`--no-${flag}`);
  }
  const target = (job.target ?? {}) as Record<string, unknown>;
  if (target.cast_id) parts.push('--target-cast', shellArg(target.cast_id));
  if (target.look_id) parts.push('--target-look', shellArg(target.look_id));
  if (target.clip_id) parts.push('--episode', shellArg(target.episode_id), '--target-clip', shellArg(target.clip_id));
  if (job.instruction) parts.push('--instruction', shellArg(job.instruction));
  return parts.join(' ');
}

/** The CLI line for one `next_steps` entry, or null when it has none (exported for the tests). */
export function stepCommand(dramaId: string, step: DramaStep): string | null {
  if (step.action === 'wait') return `genfire drama get ${shellArg(dramaId)} --wait`;
  if (step.action === 'stop') return `genfire drama stop ${shellArg(dramaId)}`;
  if (step.job) return jobCommand(dramaId, step.job, step.billable ? 'estimate' : 'run');
  const face = (step.update?.choose_face ?? null) as { cast_id?: string; version_id?: string } | null;
  if (face?.cast_id) return `genfire drama update ${shellArg(dramaId)} --choose-face ${shellArg(`${face.cast_id}=${face.version_id ?? '<version-id>'}`)}`;
  if (step.export?.kind) {
    return `genfire drama export ${shellArg(dramaId)} --kind ${shellArg(step.export.kind)}${step.export.episode_id ? ` --episode ${shellArg(step.export.episode_id)}` : ''}`;
  }
  return null;
}

export interface DramaUpdateFlags {
  title?: string; style?: string; aspect?: string; engine?: string; quality?: string; glam?: string; ifRefused?: string;
  language?: string; episodeSeconds?: string; chooseFace?: string; useTake?: string; useEdit?: string;
}

/** The PATCH body the flags describe, before --patch is merged in (exported for the tests). */
export function updateBodyFromFlags(opts: DramaUpdateFlags): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (opts.title) body.title = opts.title;
  const settings: Record<string, unknown> = {};
  if (opts.style) settings.style = opts.style;
  if (opts.aspect) settings.aspect_ratio = opts.aspect;
  if (opts.engine) settings.engine = opts.engine;
  if (opts.quality) settings.quality = opts.quality;
  if (opts.glam) settings.glam = opts.glam;
  if (opts.ifRefused) settings.blocked_rule = opts.ifRefused;
  if (opts.language) settings.language = opts.language;
  const seconds = num(opts.episodeSeconds, '--episode-seconds');
  if (seconds !== undefined) settings.episode_seconds = seconds;
  if (Object.keys(settings).length) body.settings = settings;
  if (opts.chooseFace) {
    const at = opts.chooseFace.indexOf('=');
    if (at <= 0 || at === opts.chooseFace.length - 1) throw new CliError('--choose-face takes <cast-id>=<version-id>.', 'invalid_argument');
    body.choose_face = { cast_id: opts.chooseFace.slice(0, at).trim(), version_id: opts.chooseFace.slice(at + 1).trim() };
  }
  if (opts.useTake) {
    const [episode, clip, take] = opts.useTake.split(':').map((s) => s.trim());
    if (!episode || !clip || !take) throw new CliError('--use-take takes <episode>:<clip-id>:<take-id>.', 'invalid_argument');
    body.use_take = { episode_id: episodeRef(episode), clip_id: clip, take_id: take };
  }
  if (opts.useEdit) {
    const [episode, edit] = opts.useEdit.split(':').map((s) => s.trim());
    if (!episode || !edit) throw new CliError('--use-edit takes <episode>:<edit-id>.', 'invalid_argument');
    body.use_edit = { episode_id: episodeRef(episode), edit_id: edit };
  }
  return body;
}

export interface DramaCreateFlags {
  idea?: string; scriptUrl?: string; title?: string; style?: string; aspect?: string; engine?: string; quality?: string;
  language?: string; episodes?: string; episodeSeconds?: string;
}

/** The create body's settings and title (exported for the tests); the source is added by the command. */
export function createSettingsFromFlags(opts: DramaCreateFlags): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (opts.title) body.title = opts.title;
  if (opts.style) body.style = opts.style;
  if (opts.aspect) body.aspect_ratio = opts.aspect;
  if (opts.engine) body.engine = opts.engine;
  if (opts.quality) body.quality = opts.quality;
  if (opts.language) body.language = opts.language;
  if (opts.episodes !== undefined) body.episode_count = opts.episodes.trim().toLowerCase() === 'auto' ? 'auto' : num(opts.episodes, '--episodes');
  const seconds = num(opts.episodeSeconds, '--episode-seconds');
  if (seconds !== undefined) body.episode_seconds = seconds;
  return body;
}

function printQuote(q: DramaQuoteView): void {
  process.stdout.write(`${bold(`${q.total} credits`)}${q.estimated ? dim(' (estimate: some episodes are not planned yet)') : ''}\n`);
  for (const line of q.lines) {
    const seconds = line.seconds ? dim(` · ${line.seconds} s`) : '';
    process.stdout.write(`  ${line.label.padEnd(30)} ${String(line.count).padStart(3)}${seconds}  ${line.total}\n`);
  }
  for (const f of q.free) process.stdout.write(`  ${dim(`${f} (free)`)}\n`);
  if (q.current_credits !== undefined && q.current_credits !== null) {
    process.stdout.write(`${dim(`Balance: ${q.current_credits}${q.affordable === false ? ' — not enough for this job' : ''}`)}\n`);
  }
}

function printJob(d: DramaView): void {
  const j = d.job;
  if (d.analysis.status === 'running') {
    process.stdout.write(`${yellow('Analysing')} ${dim(`${d.analysis.stage} · ${d.analysis.progress}%`)}\n`);
  }
  if (j.running) {
    process.stdout.write(`${yellow('Running')} ${j.kind ?? ''}${j.stage ? dim(` · ${j.stage}`) : ''} ${dim(`${j.done}/${j.total}`)}${j.stop_requested ? dim(' · stopping') : ''}\n`);
  }
  if (j.error) process.stdout.write(`${yellow('Last job:')} ${j.error}\n`);
  for (const s of j.skipped) process.stdout.write(`${dim('Skipped:')} ${s.label} ${dim(`— ${s.reason}`)}\n`);
}

function printNextSteps(d: DramaView): void {
  if (!d.next_steps.length) return;
  process.stdout.write(`\n${bold('Next')}\n`);
  for (const step of d.next_steps) {
    const cmd = stepCommand(d.id, step);
    const price = step.billable ? yellow(' (paid: quote first)') : dim(' (free)');
    process.stdout.write(`  ${step.action}${price}${cmd ? `  ${dim(cmd)}` : ''}\n`);
    if (step.note) process.stdout.write(`    ${dim(step.note)}\n`);
  }
}

function printDrama(d: DramaView): void {
  process.stdout.write(`${bold(d.title || d.id)}  ${dim(d.id)}  ${d.status}  ${dim(`${d.spent_credits} credits spent`)}\n`);
  if (d.logline) process.stdout.write(`${dim(d.logline)}\n`);
  process.stdout.write(`${dim('Open:')} ${cyan(d.url)}\n`);
  if (d.analysis.error) process.stdout.write(`${yellow('Analysis:')} ${d.analysis.error}\n`);
  printJob(d);
  if (d.cast.length) {
    process.stdout.write(`\n${bold('Cast & world')}\n`);
    printTable(d.cast.map((c) => ({
      id: c.id,
      kind: c.kind,
      name: c.name,
      face: c.kind !== 'character' ? '' : c.face_chosen ? 'chosen' : (c.face_options?.length ? `${c.face_options.length} options` : 'none'),
      looks: `${c.looks.filter((l) => l.ready).length}/${c.looks.length}`,
      voice: c.voice_ready === undefined || c.voice_ready === null ? '' : c.voice_ready ? 'ready' : 'none',
      optional: c.optional ? 'yes' : '',
    })), ['id', 'kind', 'name', 'face', 'looks', 'voice', 'optional']);
  }
  if (d.episodes.length) {
    process.stdout.write(`\n${bold('Episodes')}\n`);
    printTable(d.episodes.map((e) => ({
      '#': e.index, id: e.id, title: e.title, plan: e.plan_status, clips: `${e.clips_ready}/${e.clip_count}`,
      failed: e.clips_failed || '', seconds: e.seconds, film: e.film_url ?? '',
    })), ['#', 'id', 'title', 'plan', 'clips', 'failed', 'seconds', 'film']);
  }
  printNextSteps(d);
}

const isSettled = (d: DramaView) => d.analysis.status !== 'running' && !d.job.running;

async function waitForDrama(dramaId: string, timeoutSec: number, intervalMs: number): Promise<DramaView> {
  const deadline = Date.now() + timeoutSec * 1000;
  let last = '';
  let d = await publicApiRequest<DramaView>('GET', dramaPath(dramaId));
  while (!isSettled(d) && Date.now() + intervalMs <= deadline) {
    const stage = d.analysis.status === 'running' ? `${d.analysis.stage} ${d.analysis.progress}%` : `${d.job.stage ?? d.job.kind} ${d.job.done}/${d.job.total}`;
    if (stage !== last) { last = stage; process.stderr.write(`${dim(`  · ${stage}`)}\n`); }
    await new Promise((r) => setTimeout(r, intervalMs));
    d = await publicApiRequest<DramaView>('GET', dramaPath(dramaId));
  }
  return d;
}

async function finish(d: DramaView, opts: { wait?: boolean; timeout?: string }, pollMs: number, headline: string): Promise<void> {
  if (opts.wait) {
    const done = await waitForDrama(d.id, num(opts.timeout, '--timeout') ?? 1800, pollMs);
    printResult(done, () => {
      if (!isSettled(done)) process.stdout.write(`${yellow('Still running')} ${dim(`— check again: genfire drama get ${d.id} --wait`)}\n`);
      printDrama(done);
    });
    return;
  }
  printResult(d, () => {
    process.stdout.write(`${green('✓')} ${headline}\n`);
    printDrama(d);
    process.stdout.write(`\n${dim(`Follow it: genfire drama get ${d.id} --wait`)}\n`);
  });
}

const jobOptions = (cmd: Command) => cmd
  .option('--episode <episode>', 'The episode: its id or its number (clips, final, edit; with --target-clip for revise)')
  .option('--episodes <list>', 'Only these episodes, comma-separated ids or numbers (plan, auto)')
  .option('--cast <ids>', 'Only these cast ids, comma-separated (faces, cast)')
  .option('--looks <ids>', 'Only these look ids, comma-separated (cast)')
  .option('--clips <ids>', 'Only these clip ids, comma-separated (clips, final)')
  .option('--redo', 'Redo units that are already done (cast, plan, clips; a reshoot bills again)')
  .option('--quality <q>', 'clips: 480p | 720p | 1080p | 4k instead of the drama\'s setting')
  .option('--resolution <r>', 'final: 1080p (default) | 4k')
  .option('--tighten', 'edit: trim dead air').option('--no-tighten', 'edit: keep the full clips')
  .option('--name-cards', 'edit: name cards').option('--no-name-cards', 'edit: no name cards')
  .option('--subtitles', 'edit: burned-in subtitles').option('--no-subtitles', 'edit: no subtitles')
  .option('--music', 'edit: an instrumental score (billed)').option('--no-music', 'edit: no score')
  .option('--instruction <text>', 'edit: a change in words; revise: what to change (required)')
  .option('--target-cast <castId>', 'revise: the cast item to redraw')
  .option('--target-look <lookId>', 'revise: with --target-cast, the look to redraw (default: the face)')
  .option('--target-clip <clipId>', 'revise: the clip to rewrite and reshoot (with --episode)')
  .option('--job <json>', 'The whole job as JSON (inline or a .json file); replaces the flags above');

async function jobFrom(kind: string, opts: DramaJobFlags & { job?: string }): Promise<Record<string, unknown>> {
  if (opts.job) {
    const job = await readJsonObject(opts.job, '--job');
    return { ...job, kind: typeof job.kind === 'string' ? job.kind : kind };
  }
  return jobFromFlags(kind, opts);
}

async function readScript(path: string): Promise<Record<string, unknown>> {
  if (!existsSync(path)) throw new CliError(`Script file not found: ${path}`, 'file_not_found');
  const ext = extname(path).toLowerCase();
  if (TEXT_SCRIPT_EXTENSIONS.has(ext)) {
    const script = (await readFile(path, 'utf8')).trim();
    if (!script) throw new CliError(`Script file is empty: ${path}`, 'empty_script');
    return { script, script_name: basename(path) };
  }
  // PDF, DOCX, FDX…: the server reads the file, so upload it first.
  const upload = await uploadLocalFile(await createClient(), path);
  return { script_url: upload.asset_url, script_name: basename(path) };
}

export function registerDramaCommand(program: Command, deps: { pollMs?: number } = {}): void {
  const pollMs = deps.pollMs ?? 5000;
  const drama = program
    .command('drama', { hidden: true })
    .description('Drama Studio: turn a script into a series of short video episodes with one cast');

  drama.command('create [scriptFile]')
    .description('Start a drama from a script file (TXT, MD, Fountain, PDF, DOCX, FDX) or --idea. Free: starts the analysis')
    .option('-i, --idea <text>', 'A few lines describing the story (the script is written for you)')
    .option('--script-url <url>', 'An https URL of a script file instead of a local file')
    .option('-t, --title <title>', 'Series title (default: the one the analysis finds)')
    .option('-s, --style <style>', 'cinematic (default), k-drama, rom-com, coming-of-age, retro-90s, dark-academia, neo-noir, telenovela, anime, cel-2d, storybook-2d, toon-3d, painterly-3d, cgi, clay — or free text')
    .option('-a, --aspect <ratio>', '9:16 (default), 16:9, 1:1, 4:3, 3:4, 21:9')
    .option('-e, --engine <engine>', 'pro (default: drafts + 1080p/4K finals) | fast (cheaper, 480p/720p)')
    .option('-q, --quality <q>', '480p (default draft) | 720p | 1080p | 4k')
    .option('--language <code>', 'Spoken language (en, es, ja, …) or auto (default)')
    .option('--episodes <n>', 'Episode count, 1–30, or auto (default)')
    .option('--episode-seconds <n>', 'Target seconds per episode (default 60)')
    .option('--key <key>', 'Idempotency key (a retry with the same key returns the same drama)')
    .option('-w, --wait', 'Wait for the analysis to finish')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 1800)')
    .action(async (scriptFile: string | undefined, opts: DramaCreateFlags & { key?: string; wait?: boolean; timeout?: string }) => {
      const source: Record<string, unknown> = scriptFile
        ? await readScript(scriptFile)
        : opts.scriptUrl ? { script_url: opts.scriptUrl } : {};
      if (opts.idea) source.idea = opts.idea;
      if (!Object.keys(source).length) {
        throw new CliError('Give a script file, --script-url <url>, or --idea "<a few lines about the story>".', 'missing_source');
      }
      const body = { ...source, ...createSettingsFromFlags(opts) };
      const d = await publicApiRequest<DramaView>('POST', '/dramas', { body, idempotencyKey: opts.key || randomUUID() });
      await finish(d, opts, pollMs, `Created ${bold(d.id)} — analysing the script (free)`);
    });

  drama.command('list')
    .description('List your dramas, newest first')
    .option('-q, --query <text>', 'Title search')
    .action(async (opts: { query?: string }) => {
      const q = opts.query?.trim();
      const rows = await publicApiRequest<{ object: 'list'; data: DramaListRow[] }>('GET', q ? `/dramas?q=${encodeURIComponent(q)}` : '/dramas');
      printResult(rows, () => {
        if (!rows.data.length) {
          process.stdout.write(`${dim('No dramas yet. Start one: genfire drama create script.pdf')}\n`);
          return;
        }
        printTable(rows.data.map((r) => ({
          id: r.id, title: r.title, status: r.status, style: r.style, aspect: r.aspect_ratio,
          episodes: `${r.episodes_ready}/${r.episode_count}`, updated: r.updated_at?.slice(0, 16).replace('T', ' '),
        })), ['id', 'title', 'status', 'style', 'aspect', 'episodes', 'updated']);
      });
    });

  drama.command('get <dramaId>')
    .description('Show a drama: analysis, running job, cast, episodes and what to do next')
    .option('-w, --wait', 'Wait until the analysis or the running job finishes')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 1800)')
    .action(async (dramaId: string, opts: { wait?: boolean; timeout?: string }) => {
      const d = opts.wait
        ? await waitForDrama(dramaId, num(opts.timeout, '--timeout') ?? 1800, pollMs)
        : await publicApiRequest<DramaView>('GET', dramaPath(dramaId));
      printResult(d, () => printDrama(d));
    });

  drama.command('episode <dramaId> <episode>')
    .description('Show one episode (by id or number): every clip with its lines and takes')
    .action(async (dramaId: string, episode: string) => {
      const ep = await publicApiRequest<DramaEpisodeView>('GET', dramaPath(dramaId, `/episodes/${encodeURIComponent(episode.trim())}`));
      printResult(ep, () => {
        process.stdout.write(`${bold(`${ep.index}. ${ep.title}`)}  ${dim(ep.id)}  ${ep.plan_status}${ep.film_url ? `  ${cyan(ep.film_url)}` : ''}\n`);
        printTable(ep.clips.map((c) => {
          const take = c.takes.find((t) => t.id === c.current_take_id);
          return {
            '#': c.index, id: c.id, title: c.title, seconds: c.seconds, status: c.status,
            lines: c.lines.length, takes: c.takes.length, take: take ? `${take.resolution}${take.draft ? ' draft' : ''}` : '', url: take?.url ?? '',
          };
        }), ['#', 'id', 'title', 'seconds', 'status', 'lines', 'takes', 'take', 'url']);
      });
    });

  jobOptions(
    drama.command('estimate <dramaId> <kind>')
      .description(`Price a job without starting it (free). Kinds: ${DRAMA_JOB_KINDS.join(', ')}`),
  ).action(async (dramaId: string, kind: string, opts: DramaJobFlags & { job?: string }) => {
    const job = await jobFrom(kind, opts);
    const q = await publicApiRequest<DramaQuoteView>('POST', dramaPath(dramaId, '/estimate'), { body: { job } });
    printResult(q, () => {
      printQuote(q);
      process.stdout.write(`${dim(`Start it: ${jobCommand(dramaId, q.job ?? job)} --yes`)}\n`);
    });
  });

  jobOptions(
    drama.command('run <dramaId> <kind>')
      .description(`Start a job (paid jobs quote first). Kinds: ${DRAMA_JOB_KINDS.join(', ')}`),
  )
    .option('-y, --yes', 'Accept the quoted price and start')
    .option('--max-credits <n>', 'Start only if the job costs at most this (the API quotes it)')
    .option('--key <key>', 'Idempotency key (a retry with the same key replays instead of starting twice)')
    .option('-w, --wait', 'Wait for the job to finish')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 1800)')
    .action(async (dramaId: string, kind: string, opts: DramaJobFlags & { job?: string; yes?: boolean; maxCredits?: string; key?: string; wait?: boolean; timeout?: string }) => {
      const job = await jobFrom(kind, opts);
      let maxCredits = num(opts.maxCredits, '--max-credits');
      if (maxCredits === undefined) {
        const q = await publicApiRequest<DramaQuoteView>('POST', dramaPath(dramaId, '/estimate'), { body: { job } });
        if (q.total > 0 && !opts.yes) {
          printResult({ status: 'quote', quote: q }, () => {
            printQuote(q);
            process.stdout.write(`${yellow('Nothing started.')} Re-run with --yes (or --max-credits ${q.total}) to start: ${jobCommand(dramaId, job)} --yes\n`);
          });
          return;
        }
        // Capped at the price just quoted: a price that moved in between refuses instead of spending more.
        maxCredits = q.total;
      }
      const d = await publicApiRequest<DramaView>('POST', dramaPath(dramaId, '/jobs'), {
        body: { job, max_credits: maxCredits },
        idempotencyKey: opts.key || randomUUID(),
      });
      await finish(d, opts, pollMs, d.replayed ? `Already started under this key — ${bold(d.id)}` : `Started ${bold(String(job.kind))} on ${bold(d.id)}`);
    });

  drama.command('update <dramaId>')
    .description('Free edits: title, settings, the chosen face, take or edit (--patch for cast, looks and clips)')
    .option('-t, --title <title>', 'Rename the series')
    .option('-s, --style <style>', 'A style id or free text')
    .option('-a, --aspect <ratio>', 'Aspect ratio')
    .option('-e, --engine <engine>', 'pro | fast')
    .option('-q, --quality <q>', '480p | 720p | 1080p | 4k')
    .option('--glam <level>', 'natural | polished | glam')
    .option('--if-refused <rule>', 'When a clip is refused by a content check: rewrite | retry | skip')
    .option('--language <code>', 'Spoken language code or auto')
    .option('--episode-seconds <n>', 'Target seconds per episode')
    .option('--choose-face <castId=versionId>', 'Pick one of a character\'s face options')
    .option('--use-take <episode:clip:take>', 'The take a clip uses in the film')
    .option('--use-edit <episode:edit>', 'The edit an episode plays and exports')
    .option('--patch <json>', 'More keys as JSON (inline or a .json file): cast, add_look, clip, settings…')
    .action(async (dramaId: string, opts: DramaUpdateFlags & { patch?: string }) => {
      const body = { ...(opts.patch ? await readJsonObject(opts.patch, '--patch') : {}), ...updateBodyFromFlags(opts) };
      if (!Object.keys(body).length) throw new CliError('Nothing to change: pass a flag (see --help) or --patch <json>.', 'nothing_to_change');
      const d = await publicApiRequest<DramaView>('PATCH', dramaPath(dramaId), { body });
      printResult(d, () => {
        process.stdout.write(`${green('✓')} Updated ${bold(d.id)}\n`);
        printDrama(d);
      });
    });

  drama.command('stop <dramaId>')
    .description('Stop the running job between units (work already sent finishes and is billed)')
    .action(async (dramaId: string) => {
      const d = await publicApiRequest<DramaView>('POST', dramaPath(dramaId, '/stop'), { body: {} });
      printResult(d, () => {
        process.stdout.write(`${green('✓')} Stop requested on ${bold(d.id)}\n`);
        printJob(d);
      });
    });

  drama.command('export <dramaId>')
    .description('Export (free): episode (one MP4) | season (every finished episode in one MP4) | pack (zip)')
    .requiredOption('-k, --kind <kind>', 'episode | season | pack')
    .option('--episode <episode>', 'For --kind episode: the episode id or number (default: the first finished one)')
    .action(async (dramaId: string, opts: { kind: string; episode?: string }) => {
      const kind = opts.kind.trim().toLowerCase();
      if (!(DRAMA_EXPORT_KINDS as readonly string[]).includes(kind)) {
        throw new CliError(`--kind must be one of: ${DRAMA_EXPORT_KINDS.join(', ')}.`, 'invalid_export_kind');
      }
      const body = { kind, ...(opts.episode ? { episode_id: episodeRef(opts.episode) } : {}) };
      const out = await publicApiRequest<{ object: 'drama_export'; kind: string; url: string; file_name: string; bytes: number }>('POST', dramaPath(dramaId, '/export'), { body });
      printResult(out, () => process.stdout.write(`${bold(out.file_name)} ${dim('→')} ${cyan(out.url)}\n`));
    });
}
