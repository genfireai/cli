import { Command } from 'commander';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { createClient, publicApiRequest } from '../client.js';
import { CliError } from '../errors.js';
import { bold, cyan, dim, green, printResult, printTable, yellow } from '../output.js';
import { resolveMediaInput } from '../runHelpers.js';
import { uploadLocalFile } from '../upload.js';

/**
 * Drama Studio — `/v1/dramas` (backend routes/dramaPublicRoutes.ts): a script
 * (or an idea) becomes a series of short video episodes with one cast.
 * `create` starts the free analysis (from a script, an idea or a template:
 * `templates`, `template`, `looks` are the free catalogs); then one job at a
 * time — faces, cast, plan, clips, final, edit, revise, auto, dub — and `get`
 * to follow it. `clip add|clear|upload|remove`, `add-episode`, `add-scene`, `add-cast` and `remove-episode` are free
 * edits. `publication`, `publish`, `review` and `unpublish` put a drama on a
 * public page (a frozen snapshot, after a review of its media); `published`,
 * `react`, `comment`, `report` and `follow` act on anyone's published drama.
 *
 * Paid jobs are QUOTE, THEN CONFIRM: `run` without --yes or --max-credits
 * prints the price and starts nothing (a free job starts at once).
 *
 * `{ hidden: true }`, like `blade`: the backend flag `dramaV1` ships OFF and
 * opens to admins first, so every other account gets 503 `drama_unavailable`.
 * Drop `hidden` when the flag is on for everyone. Every call goes through
 * `publicApiRequest` (the pinned SDK has no Drama methods).
 */

export const DRAMA_JOB_KINDS = ['faces', 'cast', 'plan', 'clips', 'final', 'edit', 'revise', 'auto', 'dub'] as const;
export const DRAMA_EXPORT_KINDS = ['episode', 'season', 'pack'] as const;
/** Video engines, the default first. */
export const DRAMA_ENGINES = ['prime', 'pro', 'fast'] as const;
/** An anime drama's engines: the Drama three plus four more (`genfire drama looks --studio anime` lists them). */
export const ANIME_ENGINES = [...DRAMA_ENGINES, 'kling', 'seedance26', 'seedance26_flash', 'muse'] as const;
/** Takes of each clip one anime clips or auto job may shoot. */
export const MAX_DRAMA_TAKES = 4;
export const DRAMA_FORMATS = ['series', 'film', 'scene'] as const;
/** `drama` (default) or `anime`: an anime drama is drawn, with its own anime settings. */
export const DRAMA_STUDIOS = ['drama', 'anime'] as const;
export const ANIME_TEMPOS = ['auto', 'one_take', 'slow', 'steady', 'fast', 'rapid'] as const;
export const ANIME_GENRES = ['auto', 'fight', 'thriller', 'family', 'romance', 'comedy', 'horror'] as const;
export const ANIME_FPS = [24, 16, 12, 8] as const;

const ENGINE_HELP = 'prime (default: 480p/720p/1080p made directly, 4–44 s clips with sound) | pro (480p drafts + 1080p/4K finals) | fast (cheaper, 480p/720p, no finals). Anime also: kling (3–45 s, 480p draft finished at 1080p) | seedance26 (720p/1080p/4K) | seedance26_flash (720p/1080p) | muse (720p, up to 20 reference pictures)';
const QUALITY_HELP = 'prime: 480p (default) | 720p | 1080p; pro: also 4k (1080p and 4k are finished drafts); fast: 480p | 720p. Lowered to what the engine can make';
const FORMAT_HELP = 'series (default: episodes follow the script\'s breaks) | film (the whole script as one continuous film, up to 240 s; for drama ads) | scene (anime: one continuous clip, up to 44 s)';
const STUDIO_HELP = 'drama (default) | anime (Genime, the anime studio: drawn in an anime style; `genfire drama looks --studio anime` lists the styles, palettes, tempos and genres)';
const ANIME_STYLE_HELP = 'Anime: a style id or label (`genfire drama looks --studio anime`)';
const PALETTE_HELP = 'Anime: a palette id, or none';
const TEMPO_HELP = `Anime: how long shots run: ${ANIME_TEMPOS.join(' | ')} (one_take = one continuous shot)`;
const GENRE_HELP = `Anime: the beat and staging grammar: ${ANIME_GENRES.join(' | ')}`;
const FPS_HELP = `Anime: drawings a second inside a 24 fps film: ${ANIME_FPS.join(' | ')} (12 = on twos)`;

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
  id: string; studio?: string; title: string; status: string; style: string; aspect_ratio: string;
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
    takes: Array<{
      id: string; number: number; resolution: string; status: string; draft: boolean; url: string | null;
      file_check?: { ok: boolean; problem: string | null }; safety_look?: { ok: boolean; note: string | null }; uploaded?: boolean;
    }>;
  }>;
  films?: Array<{ id: string; name: string; status: string; url: string | null; seconds: number; current: boolean; film_run_id: string | null }>;
  dubs?: Array<{ id: string; language: string; status: string; url: string | null; subtitles: boolean; error: string | null; run_id: string | null }>;
}

interface DramaTemplateView {
  object: 'drama_template';
  id: string; category: string; title: string; logline: string; style: string; aspect_ratio: string; format: string;
  seconds: number; product_placement: boolean; preview_url: string | null; poster_url: string | null; brief?: string;
}

interface DramaLookView {
  object: 'drama_look';
  id: string; label: string; blurb: string; family: string; preview_url: string | null;
}

interface AnimeCatalogView {
  object: 'list';
  studio: 'anime';
  data: Array<{ id: string; label: string; blurb: string; medium: string; preview_url: string | null }>;
  palettes: Array<{ id: string; label: string; blurb: string; hexes: string[] }>;
  engines?: Array<{ id: string; label: string; duration_seconds: { min: number; max: number }; resolutions: string[]; max_references: number; start_frame: boolean; end_frame: boolean }>;
  tempos: Array<{ id: string; label: string; hint: string }>;
  genres: Array<{ id: string; label: string; hint: string }>;
  fps: Array<{ fps: number; label: string; hint: string }>;
  formats: Array<{ id: string; label: string; hint: string }>;
}

const dramaPath = (id: string, suffix = '') => `/dramas/${encodeURIComponent(id)}${suffix}`;
const list = (raw: string | undefined): string[] | undefined => {
  const items = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return items.length ? items : undefined;
};
/** "2" → 2 (an episode or clip number); anything else stays an id. */
const episodeRef = (raw: string): string | number => (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw.trim());
const clipRef = episodeRef;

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

/** A JSON array, inline or from a .json file (--cast). */
export async function readJsonArray(raw: string, what: string): Promise<unknown[]> {
  const text = raw.trim().startsWith('[') ? raw : await readFile(raw, 'utf8').catch(() => {
    throw new CliError(`${what} must be a JSON array or the path of a .json file.`, 'invalid_argument');
  });
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new CliError(`${what} is not valid JSON.`, 'invalid_argument'); }
  if (!Array.isArray(parsed)) throw new CliError(`${what} must be a JSON array.`, 'invalid_argument');
  return parsed;
}

export interface DramaJobFlags {
  episode?: string; episodes?: string; cast?: string; looks?: string; clips?: string; redo?: boolean;
  quality?: string; resolution?: string; instruction?: string;
  tighten?: boolean; nameCards?: boolean; subtitles?: boolean; music?: boolean; cleanSound?: boolean;
  targetCast?: string; targetLook?: string; targetClip?: string; language?: string; takes?: string;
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
  const takes = num(opts.takes, '--takes');
  if (takes !== undefined && takes > 1) job.takes = Math.min(MAX_DRAMA_TAKES, Math.round(takes));
  if (opts.resolution) job.resolution = opts.resolution.toLowerCase();
  if (opts.instruction) job.instruction = opts.instruction;
  if (k === 'dub') {
    // A dub names its language; --subtitles burns them in, in that language.
    if (opts.language?.trim()) job.language = opts.language.trim();
    if (opts.subtitles === true) job.subtitles = true;
    return job;
  }
  const options: Record<string, boolean> = {};
  if (opts.tighten !== undefined) options.tighten = opts.tighten;
  if (opts.nameCards !== undefined) options.name_cards = opts.nameCards;
  if (opts.subtitles !== undefined) options.subtitles = opts.subtitles;
  if (opts.music !== undefined) options.music = opts.music;
  if (opts.cleanSound !== undefined) options.clean_sound = opts.cleanSound;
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
  for (const [wire, flag] of [['tighten', 'tighten'], ['name_cards', 'name-cards'], ['subtitles', 'subtitles'], ['music', 'music'], ['clean_sound', 'clean-sound']] as const) {
    if (options[wire] === true) parts.push(`--${flag}`);
    else if (options[wire] === false) parts.push(`--no-${flag}`);
  }
  const target = (job.target ?? {}) as Record<string, unknown>;
  if (target.cast_id) parts.push('--target-cast', shellArg(target.cast_id));
  if (target.look_id) parts.push('--target-look', shellArg(target.look_id));
  if (target.clip_id) parts.push('--episode', shellArg(target.episode_id), '--target-clip', shellArg(target.clip_id));
  if (job.instruction) parts.push('--instruction', shellArg(job.instruction));
  if (job.language) parts.push('--language', shellArg(job.language));
  if (job.subtitles === true) parts.push('--subtitles');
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

/** Series format, drama-ad product and template: flat keys, the same on create and in settings. */
export interface DramaAdFlags {
  format?: string; productImage?: string; productName?: string; productNotes?: string; template?: string;
}

/** The anime settings flags (create and update). */
export interface DramaAnimeFlags {
  palette?: string; tempo?: string; genre?: string; fps?: string;
}

/** `anime` from the flags (style comes from --style on an anime drama), or undefined when none is set. */
export function animeFromFlags(opts: DramaAnimeFlags & { style?: string; language?: string }, withStyle: boolean): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (withStyle && opts.style) out.style = opts.style;
  if (opts.palette) out.palette = opts.palette.trim().toLowerCase() === 'none' ? null : opts.palette.trim();
  if (opts.tempo) out.tempo = opts.tempo.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (opts.genre) out.genre = opts.genre.trim().toLowerCase();
  const fps = num(opts.fps, '--fps');
  if (fps !== undefined) out.fps = fps;
  return Object.keys(out).length ? out : undefined;
}

function adFields(opts: DramaAdFlags): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (opts.format) out.format = opts.format.trim().toLowerCase();
  if (opts.productImage) out.product_image_url = opts.productImage;
  if (opts.productName) out.product_name = opts.productName;
  if (opts.productNotes) out.product_notes = opts.productNotes;
  if (opts.template) out.template_id = opts.template;
  return out;
}

/** --product-image: an https URL as-is; a local file (or a run id) becomes its uploaded URL. */
async function withProductImage<T extends DramaAdFlags>(opts: T): Promise<T> {
  const raw = opts.productImage?.trim();
  if (!raw || /^https?:\/\//i.test(raw)) return opts;
  return { ...opts, productImage: (await resolveMediaInput(await createClient(), raw)).url };
}

export interface DramaUpdateFlags extends DramaAdFlags, DramaAnimeFlags {
  title?: string; style?: string; aspect?: string; engine?: string; quality?: string; glam?: string; ifRefused?: string;
  language?: string; episodeSeconds?: string; chooseFace?: string; useTake?: string; useEdit?: string;
  /** A Video Studio project id; "none" clears the link. */
  project?: string;
}

/** The PATCH body the flags describe, before --patch is merged in (exported for the tests). */
export function updateBodyFromFlags(opts: DramaUpdateFlags): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (opts.title) body.title = opts.title;
  if (opts.project?.trim()) body.project_id = /^(none|null|off)$/i.test(opts.project.trim()) ? null : opts.project.trim();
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
  Object.assign(settings, adFields(opts));
  // On an anime drama the server reads --style as the anime style; the anime flags ride in `anime`.
  const anime = animeFromFlags(opts, false);
  if (anime) settings.anime = anime;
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

export interface DramaCreateFlags extends DramaAdFlags, DramaAnimeFlags {
  idea?: string; scriptUrl?: string; title?: string; style?: string; aspect?: string; engine?: string; quality?: string;
  language?: string; episodes?: string; episodeSeconds?: string; studio?: string; project?: string;
  /** Anime: the opening frame, the closing frame, and reference pictures (comma-separated). */
  startImage?: string; endImage?: string; reference?: string;
}

/** Anime pictures by role from the flags (exported for the tests); undefined when none is given. */
export function referencesFromFlags(opts: Pick<DramaCreateFlags, 'startImage' | 'endImage' | 'reference'>): Array<{ role: string; url: string }> | undefined {
  const out: Array<{ role: string; url: string }> = [];
  if (opts.startImage?.trim()) out.push({ role: 'start', url: opts.startImage.trim() });
  if (opts.endImage?.trim()) out.push({ role: 'end', url: opts.endImage.trim() });
  for (const url of list(opts.reference) ?? []) out.push({ role: 'reference', url });
  return out.length ? out : undefined;
}

/** The anime pictures with local files and run ids uploaded first (https links pass through). */
async function withReferenceImages<T extends DramaCreateFlags>(opts: T): Promise<T> {
  const resolve = async (raw: string | undefined): Promise<string | undefined> => {
    const clean = raw?.trim();
    if (!clean || /^https?:\/\//i.test(clean)) return clean;
    return (await resolveMediaInput(await createClient(), clean)).url;
  };
  const refs = list(opts.reference);
  return {
    ...opts,
    startImage: await resolve(opts.startImage),
    endImage: await resolve(opts.endImage),
    reference: refs ? (await Promise.all(refs.map(resolve))).filter(Boolean).join(',') : opts.reference,
  };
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
  if (opts.project?.trim()) body.project_id = opts.project.trim();
  if (opts.episodes !== undefined) body.episode_count = opts.episodes.trim().toLowerCase() === 'auto' ? 'auto' : num(opts.episodes, '--episodes');
  const seconds = num(opts.episodeSeconds, '--episode-seconds');
  if (seconds !== undefined) body.episode_seconds = seconds;
  const studio = opts.studio?.trim().toLowerCase();
  if (studio) {
    if (!(DRAMA_STUDIOS as readonly string[]).includes(studio)) throw new CliError(`--studio must be one of: ${DRAMA_STUDIOS.join(', ')}.`, 'invalid_argument');
    body.studio = studio;
  }
  const anime = animeFromFlags(opts, false);
  if (anime) body.anime = anime;
  const references = referencesFromFlags(opts);
  if (references) body.references = references;
  return { ...body, ...adFields(opts) };
}

/** `add-cast` flags → the PATCH body's `add_cast` (exported for the tests). */
export function addCastFromFlags(name: string, opts: { kind?: string; description?: string; role?: string }): Record<string, unknown> {
  const clean = name.trim();
  if (!clean) throw new CliError('Give the cast member a name.', 'invalid_argument');
  const kind = opts.kind?.trim().toLowerCase();
  return {
    add_cast: {
      name: clean,
      ...(kind ? { kind } : {}),
      ...(opts.description ? { description: opts.description } : {}),
      ...(opts.role ? { role: opts.role } : {}),
    },
  };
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
  .option('--takes <n>', `clips, auto (anime): shoot 2–${4} takes of each clip in one run, each billed; pick one with update --use-take`)
  .option('--resolution <r>', 'final (pro engine): 1080p (default) | 4k')
  .option('--tighten', 'edit: trim dead air').option('--no-tighten', 'edit: keep the full clips')
  .option('--name-cards', 'edit: name cards').option('--no-name-cards', 'edit: no name cards')
  .option('--subtitles', 'edit: burned-in subtitles').option('--no-subtitles', 'edit: no subtitles')
  .option('--music', 'edit: an instrumental score (billed)').option('--no-music', 'edit: no score')
  .option('--clean-sound', 'edit: remove each clip\'s built-in music, keep the voices').option('--no-clean-sound', 'edit: keep each clip\'s own sound')
  .option('--instruction <text>', 'edit: a change in words; revise: what to change (required)')
  .option('--target-cast <castId>', 'revise: the cast item to redraw')
  .option('--target-look <lookId>', 'revise: with --target-cast, the look to redraw (default: the face)')
  .option('--target-clip <clipId>', 'revise: the clip to rewrite and reshoot (with --episode)')
  .option('--language <code>', 'dub: the language to dub into (en, es, ja, … or a name such as Spanish); --subtitles burns them in')
  .option('--job <json>', 'The whole job as JSON (inline or a .json file); replaces the flags above');

async function jobFrom(kind: string, opts: DramaJobFlags & { job?: string }): Promise<Record<string, unknown>> {
  if (opts.job) {
    const job = await readJsonObject(opts.job, '--job');
    return { ...job, kind: typeof job.kind === 'string' ? job.kind : kind };
  }
  return jobFromFlags(kind, opts);
}

interface StartJobFlags { yes?: boolean; maxCredits?: string; key?: string; wait?: boolean; timeout?: string; quote?: boolean }

/**
 * Quote, then start. Without --yes or --max-credits a paid job prints its
 * price and starts nothing (a free one starts at once); --quote only prices it.
 */
async function startJob(dramaId: string, job: Record<string, unknown>, opts: StartJobFlags, pollMs: number): Promise<void> {
  let maxCredits = num(opts.maxCredits, '--max-credits');
  if (maxCredits === undefined || opts.quote) {
    const q = await publicApiRequest<DramaQuoteView>('POST', dramaPath(dramaId, '/estimate'), { body: { job } });
    if (opts.quote || (q.total > 0 && !opts.yes)) {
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
}

/** PATCH one free edit and print the drama. */
async function patchDrama(dramaId: string, body: Record<string, unknown>, headline: string): Promise<void> {
  const d = await publicApiRequest<DramaView>('PATCH', dramaPath(dramaId), { body });
  printResult(d, () => {
    process.stdout.write(`${green('✓')} ${headline}\n`);
    printDrama(d);
  });
}

/** Removals cannot be undone: they need --yes. */
function requireYes(opts: { yes?: boolean }, what: string): void {
  if (!opts.yes) throw new CliError(`${what} cannot be undone. Re-run with --yes to confirm.`, 'confirmation_required');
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

export const DRAMA_PUBLICATION_TYPES = ['film', 'series', 'carousel'] as const;
export const DRAMA_RELATED_FILTERS = ['all', 'most_liked', 'most_viewed', 'from_author'] as const;
const PUBLICATION_CLEARABLE: Record<string, string> = {
  name: 'name', slug: 'slug', description: 'description', 'social-post-url': 'social_post_url', cover: 'cover', gallery: 'gallery_media',
  authors: 'author_user_ids', tags: 'tags', type: 'type',
};

export interface DramaPublicationFlags {
  name?: string; slug?: string; description?: string; socialPostUrl?: string; cover?: string; gallery?: string; authors?: string; tags?: string;
  type?: string; ongoing?: string; showPrompts?: string; showCanvas?: string; discoverable?: string; clear?: string; settings?: string;
}

function onOff(raw: string | undefined, flag: string): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (['on', 'true', 'yes', '1'].includes(v)) return true;
  if (['off', 'false', 'no', '0'].includes(v)) return false;
  throw new CliError(`${flag} takes on or off.`, 'invalid_argument');
}

/**
 * One of the drama's own pictures or videos, as `<type>:<id>`: `job:<take-id>`,
 * `video:<episode-or-edit-id>`, `media:<picture-version-id | cast-id | poster>`,
 * or just `poster`. Exported for the tests.
 */
export function mediaRefFromFlag(raw: string, flag: string): Record<string, unknown> {
  const v = raw.trim();
  if (v.toLowerCase() === 'poster') return { kind: 'poster' };
  const at = v.indexOf(':');
  const type = at > 0 ? v.slice(0, at).trim().toLowerCase() : '';
  const id = at > 0 ? v.slice(at + 1).trim() : '';
  if (!['job', 'video', 'media'].includes(type) || !id) {
    throw new CliError(`${flag} takes job:<take-id>, video:<episode-or-edit-id>, media:<picture-or-cast-id> or poster.`, 'invalid_argument');
  }
  return { type, id };
}

/** The publication settings the flags describe (exported for the tests): only what was passed; --clear sends null. */
export async function publicationFromFlags(opts: DramaPublicationFlags): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = opts.settings ? await readJsonObject(opts.settings, '--settings') : {};
  if (opts.name !== undefined) out.name = opts.name;
  if (opts.slug !== undefined) out.slug = opts.slug;
  if (opts.description !== undefined) out.description = opts.description;
  if (opts.socialPostUrl !== undefined) out.social_post_url = opts.socialPostUrl;
  if (opts.cover !== undefined) out.cover = mediaRefFromFlag(opts.cover, '--cover');
  if (opts.gallery !== undefined) out.gallery_media = (list(opts.gallery) ?? []).map((r) => mediaRefFromFlag(r, '--gallery'));
  if (opts.authors !== undefined) out.author_user_ids = list(opts.authors) ?? [];
  if (opts.tags !== undefined) out.tags = list(opts.tags) ?? [];
  if (opts.type !== undefined) {
    const type = opts.type.trim().toLowerCase();
    if (!(DRAMA_PUBLICATION_TYPES as readonly string[]).includes(type)) throw new CliError(`--type must be one of: ${DRAMA_PUBLICATION_TYPES.join(', ')}.`, 'invalid_argument');
    out.type = type;
  }
  const ongoing = onOff(opts.ongoing, '--ongoing');
  if (ongoing !== undefined) out.is_ongoing = ongoing;
  const prompts = onOff(opts.showPrompts, '--show-prompts');
  if (prompts !== undefined) out.show_prompts = prompts;
  const canvas = onOff(opts.showCanvas, '--show-canvas');
  if (canvas !== undefined) out.show_canvas = canvas;
  const discoverable = onOff(opts.discoverable, '--discoverable');
  if (discoverable !== undefined) out.is_discoverable = discoverable;
  for (const field of list(opts.clear) ?? []) {
    const key = PUBLICATION_CLEARABLE[field.toLowerCase()];
    if (!key) throw new CliError(`--clear takes any of: ${Object.keys(PUBLICATION_CLEARABLE).join(', ')}.`, 'invalid_argument');
    out[key] = null;
  }
  return out;
}

interface DramaPublicationView {
  object: 'drama_publication';
  project_id: string; publication_id: string | null; state: string | null; snapshot_id: string | null;
  settings: Record<string, unknown> & { name: string | null; slug: string | null };
  public_url: string | null; has_changes_since_publish: boolean;
  review: { status: string; flagged: Array<{ key: string; type: string; url: string; label: string; reason: string }> } | null;
  visibility: { prompts_visible: boolean; canvas_visible: boolean; discoverable: boolean };
  views?: number; likes?: number; comments?: number;
}

function printPublication(p: DramaPublicationView): void {
  const state = p.state ?? 'not published';
  process.stdout.write(`${bold(p.settings.name || p.project_id)}  ${p.state === 'published' ? green(state) : yellow(state)}\n`);
  if (p.public_url) process.stdout.write(`${dim('link')}  ${cyan(p.public_url)}\n`);
  if (p.state === 'published') {
    process.stdout.write(`${dim('shows')}  prompts ${p.visibility.prompts_visible ? 'on' : 'off'} · plan ${p.visibility.canvas_visible ? 'on' : 'off'} · explore ${p.visibility.discoverable ? 'on' : 'off'}\n`);
    process.stdout.write(`${dim('seen')}  ${p.views ?? 0} views · ${p.likes ?? 0} likes · ${p.comments ?? 0} comments\n`);
    if (p.has_changes_since_publish) process.stdout.write(`${yellow('Changed since it was published:')} publish again to show the changes (genfire drama publish ${p.project_id} --yes)\n`);
  }
  if (p.review?.flagged.length) {
    process.stdout.write(`${yellow(`The review flagged ${p.review.flagged.length} item(s):`)}\n`);
    printTable(p.review.flagged.map((f) => ({ item: f.label, type: f.type, reason: f.reason, url: f.url })), ['item', 'type', 'reason', 'url']);
    process.stdout.write(`${dim(`Publish without them: genfire drama review ${p.project_id} confirm   ·   or: genfire drama review ${p.project_id} cancel`)}\n`);
  }
}

const publicationOptions = (cmd: Command) => cmd
  .option('--name <title>', 'The public title (separate from the drama\'s own title)')
  .option('--slug <slug>', 'The link name (kept unless you send a new one)')
  .option('--description <text>', 'Up to 500 characters')
  .option('--social-post-url <url>', 'An https link to a post about it')
  .option('--cover <ref>', 'job:<take-id> | video:<episode-or-edit-id> | media:<picture-or-cast-id> | poster')
  .option('--gallery <refs>', 'The media the page shows first, comma-separated (same form as --cover)')
  .option('--authors <userIds>', 'Co-authors, comma-separated (only members of the drama\'s team are kept)')
  .option('--tags <tags>', 'Comma-separated')
  .option('--type <type>', 'film | series | carousel (default carousel)')
  .option('--ongoing <on|off>', 'More episodes are coming')
  .option('--show-prompts <on|off>', 'Show the prompts behind the pictures and clips (default on)')
  .option('--show-canvas <on|off>', 'Show the plan and let others copy it; off shows the films only (default on)')
  .option('--discoverable <on|off>', 'List it in Explore; off keeps the link working (default on)')
  .option('--clear <fields>', `Clear fields, comma-separated: ${Object.keys(PUBLICATION_CLEARABLE).join(', ')}`)
  .option('--settings <json>', 'Settings as JSON (inline or a .json file); the flags above win');

const publishedPath = (slug: string, suffix = '') => `/dramas/published/${encodeURIComponent(slug.trim())}${suffix}`;

export function registerDramaCommand(program: Command, deps: { pollMs?: number } = {}): void {
  const pollMs = deps.pollMs ?? 5000;
  const drama = program
    .command('drama', { hidden: true })
    .description('Drama Studio: turn a script into a series of short video episodes with one cast');

  drama.command('create [scriptFile]')
    .description('Start a drama from a script file (TXT, MD, Fountain, PDF, DOCX, FDX), --idea or --template. Free: starts the analysis')
    .option('-i, --idea <text>', 'A few lines describing the story (the script is written for you)')
    .option('--script-url <url>', 'An https URL of a script file instead of a local file')
    .option('-t, --title <title>', 'Series title (default: the one the analysis finds)')
    .option('-s, --style <style>', 'A look id (default cinematic; `genfire drama looks` lists them) or free text')
    .option('-a, --aspect <ratio>', '9:16 (default), 16:9, 1:1, 4:3, 3:4, 21:9')
    .option('-e, --engine <engine>', ENGINE_HELP)
    .option('-q, --quality <q>', QUALITY_HELP)
    .option('--format <format>', FORMAT_HELP)
    .option('--studio <studio>', STUDIO_HELP)
    .option('--palette <id>', PALETTE_HELP)
    .option('--tempo <tempo>', TEMPO_HELP)
    .option('--genre <genre>', GENRE_HELP)
    .option('--fps <n>', FPS_HELP)
    .option('--cast <json>', 'Cast to start with, as JSON (inline or a .json file): [{ "name", "kind"?, "description"?, "personality"?, "looks"?, "role"?, "age"? }]. Anime also: "traits" ({ "gender", "age", "body_type", "eye_color", "hair_color", … }), "style", or { "from_drama_id", "cast_id" } to copy one in (genfire drama elements)')
    .option('--start-image <image>', 'Anime: the opening frame of the first clip (https URL, local file or run id)')
    .option('--end-image <image>', 'Anime: the closing frame of the last clip')
    .option('--reference <images>', 'Anime: reference pictures to follow, comma-separated (up to 10 pictures in all)')
    .option('--product-image <url>', 'Drama ads: the product photo (https URL or a local file), used exactly as given')
    .option('--product-name <name>', 'Drama ads: the product\'s name')
    .option('--product-notes <text>', 'Drama ads: what the story should show about the product')
    .option('--template <id>', 'Start from a ready story (genfire drama templates): no script or idea needed')
    .option('--project <id>', 'File the drama\'s clips and films into one of your projects')
    .option('--language <code>', 'Spoken language (en, es, ja, …) or auto (default)')
    .option('--episodes <n>', 'Episode count, 1–30, or auto (default)')
    .option('--episode-seconds <n>', 'Target seconds per episode (default 60; a film may run to 240; an anime scene 4-44)')
    .option('--key <key>', 'Idempotency key (a retry with the same key returns the same drama)')
    .option('-w, --wait', 'Wait for the analysis to finish')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 1800)')
    .action(async (scriptFile: string | undefined, opts: DramaCreateFlags & { key?: string; wait?: boolean; timeout?: string; cast?: string }) => {
      const source: Record<string, unknown> = scriptFile
        ? await readScript(scriptFile)
        : opts.scriptUrl ? { script_url: opts.scriptUrl } : {};
      if (opts.idea) source.idea = opts.idea;
      if (!Object.keys(source).length && !opts.template) {
        throw new CliError('Give a script file, --script-url <url>, --idea "<a few lines about the story>", or --template <id>.', 'missing_source');
      }
      const cast = opts.cast ? await readJsonArray(opts.cast, '--cast') : undefined;
      const body = { ...source, ...createSettingsFromFlags(await withReferenceImages(await withProductImage(opts))), ...(cast ? { cast } : {}) };
      const d = await publicApiRequest<DramaView>('POST', '/dramas', { body, idempotencyKey: opts.key || randomUUID() });
      await finish(d, opts, pollMs, `Created ${bold(d.id)} — analysing the script (free)`);
    });

  drama.command('list')
    .description('List your dramas, newest first')
    .option('-q, --query <text>', 'Title search')
    .option('--studio <studio>', 'Only drama | anime')
    .action(async (opts: { query?: string; studio?: string }) => {
      const q = opts.query?.trim();
      const studio = opts.studio?.trim().toLowerCase();
      const params = [q ? `q=${encodeURIComponent(q)}` : '', studio ? `studio=${encodeURIComponent(studio)}` : ''].filter(Boolean).join('&');
      const rows = await publicApiRequest<{ object: 'list'; data: DramaListRow[] }>('GET', params ? `/dramas?${params}` : '/dramas');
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
        for (const c of ep.clips) {
          const take = c.takes.find((t) => t.id === c.current_take_id);
          if (take?.file_check && !take.file_check.ok) process.stdout.write(`${yellow(`Clip ${c.index}:`)} ${take.file_check.problem ?? 'the file did not match'} ${dim('(left out of the film)')}\n`);
          if (take?.safety_look && !take.safety_look.ok) process.stdout.write(`${yellow(`Clip ${c.index}:`)} ${take.safety_look.note ?? 'held back by the safety look'}\n`);
        }
        if (ep.films?.length) {
          process.stdout.write(`\n${bold('Films')}\n`);
          for (const f of ep.films) process.stdout.write(`  ${f.current ? green('▶') : ' '} ${f.name} ${dim(`${f.id} · ${f.status} · ${f.seconds} s`)}${f.url ? `  ${cyan(f.url)}` : ''}\n`);
        }
        if (ep.dubs?.length) {
          process.stdout.write(`\n${bold('Dubs')}\n`);
          for (const d of ep.dubs) process.stdout.write(`  ${d.language} ${dim(`${d.status}${d.subtitles ? ' · subtitles' : ''}`)}${d.url ? `  ${cyan(d.url)}` : ''}${d.error ? `  ${yellow(d.error)}` : ''}\n`);
        }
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
    .action(async (dramaId: string, kind: string, opts: DramaJobFlags & { job?: string } & StartJobFlags) => {
      await startJob(dramaId, await jobFrom(kind, opts), opts, pollMs);
    });

  drama.command('dub <dramaId> <episode>')
    .description('Dub an episode\'s current film into another language: new voices, the same picture (paid: quotes first)')
    .requiredOption('-l, --language <code>', 'The language to dub into: en, es, pt, fr, de, it, nl, pl, tr, ru, uk, kk, ar, hi, id, vi, th, ja, ko, zh (or a name)')
    .option('--subtitles', 'Burn in subtitles in that language')
    .option('--quote', 'Only price it: start nothing')
    .option('-y, --yes', 'Accept the quoted price and start')
    .option('--max-credits <n>', 'Start only if the dub costs at most this (the API quotes it)')
    .option('--key <key>', 'Idempotency key (a retry with the same key replays instead of starting twice)')
    .option('-w, --wait', 'Wait for the dub to finish')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 1800)')
    .action(async (dramaId: string, episode: string, opts: { language: string; subtitles?: boolean } & StartJobFlags) => {
      const job = jobFromFlags('dub', { episode, language: opts.language, subtitles: opts.subtitles });
      await startJob(dramaId, job, opts, pollMs);
    });

  drama.command('update <dramaId>')
    .description('Free edits: title, settings, the chosen face, take or edit (--patch for cast, looks and clips)')
    .option('-t, --title <title>', 'Rename the series')
    .option('-s, --style <style>', 'A style id or free text')
    .option('-a, --aspect <ratio>', 'Aspect ratio')
    .option('-e, --engine <engine>', 'prime | pro | fast (anime also: kling | seedance26 | seedance26_flash | muse)')
    .option('-q, --quality <q>', QUALITY_HELP)
    .option('--format <format>', 'series | film | scene (anime)')
    .option('--palette <id>', PALETTE_HELP)
    .option('--tempo <tempo>', TEMPO_HELP)
    .option('--genre <genre>', GENRE_HELP)
    .option('--fps <n>', FPS_HELP)
    .option('--product-image <url>', 'Drama ads: the product photo (https URL or a local file)')
    .option('--product-name <name>', 'Drama ads: the product\'s name')
    .option('--product-notes <text>', 'Drama ads: what the story should show about the product')
    .option('--template <id>', 'The drama template the series starts from')
    .option('--glam <level>', 'natural | polished | glam')
    .option('--if-refused <rule>', 'When a clip is refused by a content check: rewrite | retry | skip')
    .option('--language <code>', 'Spoken language code or auto')
    .option('--episode-seconds <n>', 'Target seconds per episode')
    .option('--choose-face <castId=versionId>', 'Pick one of a character\'s face options')
    .option('--use-take <episode:clip:take>', 'The take a clip uses in the film')
    .option('--use-edit <episode:edit>', 'The edit an episode plays and exports')
    .option('--project <id>', 'File the drama\'s clips and films into one of your projects; "none" clears the link')
    .option('--patch <json>', 'More keys as JSON (inline or a .json file): cast, add_look, clip, settings (anime: references), import_cast…')
    .action(async (dramaId: string, opts: DramaUpdateFlags & { patch?: string }) => {
      const body = { ...(opts.patch ? await readJsonObject(opts.patch, '--patch') : {}), ...updateBodyFromFlags(await withProductImage(opts)) };
      if (!Object.keys(body).length) throw new CliError('Nothing to change: pass a flag (see --help) or --patch <json>.', 'nothing_to_change');
      const d = await publicApiRequest<DramaView>('PATCH', dramaPath(dramaId), { body });
      printResult(d, () => {
        process.stdout.write(`${green('✓')} Updated ${bold(d.id)}\n`);
        printDrama(d);
      });
    });

  const clip = drama.command('clip').description('Free clip edits: add a clip by hand, clear its takes, put in your own video, or remove it');

  clip.command('add <dramaId> <episode>')
    .description('Add a clip by hand (shoot it with `genfire drama run <id> clips --episode <n>`)')
    .requiredOption('-p, --prompt <text>', 'What happens, in one or two plain sentences')
    .option('--after <clip>', 'The clip it goes after: its id or number (default: at the end)')
    .option('-t, --title <title>', 'Short title')
    .option('--seconds <n>', 'Length (prime: 4–44; pro and fast: 5–30)')
    .option('--location <castId>', 'The location\'s cast id')
    .option('--cast <ids>', 'Cast ids in the clip, comma-separated')
    .action(async (dramaId: string, episode: string, opts: { prompt: string; after?: string; title?: string; seconds?: string; location?: string; cast?: string }) => {
      const seconds = num(opts.seconds, '--seconds');
      const castIds = list(opts.cast);
      const body = {
        add_clip: {
          episode_id: episodeRef(episode),
          prompt: opts.prompt,
          ...(opts.after ? { after_clip_id: clipRef(opts.after) } : {}),
          ...(opts.title ? { title: opts.title } : {}),
          ...(seconds !== undefined ? { seconds } : {}),
          ...(opts.location ? { location_id: opts.location } : {}),
          ...(castIds ? { cast_ids: castIds } : {}),
        },
      };
      await patchDrama(dramaId, body, `Added a clip to episode ${episode}`);
    });

  clip.command('clear <dramaId> <episode> <clip>')
    .description('Drop a clip\'s takes so the next clips job shoots it again (the clip and its text stay)')
    .action(async (dramaId: string, episode: string, clipArg: string) => {
      await patchDrama(dramaId, { clear_clip: { episode_id: episodeRef(episode), clip_id: clipRef(clipArg) } }, `Cleared clip ${clipArg}`);
    });

  clip.command('upload <dramaId> <episode> <clip> <video>')
    .description('Use your own video as a clip\'s take (an https URL, a local file or a run id; never billed)')
    .action(async (dramaId: string, episode: string, clipArg: string, video: string) => {
      const raw = video.trim();
      const url = /^https:\/\//i.test(raw) ? raw : (await resolveMediaInput(await createClient(), raw)).url;
      await patchDrama(dramaId, { upload_take: { episode_id: episodeRef(episode), clip_id: clipRef(clipArg), video_url: url } }, `Uploaded a take for clip ${clipArg}`);
    });

  clip.command('remove <dramaId> <episode> <clip>')
    .description('Delete a clip (cannot be undone; needs --yes)')
    .option('-y, --yes', 'Confirm the removal')
    .action(async (dramaId: string, episode: string, clipArg: string, opts: { yes?: boolean }) => {
      requireYes(opts, 'Removing a clip');
      await patchDrama(dramaId, { remove_clip: { episode_id: episodeRef(episode), clip_id: clipRef(clipArg) } }, `Removed clip ${clipArg}`);
    });

  drama.command('add-episode <dramaId>')
    .description('Write the next episode from the story so far, with the same cast (free; plan it with `genfire drama run <id> plan`)')
    .action(async (dramaId: string) => {
      await patchDrama(dramaId, { add_episode: true }, 'Added the next episode');
    });

  drama.command('add-scene <dramaId>')
    .description('Grow the drama by one scene that continues the last clip (free). A one-clip scene becomes a film; a full part starts the next one')
    .requiredOption('-p, --prompt <text>', 'What happens next, in one or two plain sentences')
    .option('--seconds <n>', 'Length (fitted to the engine)')
    .option('--after <clip>', 'The clip it follows: its id or number (default: the last clip)')
    .option('--episode <episode>', 'The episode or film part to add it to (default: the last one)')
    .option('--location <castId>', 'The place\'s cast id (default: where the clip before was)')
    .option('--cast <ids>', 'Cast ids in the scene, comma-separated (default: who was in the clip before)')
    .option('-t, --title <title>', 'Short title')
    .option('--cut', 'A cut, not a continuation of the clip before')
    .action(async (dramaId: string, opts: { prompt: string; seconds?: string; after?: string; episode?: string; location?: string; cast?: string; title?: string; cut?: boolean }) => {
      const seconds = num(opts.seconds, '--seconds');
      const castIds = list(opts.cast);
      const body = {
        add_scene: {
          prompt: opts.prompt,
          ...(seconds !== undefined ? { seconds } : {}),
          ...(opts.after ? { after_clip_id: clipRef(opts.after) } : {}),
          ...(opts.episode ? { episode_id: episodeRef(opts.episode) } : {}),
          ...(opts.location ? { location_id: opts.location } : {}),
          ...(castIds ? { cast_ids: castIds } : {}),
          ...(opts.title ? { title: opts.title } : {}),
          ...(opts.cut ? { continues: false } : {}),
        },
      };
      const d = await publicApiRequest<DramaView & { added?: { episode_id: string; clip_id: string; new_episode: boolean; became_film: boolean } }>('PATCH', dramaPath(dramaId), { body });
      printResult(d, () => {
        const a = d.added;
        process.stdout.write(`${green('✓')} Added a scene${a?.new_episode ? ' (it opens a new part)' : ''}${a?.became_film ? ' — the drama is now a film' : ''}\n`);
        if (a) process.stdout.write(`${dim('Shoot it (quote first):')} genfire drama run ${shellArg(d.id)} clips --episode ${shellArg(a.episode_id)} --clips ${shellArg(a.clip_id)}\n`);
        printDrama(d);
      });
    });

  drama.command('add-cast <dramaId> <name>')
    .description('Add a character, location or prop to the cast (free; draw it with a faces or cast job)')
    .option('-k, --kind <kind>', 'character (default) | location | prop')
    .option('-d, --description <text>', 'What it looks like: physical and specific')
    .option('-r, --role <role>', 'Short story role ("Rival", "Hideout")')
    .action(async (dramaId: string, name: string, opts: { kind?: string; description?: string; role?: string }) => {
      await patchDrama(dramaId, addCastFromFlags(name, opts), `Added ${name} to the cast`);
    });

  drama.command('elements')
    .description('The characters, places and props of your anime dramas, to reuse in another one (free)')
    .option('-k, --kind <kind>', 'character | location | prop')
    .option('-q, --query <text>', 'Name search')
    .option('--source <source>', 'cast (default: the cast of your anime dramas) | library (your Elements library) | all')
    .option('--drama <dramaId>', 'With library or all: the drama being worked on; elements in its linked project come first')
    .action(async (opts: { kind?: string; query?: string; source?: string; drama?: string }) => {
      const source = opts.source?.trim().toLowerCase();
      if (source && !['cast', 'library', 'all'].includes(source)) throw new CliError('--source must be one of: cast, library, all.', 'invalid_argument');
      const fromLibrary = source === 'library' || source === 'all';
      const params = [
        opts.kind?.trim() ? `kind=${encodeURIComponent(opts.kind.trim().toLowerCase())}` : '',
        opts.query?.trim() ? `q=${encodeURIComponent(opts.query.trim())}` : '',
        fromLibrary ? `source=${source}` : '',
        fromLibrary && opts.drama?.trim() ? `drama_id=${encodeURIComponent(opts.drama.trim())}` : '',
      ].filter(Boolean).join('&');
      const rows = await publicApiRequest<{ object: 'list'; data: Array<{ source?: string; element_id?: string; in_linked_project?: boolean; drama_id: string; drama_title: string; cast_id: string; kind: string; name: string; thumb_url: string | null }> }>('GET', params ? `/dramas/elements?${params}` : '/dramas/elements');
      printResult(rows, () => {
        if (!rows.data.length) {
          process.stdout.write(`${dim('Nothing yet: characters, places and props appear here once an anime drama has them.')}\n`);
          return;
        }
        if (fromLibrary) {
          printTable(rows.data.map((e) => ({
            from: e.source === 'library' ? 'library' : e.drama_id, id: e.source === 'library' ? (e.element_id ?? '') : e.cast_id, kind: e.kind, name: e.name,
            project: e.in_linked_project ? 'yes' : '', picture: e.thumb_url ?? '',
          })), ['from', 'id', 'kind', 'name', 'project', 'picture']);
          process.stdout.write(`${dim('Bring a library element in: genfire drama import-element <dramaId> <id>')}\n`);
          return;
        }
        printTable(rows.data.map((e) => ({ drama: e.drama_id, title: e.drama_title, cast: e.cast_id, kind: e.kind, name: e.name, picture: e.thumb_url ?? '' })), ['drama', 'title', 'cast', 'kind', 'name', 'picture']);
        process.stdout.write(`${dim('Bring one in: genfire drama import-cast <dramaId> <drama> <cast>')}\n`);
      });
    });

  drama.command('import-cast <dramaId> <fromDramaId> <castId>')
    .description('Anime: copy a character, place or prop (with its pictures) from another of your anime dramas (free)')
    .action(async (dramaId: string, fromDramaId: string, castId: string) => {
      await patchDrama(dramaId, { import_cast: { from_drama_id: fromDramaId, cast_id: castId } }, `Copied ${castId} into the cast`);
    });

  drama.command('import-element <dramaId> <elementId>')
    .description('Anime: bring an element of your Elements library into the cast, with its picture (free)')
    .action(async (dramaId: string, elementId: string) => {
      await patchDrama(dramaId, { import_cast: { element_id: elementId } }, `Brought ${elementId} into the cast`);
    });

  drama.command('remove-episode <dramaId> <episode>')
    .description('Delete an episode with its clips and films (cannot be undone; needs --yes)')
    .option('-y, --yes', 'Confirm the removal')
    .action(async (dramaId: string, episode: string, opts: { yes?: boolean }) => {
      requireYes(opts, 'Removing an episode');
      await patchDrama(dramaId, { remove_episode: { episode_id: episodeRef(episode) } }, `Removed episode ${episode}`);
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

  publicationOptions(drama.command('publication <dramaId>'))
    .description('Read how a drama is (or would be) published; with settings flags, save them without publishing')
    .option('--preview', 'Also build the page as it would publish now (nothing is made public)')
    .action(async (dramaId: string, opts: DramaPublicationFlags & { preview?: boolean }) => {
      const settings = await publicationFromFlags(opts);
      if (opts.preview) {
        const out = await publicApiRequest<{ publication: DramaPublicationView; preview: Record<string, unknown>; snapshot: Record<string, unknown> | null }>('POST', dramaPath(dramaId, '/publication/preview'), { body: Object.keys(settings).length ? { settings } : {} });
        printResult(out, () => {
          printPublication(out.publication);
          process.stdout.write(`${dim(out.snapshot ? 'A page is up; the preview is what publishing again would show.' : 'Not published yet; the preview is what publishing would show.')} ${dim('(--json for the full pages)')}\n`);
        });
        return;
      }
      const p = Object.keys(settings).length
        ? await publicApiRequest<DramaPublicationView>('PATCH', dramaPath(dramaId, '/publication'), { body: { settings } })
        : await publicApiRequest<DramaPublicationView>('GET', dramaPath(dramaId, '/publication'));
      printResult(p, () => printPublication(p));
    });

  publicationOptions(drama.command('publish <dramaId>'))
    .description('Publish a drama as a public page: a review of its media, then a frozen snapshot anyone can open (free; needs --yes)')
    .option('-y, --yes', 'Confirm: this makes the drama public')
    .action(async (dramaId: string, opts: DramaPublicationFlags & { yes?: boolean }) => {
      if (!opts.yes) throw new CliError('Publishing makes this drama public. Re-run with --yes to confirm.', 'confirmation_required');
      const settings = await publicationFromFlags(opts);
      const p = await publicApiRequest<DramaPublicationView>('POST', dramaPath(dramaId, '/publish'), { body: Object.keys(settings).length ? { settings } : {} });
      printResult(p, () => {
        process.stdout.write(p.state === 'published' ? `${green('✓')} Published\n` : `${yellow('Not published yet:')} the review needs your answer\n`);
        printPublication(p);
      });
    });

  drama.command('review <dramaId> <answer>')
    .description('Answer a publication review: confirm (publish with the flagged items hidden) | cancel (drop the review; nothing else changes)')
    .action(async (dramaId: string, answer: string) => {
      const a = answer.trim().toLowerCase();
      if (a !== 'confirm' && a !== 'cancel') throw new CliError('The answer is confirm or cancel.', 'invalid_argument');
      const p = await publicApiRequest<DramaPublicationView>('POST', dramaPath(dramaId, `/publication/review/${a}`), { body: {} });
      printResult(p, () => {
        process.stdout.write(`${green('✓')} ${a === 'confirm' ? 'Published without the flagged items' : 'Review cancelled'}\n`);
        printPublication(p);
      });
    });

  drama.command('unpublish <dramaId>')
    .description('Take the public page down (the drama, its settings and its link name are kept; needs --yes)')
    .option('-y, --yes', 'Confirm')
    .action(async (dramaId: string, opts: { yes?: boolean }) => {
      if (!opts.yes) throw new CliError('Unpublishing takes the public page down. Re-run with --yes to confirm.', 'confirmation_required');
      const p = await publicApiRequest<DramaPublicationView>('POST', dramaPath(dramaId, '/unpublish'), { body: {} });
      printResult(p, () => {
        process.stdout.write(`${green('✓')} Unpublished\n`);
        printPublication(p);
      });
    });

  drama.command('published <slug>')
    .description('Read a published drama as anyone sees it, by its slug or id (--comments or --related for those lists)')
    .option('--comments', 'Its comments instead')
    .option('--sort <sort>', 'With --comments: top (default) | newest')
    .option('--related', 'Other published dramas instead')
    .option('--filter <filter>', `With --related: ${DRAMA_RELATED_FILTERS.join(' | ')}`)
    .action(async (slug: string, opts: { comments?: boolean; sort?: string; related?: boolean; filter?: string }) => {
      if (opts.comments) {
        const sort = opts.sort?.trim().toLowerCase();
        const out = await publicApiRequest<{ total: number; data: Array<{ id: string; text: string; likes: number; author: { name: string; handle: string | null }; replies?: Array<{ id: string; text: string; likes: number; author: { name: string; handle: string | null } }> }> }>('GET', publishedPath(slug, sort ? `/comments?sort=${encodeURIComponent(sort)}` : '/comments'));
        printResult(out, () => {
          if (!out.data.length) { process.stdout.write(`${dim('No comments yet.')}\n`); return; }
          for (const c of out.data) {
            process.stdout.write(`${bold(c.author.handle ? `@${c.author.handle}` : c.author.name)}  ${c.text}  ${dim(`${c.likes} likes · ${c.id}`)}\n`);
            for (const r of c.replies ?? []) process.stdout.write(`    ${bold(r.author.handle ? `@${r.author.handle}` : r.author.name)}  ${r.text}  ${dim(`${r.likes} likes · ${r.id}`)}\n`);
          }
        });
        return;
      }
      if (opts.related) {
        const filter = opts.filter?.trim().toLowerCase();
        const out = await publicApiRequest<{ data: Array<{ slug: string | null; id: string; title: string; views: number; likes: number; author: { name: string; handle: string | null } }> }>('GET', publishedPath(slug, filter ? `/related?filter=${encodeURIComponent(filter)}` : '/related'));
        printResult(out, () => printTable(out.data.map((r) => ({ slug: r.slug ?? r.id, title: r.title, author: r.author.handle ? `@${r.author.handle}` : r.author.name, views: r.views, likes: r.likes })), ['slug', 'title', 'author', 'views', 'likes']));
        return;
      }
      const page = await publicApiRequest<{
        publication: { name: string; description: string | null; public_url: string | null; published_at: string | null };
        authors: Array<{ name: string; handle: string | null }>;
        stats: { studio: string; credits: number; generations: number; models: Array<{ label: string; percent: number }> };
        counts: { views: number; likes: number; comments: number };
      }>('GET', publishedPath(slug));
      printResult(page, () => {
        process.stdout.write(`${bold(page.publication.name)}  ${dim(page.authors.map((a) => (a.handle ? `@${a.handle}` : a.name)).join(', '))}\n`);
        if (page.publication.description) process.stdout.write(`${page.publication.description}\n`);
        if (page.publication.public_url) process.stdout.write(`${cyan(page.publication.public_url)}\n`);
        process.stdout.write(`${page.counts.views} views · ${page.counts.likes} likes · ${page.counts.comments} comments\n`);
        process.stdout.write(`${dim(`Made with ${page.stats.studio}:`)} ${page.stats.credits} credits · ${page.stats.generations} generations${page.stats.models.length ? ` · ${page.stats.models.map((m) => `${m.label} ${m.percent}%`).join(', ')}` : ''}\n`);
      });
    });

  drama.command('react <slug> <reaction>')
    .description('Your reaction on a published drama: like | dislike | none')
    .action(async (slug: string, reaction: string) => {
      const r = reaction.trim().toLowerCase();
      if (!['like', 'dislike', 'none'].includes(r)) throw new CliError('The reaction is like, dislike or none.', 'invalid_argument');
      const out = await publicApiRequest<{ reaction: string | null; likes: number }>('POST', publishedPath(slug, '/reaction'), { body: { reaction: r === 'none' ? null : r } });
      printResult(out, () => process.stdout.write(`${green('✓')} ${out.reaction ?? 'no reaction'} ${dim(`· ${out.likes} likes`)}\n`));
    });

  drama.command('comment <slug> [text]')
    .description('Comment on a published drama, under your name (--reply-to for a reply; --like / --unlike / --delete act on a comment)')
    .option('--reply-to <commentId>', 'The comment this replies to')
    .option('--like <commentId>', 'Like a comment')
    .option('--unlike <commentId>', 'Take your like back')
    .option('--delete <commentId>', 'Delete your comment, or any comment on your own drama (cannot be undone; needs --yes)')
    .option('-y, --yes', 'Confirm a delete')
    .action(async (slug: string, text: string | undefined, opts: { replyTo?: string; like?: string; unlike?: string; delete?: string; yes?: boolean }) => {
      if (opts.delete) {
        requireYes(opts, 'Deleting a comment');
        const out = await publicApiRequest<{ deleted: number; total: number }>('DELETE', publishedPath(slug, `/comments/${encodeURIComponent(opts.delete)}`));
        printResult(out, () => process.stdout.write(`${green('✓')} Deleted ${dim(`· ${out.total} comments left`)}\n`));
        return;
      }
      if (opts.like || opts.unlike) {
        const id = (opts.like || opts.unlike) as string;
        const out = await publicApiRequest<{ liked: boolean; likes: number }>('POST', publishedPath(slug, `/comments/${encodeURIComponent(id)}/like`), { body: { on: Boolean(opts.like) } });
        printResult(out, () => process.stdout.write(`${green('✓')} ${out.liked ? 'Liked' : 'Like removed'} ${dim(`· ${out.likes} likes`)}\n`));
        return;
      }
      if (!text?.trim()) throw new CliError('Give the comment text.', 'invalid_argument');
      const out = await publicApiRequest<{ id: string; total: number }>('POST', publishedPath(slug, '/comments'), { body: { text, ...(opts.replyTo ? { parent_id: opts.replyTo } : {}) } });
      printResult(out, () => process.stdout.write(`${green('✓')} Commented ${dim(`· ${out.id}`)}\n`));
    });

  drama.command('report <slug>')
    .description('Report a published drama to the moderators')
    .option('-r, --reason <reason>', 'A short reason (for example copyright)')
    .option('-d, --details <text>', 'What is wrong, in your words')
    .action(async (slug: string, opts: { reason?: string; details?: string }) => {
      const out = await publicApiRequest<{ reported: boolean }>('POST', publishedPath(slug, '/report'), { body: { ...(opts.reason ? { reason: opts.reason } : {}), ...(opts.details ? { details: opts.details } : {}) } });
      printResult(out, () => process.stdout.write(`${green('✓')} Reported\n`));
    });

  drama.command('follow <slug>')
    .description('Follow the author of a published drama (--off to unfollow)')
    .option('--off', 'Unfollow')
    .action(async (slug: string, opts: { off?: boolean }) => {
      const out = await publicApiRequest<{ following: boolean; followers: number }>('POST', publishedPath(slug, '/follow'), { body: { on: !opts.off } });
      printResult(out, () => process.stdout.write(`${green('✓')} ${out.following ? 'Following' : 'Not following'} ${dim(`· ${out.followers} followers`)}\n`));
    });

  drama.command('templates')
    .description('Ready stories to start a drama from (free)')
    .option('-c, --category <category>', 'micro-drama, cartoon, claymation, cinematic, talking-object, inside-the-body, doll, crochet, singing')
    .action(async (opts: { category?: string }) => {
      const category = opts.category?.trim().toLowerCase();
      const rows = await publicApiRequest<{ object: 'list'; data: DramaTemplateView[] }>('GET', category ? `/dramas/templates?category=${encodeURIComponent(category)}` : '/dramas/templates');
      printResult(rows, () => {
        if (!rows.data.length) {
          process.stdout.write(`${dim('No templates here yet.')}\n`);
          return;
        }
        printTable(rows.data.map((t) => ({
          id: t.id, category: t.category, title: t.title, style: t.style, aspect: t.aspect_ratio, format: t.format,
          seconds: t.seconds, ad: t.product_placement ? 'yes' : '',
        })), ['id', 'category', 'title', 'style', 'aspect', 'format', 'seconds', 'ad']);
        process.stdout.write(`${dim('Start one: genfire drama create --template <id> (an ad template also takes --product-image/--product-name)')}\n`);
      });
    });

  drama.command('template <templateId>')
    .description('Show one template with the story it is written from (free)')
    .action(async (templateId: string) => {
      const t = await publicApiRequest<DramaTemplateView>('GET', `/dramas/templates/${encodeURIComponent(templateId.trim())}`);
      printResult(t, () => {
        process.stdout.write(`${bold(t.title)}  ${dim(t.id)}  ${dim(`${t.category} · ${t.style} · ${t.aspect_ratio} · ${t.format} · ${t.seconds} s${t.product_placement ? ' · drama ad' : ''}`)}\n`);
        if (t.logline) process.stdout.write(`${t.logline}\n`);
        if (t.brief) process.stdout.write(`\n${t.brief}\n`);
        if (t.preview_url) process.stdout.write(`${dim('Preview:')} ${cyan(t.preview_url)}\n`);
        process.stdout.write(`\n${dim(`Start it: genfire drama create --template ${shellArg(t.id)}`)}\n`);
      });
    });

  drama.command('looks')
    .description('The looks a drama can be made in: pass an id as --style (free). --studio anime: the anime styles, palettes, tempos and genres')
    .option('--studio <studio>', 'drama (default) | anime')
    .action(async (opts: { studio?: string }) => {
      if (opts.studio?.trim().toLowerCase() === 'anime') {
        const cat = await publicApiRequest<AnimeCatalogView>('GET', '/dramas/looks?studio=anime');
        printResult(cat, () => {
          printTable(cat.data.map((s) => ({ id: s.id, label: s.label, look: s.blurb })), ['id', 'label', 'look']);
          process.stdout.write(`\n${bold('Palettes')} ${dim('(--palette)')}\n`);
          printTable(cat.palettes.map((p) => ({ id: p.id, label: p.label, colours: p.hexes.join(' ') })), ['id', 'label', 'colours']);
          process.stdout.write(`\n${bold('Tempos')} ${dim('(--tempo)')}: ${cat.tempos.map((t) => t.id).join(', ')}\n`);
          process.stdout.write(`${bold('Genres')} ${dim('(--genre)')}: ${cat.genres.map((g) => g.id).join(', ')}\n`);
          process.stdout.write(`${bold('Frame rates')} ${dim('(--fps)')}: ${cat.fps.map((f) => f.fps).join(', ')}\n`);
          process.stdout.write(`${bold('Formats')} ${dim('(--format)')}: ${cat.formats.map((f) => f.id).join(', ')}\n`);
          if (cat.engines?.length) {
            process.stdout.write(`\n${bold('Engines')} ${dim('(--engine)')}\n`);
            printTable(cat.engines.map((e) => ({
              id: e.id, label: e.label, seconds: `${e.duration_seconds.min}–${e.duration_seconds.max}`, resolutions: e.resolutions.join(' '),
              references: e.max_references, frames: [e.start_frame ? 'start' : '', e.end_frame ? 'end' : ''].filter(Boolean).join('+'),
            })), ['id', 'label', 'seconds', 'resolutions', 'references', 'frames']);
          }
        });
        return;
      }
      const rows = await publicApiRequest<{ object: 'list'; data: DramaLookView[] }>('GET', '/dramas/looks');
      printResult(rows, () => {
        printTable(rows.data.map((l) => ({ id: l.id, label: l.label, family: l.family, look: l.blurb })), ['id', 'label', 'family', 'look']);
      });
    });
}
