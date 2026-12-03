import { Command } from 'commander';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createClient, publicApiRequest } from '../client.js';
import { CliError } from '../errors.js';
import { bold, cyan, dim, green, printResult, printTable, yellow } from '../output.js';
import { uploadLocalFile } from '../upload.js';
import { readJsonObject } from './drama.js';

/**
 * Music Video Studio — `/v1/music-video-projects` (backend
 * routes/musicVideoStudioPublicRoutes.ts): one project per song, made in
 * checkpoints (read → range → treatments → cast & sets → plan → keyframes →
 * shoot → takes → assemble → release). `create` starts the free song read;
 * then one job at a time, and `get` to follow it.
 *
 * Paid jobs (cast, keyframes, shoot, final) are QUOTE, THEN CONFIRM: `run`
 * quotes the job first and starts nothing without --yes or --max-credits at or
 * above the quote. The cap is posted as `max_credits` and the run never
 * charges above it (units that do not fit are skipped, not charged).
 *
 * `{ hidden: true }` like `drama`: the backend flag `musicVideoStudioV1` opens
 * to admins first and every other account gets the app's 404. Drop `hidden`
 * when the flag is on for everyone. The one-shot `genfire music-videos create`
 * stays. Every call goes through `publicApiRequest` (the pinned SDK has no
 * studio methods).
 */

export const MVS_JOB_KINDS = ['read', 'treatments', 'plan', 'cast', 'keyframes', 'shoot', 'final', 'assemble', 'release'] as const;
export const MVS_PAID_JOB_KINDS: ReadonlySet<string> = new Set(['cast', 'keyframes', 'shoot', 'final']);
export const MVS_OUTPUT_KINDS = ['full', 'hook', 'canvas', 'lyric', 'poster'] as const;

interface MvsStep { action: string; billable: boolean; hint: string; job?: Record<string, unknown>; update?: Record<string, unknown>; call?: { method: string; path: string } }

interface MvsView {
  object: 'music_video_project';
  id: string;
  title: string;
  stage: string;
  url: string;
  song: { title: string; duration_sec: number } | null;
  read: { status: string; duration_sec: number; tempo: number | null; key: string | null; sections: number; error: string | null };
  range: { start_sec: number; end_sec: number; seconds: number; hook_id: string | null } | null;
  hooks: Array<{ id: string; label: string; start_sec: number; end_sec: number; first_line: string | null }>;
  settings: Record<string, unknown>;
  direction: { status: string; chosen_treatment_id: string | null; treatments: Array<{ id: string; title: string; logline: string }> };
  cast: Array<{ id: string; name: string; source: string; role: string }>;
  sets: Array<{ id: string; name: string }>;
  plan: { status: string; stale: boolean };
  shots: { total: number; keyframes_ready: number; clips_ready: number; drafts: number; singing: number; failed: number };
  cut: { id: string; url: string | null; seconds: number } | null;
  outputs: Array<{ id: string; kind: string; status: string; url: string | null }>;
  job: { running: boolean; kind: string | null; stage: string | null; done: number; total: number; stop_requested: boolean; error: string | null; skipped: Array<{ label: string; reason: string }> };
  spent_credits: number;
  next_steps: MvsStep[];
  replayed?: boolean;
  warnings?: string[];
}

interface MvsQuoteView {
  object: 'music_video_quote';
  job: Record<string, unknown>;
  lines: Array<{ unit: string; label: string; count: number; seconds: number; total: number }>;
  total: number;
  free: string[];
  skipped: Array<{ label: string; reason: string }>;
  current_credits?: number | null;
  affordable?: boolean | null;
}

interface MvsShotRow {
  id: string; number: number; section: string; start_sec: number; end_sec: number; role: string; sings: boolean; tier: string;
  status: string; keyframe: { status: string; url: string | null }; clip: { status: string; url: string | null; draft: boolean };
}

const mvsPath = (id: string, suffix = '') => `/music-video-projects/${encodeURIComponent(id.trim())}${suffix}`;
const shotPath = (id: string, shot: string, suffix = '') => mvsPath(id, `/shots/${encodeURIComponent(shot.trim())}${suffix}`);
const list = (raw: string | undefined): string[] | undefined => {
  const items = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return items.length ? items : undefined;
};
/** "4" → 4 (a shot number); anything else stays an id. */
const shotRef = (raw: string): string | number => (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw.trim());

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

/** A local file is uploaded and its asset URL used; anything else is sent as given. */
async function urlOrUpload(raw: string): Promise<string> {
  const v = raw.trim();
  if (/^https?:\/\//i.test(v) || !existsSync(v)) return v;
  const upload = await uploadLocalFile(await createClient(), v);
  return upload.asset_url;
}

export interface MvsJobFlags {
  shots?: string; section?: string; redo?: boolean; instruction?: string; resolution?: string;
  cast?: string; sets?: string; outputs?: string; hook?: string; captions?: boolean;
}

/** The `job` body the flags describe (exported for the tests). Only an unknown kind is refused here. */
export function jobFromFlags(kind: string, opts: MvsJobFlags): Record<string, unknown> {
  const k = kind.trim().toLowerCase();
  if (!(MVS_JOB_KINDS as readonly string[]).includes(k)) {
    throw new CliError(`Job kind must be one of: ${MVS_JOB_KINDS.join(', ')}.`, 'invalid_argument');
  }
  const job: Record<string, unknown> = { kind: k };
  const shots = list(opts.shots)?.map(shotRef);
  if (shots) job.shot_ids = shots;
  const section = num(opts.section, '--section');
  if (section !== undefined) job.section_index = section;
  if (opts.redo) job.redo = true;
  if (opts.instruction) job.instruction = opts.instruction;
  if (opts.resolution) job.resolution = opts.resolution.toLowerCase();
  const castIds = list(opts.cast);
  const setIds = list(opts.sets);
  if (castIds) job.cast_ids = castIds;
  if (setIds) job.set_ids = setIds;
  if (opts.captions !== undefined) job.captions = { enabled: opts.captions };
  const outputs = list(opts.outputs);
  if (outputs) {
    job.outputs = outputs.map((o) => {
      const out: Record<string, unknown> = { kind: o.toLowerCase() };
      if (out.kind === 'hook' && opts.hook) out.hook_id = opts.hook;
      return out;
    });
  }
  return job;
}

/** The CLI line that sends a suggested job (exported for the tests). */
export function jobCommand(projectId: string, job: Record<string, unknown>, verb: 'run' | 'estimate' = 'run'): string {
  const parts = ['genfire', 'music-video-studio', verb, shellArg(projectId), shellArg(job.kind)];
  const joined = (v: unknown) => (Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? (x as Record<string, unknown>).kind : x)).map(String).join(',') : String(v));
  if (job.shot_ids) parts.push('--shots', shellArg(joined(job.shot_ids)));
  if (job.section_index !== undefined) parts.push('--section', shellArg(job.section_index));
  if (job.redo) parts.push('--redo');
  if (job.resolution) parts.push('--resolution', shellArg(job.resolution));
  if (job.cast_ids) parts.push('--cast', shellArg(joined(job.cast_ids)));
  if (job.set_ids) parts.push('--sets', shellArg(joined(job.set_ids)));
  if (job.outputs) parts.push('--outputs', shellArg(joined(job.outputs)));
  if (job.instruction) parts.push('--instruction', shellArg(job.instruction));
  return parts.join(' ');
}

/** The CLI line for one `next_steps` entry, or null when it has none (exported for the tests). */
export function stepCommand(projectId: string, step: MvsStep): string | null {
  const id = shellArg(projectId);
  if (step.action === 'wait') return `genfire music-video-studio get ${id} --wait`;
  if (step.action === 'stop') return `genfire music-video-studio stop ${id}`;
  if (step.action === 'export') return `genfire music-video-studio export ${id}`;
  if (step.action === 'set_song') return `genfire music-video-studio update ${id} --song <file-or-url>`;
  if (step.action === 'review_animatic') return `genfire music-video-studio shots ${id}`;
  if (step.job) return jobCommand(projectId, step.job, step.billable ? 'estimate' : 'run');
  if (step.update?.range && typeof step.update.range === 'object') {
    const r = step.update.range as Record<string, unknown>;
    if (r.hook_id) return `genfire music-video-studio update ${id} --range ${shellArg(r.hook_id)}`;
  }
  if (step.update && 'chosen_treatment_id' in step.update) return `genfire music-video-studio update ${id} --treatment <treatment-id>`;
  if (step.action === 'add_cast') return `genfire music-video-studio add-cast ${id} --name <name> --photo <file>`;
  return null;
}

export interface MvsUpdateFlags {
  title?: string; mode?: string; tier?: string; style?: string; customStyle?: string; aspect?: string; density?: string;
  isolateVocals?: boolean; finalResolution?: string; captions?: boolean; range?: string; treatment?: string; brief?: string;
  /** The model for every shot ("auto" = the tier picks per shot). */
  engine?: string;
  /** The clip resolution for every shot ("auto" = each model's default). */
  resolution?: string;
}

/** "auto" / "default" clear (null); anything else is sent lower-cased (the server adapts or ignores it, never a 400). */
function clearableWord(v: string): string | null {
  const w = v.trim().toLowerCase();
  return w === 'auto' || w === 'default' ? null : w;
}

/** The PATCH body the flags describe, before --patch is merged in (exported for the tests). */
export function updateBodyFromFlags(opts: MvsUpdateFlags): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (opts.title) body.title = opts.title;
  const settings: Record<string, unknown> = {};
  if (opts.mode) settings.mode = opts.mode.toLowerCase();
  if (opts.tier) settings.tier = opts.tier.toLowerCase();
  if (opts.style) settings.style = opts.style;
  if (opts.customStyle) settings.custom_style = opts.customStyle;
  if (opts.aspect) settings.aspect_ratio = opts.aspect;
  if (opts.density) settings.density = opts.density.toLowerCase();
  if (opts.isolateVocals !== undefined) settings.isolate_vocals = opts.isolateVocals;
  if (opts.finalResolution) settings.final_resolution = opts.finalResolution.toLowerCase();
  if (opts.engine) settings.engine = clearableWord(opts.engine);
  if (opts.resolution) settings.resolution = clearableWord(opts.resolution);
  if (opts.captions !== undefined) settings.captions = { enabled: opts.captions };
  if (Object.keys(settings).length) body.settings = settings;
  if (opts.range) {
    const r = opts.range.trim();
    const window = /^(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)$/.exec(r);
    body.range = r.toLowerCase() === 'full' ? { full: true } : window ? { start_sec: Number(window[1]), end_sec: Number(window[2]) } : { hook_id: r };
  }
  if (opts.treatment) body.chosen_treatment_id = opts.treatment;
  if (opts.brief) body.brief = opts.brief;
  return body;
}

function printQuote(q: MvsQuoteView): void {
  process.stdout.write(`${bold(`${q.total} credits`)}\n`);
  for (const line of q.lines) {
    const seconds = line.seconds ? dim(` · ${line.seconds} s`) : '';
    process.stdout.write(`  ${line.label.padEnd(30)} ${String(line.count).padStart(3)}${seconds}  ${line.total}\n`);
  }
  for (const f of q.free) process.stdout.write(`  ${dim(`${f} (free)`)}\n`);
  for (const s of q.skipped ?? []) process.stdout.write(`  ${dim(`skipped: ${s.label} — ${s.reason} (not charged)`)}\n`);
  if (q.current_credits !== undefined && q.current_credits !== null) {
    process.stdout.write(`${dim(`Balance: ${q.current_credits}${q.affordable === false ? ' — not enough for this job' : ''}`)}\n`);
  }
}

function printJob(p: MvsView): void {
  if (p.read.status === 'working') process.stdout.write(`${yellow('Reading the song')}\n`);
  const j = p.job;
  if (j.running) {
    process.stdout.write(`${yellow('Running')} ${j.kind ?? ''}${j.stage ? dim(` · ${j.stage}`) : ''} ${dim(`${j.done}/${j.total}`)}${j.stop_requested ? dim(' · stopping') : ''}\n`);
  }
  if (j.error) process.stdout.write(`${yellow('Last job:')} ${j.error}\n`);
  for (const s of j.skipped ?? []) process.stdout.write(`${dim('Skipped:')} ${s.label} ${dim(`— ${s.reason}`)}\n`);
}

function printProject(p: MvsView): void {
  process.stdout.write(`${bold(p.title || p.id)}  ${dim(p.id)}  ${p.stage}  ${dim(`${p.spent_credits} credits spent`)}\n`);
  process.stdout.write(`${dim('Open:')} ${cyan(p.url)}\n`);
  for (const w of p.warnings ?? []) process.stdout.write(`${yellow('Note:')} ${w}\n`);
  if (p.song) {
    const r = p.read;
    process.stdout.write(`${dim('Song:')} ${p.song.title} ${dim(`· ${r.status}${r.tempo ? ` · ${r.tempo} bpm` : ''}${r.key ? ` · ${r.key}` : ''} · ${r.sections} sections`)}\n`);
  }
  if (p.read.error) process.stdout.write(`${yellow('Read:')} ${p.read.error}\n`);
  if (p.range) process.stdout.write(`${dim('Range:')} ${p.range.start_sec}–${p.range.end_sec} s ${dim(`(${p.range.seconds} s)`)}\n`);
  if (p.hooks.length && !p.range) {
    process.stdout.write(`${dim('Hooks:')} ${p.hooks.map((h) => `${h.id} ${h.start_sec}–${h.end_sec} s`).join(' · ')}\n`);
  }
  printJob(p);
  if (p.direction.treatments.length) {
    process.stdout.write(`\n${bold('Treatments')}\n`);
    for (const t of p.direction.treatments) {
      process.stdout.write(`  ${t.id === p.direction.chosen_treatment_id ? green('●') : dim('○')} ${t.title} ${dim(t.id)}\n    ${dim(t.logline)}\n`);
    }
  }
  if (p.cast.length || p.sets.length) {
    process.stdout.write(`\n${bold('Cast & sets')}\n`);
    for (const c of p.cast) process.stdout.write(`  ${c.name} ${dim(`${c.id} · ${c.role} · ${c.source}`)}\n`);
    for (const s of p.sets) process.stdout.write(`  ${s.name} ${dim(`${s.id} · set`)}\n`);
  }
  if (p.shots.total) {
    const s = p.shots;
    process.stdout.write(`\n${bold('Shots')} ${s.total} ${dim(`· keyframes ${s.keyframes_ready} · clips ${s.clips_ready}${s.drafts ? ` · drafts ${s.drafts}` : ''} · singing ${s.singing}${s.failed ? ` · failed ${s.failed}` : ''}${p.plan.stale ? ' · plan is stale' : ''}`)}\n`);
  }
  if (p.cut?.url) process.stdout.write(`\n${bold('Cut')} ${cyan(p.cut.url)} ${dim(`${p.cut.seconds} s`)}\n`);
  for (const o of p.outputs) process.stdout.write(`  ${o.kind.padEnd(7)} ${o.status}${o.url ? ` ${cyan(o.url)}` : ''}\n`);
  if (p.next_steps.length) {
    process.stdout.write(`\n${bold('Next')}\n`);
    for (const step of p.next_steps) {
      const cmd = stepCommand(p.id, step);
      process.stdout.write(`  ${step.action}${step.billable ? yellow(' (paid: quote first)') : dim(' (free)')}${cmd ? `  ${dim(cmd)}` : ''}\n`);
    }
  }
}

const isSettled = (p: MvsView) => p.read.status !== 'working' && !p.job.running;

async function waitForProject(projectId: string, timeoutSec: number, intervalMs: number): Promise<MvsView> {
  const deadline = Date.now() + timeoutSec * 1000;
  let last = '';
  let p = await publicApiRequest<MvsView>('GET', mvsPath(projectId));
  while (!isSettled(p) && Date.now() + intervalMs <= deadline) {
    const stage = p.job.running ? `${p.job.stage ?? p.job.kind} ${p.job.done}/${p.job.total}` : 'reading the song';
    if (stage !== last) { last = stage; process.stderr.write(`${dim(`  · ${stage}`)}\n`); }
    await new Promise((r) => setTimeout(r, intervalMs));
    p = await publicApiRequest<MvsView>('GET', mvsPath(projectId));
  }
  return p;
}

async function finish(p: MvsView, opts: { wait?: boolean; timeout?: string }, pollMs: number, headline: string): Promise<void> {
  if (opts.wait) {
    const done = await waitForProject(p.id, num(opts.timeout, '--timeout') ?? 1800, pollMs);
    printResult(done, () => {
      if (!isSettled(done)) process.stdout.write(`${yellow('Still running')} ${dim(`— check again: genfire music-video-studio get ${p.id} --wait`)}\n`);
      printProject(done);
    });
    return;
  }
  printResult(p, () => {
    process.stdout.write(`${green('✓')} ${headline}\n`);
    printProject(p);
    process.stdout.write(`\n${dim(`Follow it: genfire music-video-studio get ${p.id} --wait`)}\n`);
  });
}

const jobOptions = (cmd: Command) => cmd
  .option('--shots <list>', 'keyframes, shoot, final: only these shots, comma-separated ids or numbers')
  .option('--section <n>', 'keyframes, shoot: only the shots of this song section (index from `song`)')
  .option('--redo', 'Redo units already done (a paid redo bills again, as a new take)')
  .option('--instruction <text>', 'keyframes: edit the chosen frame in words, as a new take')
  .option('--resolution <r>', 'final: 1080p | 4k (default: the project setting)')
  .option('--cast <ids>', 'cast: only these cast ids, comma-separated')
  .option('--sets <ids>', 'cast: only these set ids, comma-separated')
  .option('--captions', 'assemble: burn lyric captions').option('--no-captions', 'assemble: no captions')
  .option('--outputs <kinds>', `release: comma-separated ${MVS_OUTPUT_KINDS.join(', ')}`)
  .option('--hook <hookId>', 'release: the hook window for the hook output (default: the best one)')
  .option('--job <json>', 'The whole job as JSON (inline or a .json file); replaces the flags above');

/**
 * The job from --job (the kind trimmed and lowercased, as the server reads it,
 * so `{"kind":"Shoot"}` still goes through the paid quote gate) or the flags.
 * Exported for the tests.
 */
export async function jobFrom(kind: string, opts: MvsJobFlags & { job?: string }): Promise<Record<string, unknown>> {
  if (opts.job) {
    const job = await readJsonObject(opts.job, '--job');
    const raw = typeof job.kind === 'string' ? job.kind : kind;
    return { ...job, kind: String(raw).trim().toLowerCase() };
  }
  return jobFromFlags(kind, opts);
}

/** The song body from a local file (uploaded), an https URL or a run id. */
async function songBody(song: string | undefined, runId: string | undefined): Promise<Record<string, unknown>> {
  if (runId) return { run_id: runId.trim() };
  if (!song) return {};
  const v = song.trim();
  if (!/^https?:\/\//i.test(v) && !existsSync(v)) throw new CliError(`Song file not found: ${v}`, 'file_not_found');
  return { url: await urlOrUpload(v) };
}

export function registerMusicVideoStudioCommand(program: Command, deps: { pollMs?: number } = {}): void {
  const pollMs = deps.pollMs ?? 5000;
  const mvs = program
    .command('music-video-studio', { hidden: true })
    .alias('mvs')
    .description('Music Video Studio: direct a music video for one song, checkpoint by checkpoint');

  mvs.command('create [song]')
    .description('Start a project from a song file or https URL (or --run-id). Free: starts the song read')
    .option('--run-id <id>', 'A finished music run whose audio becomes the song')
    .option('-t, --title <title>', 'Project title (default: the song title)')
    .option('-m, --mode <mode>', 'mix (default) | performance | story | visualizer | lyric')
    .option('--tier <tier>', 'economy | standard (default) | cinematic')
    .option('--engine <id>', 'One model for every shot: seedance25 | seedance25_flash | kling4_flash | h3_turbo | h3_lipsync | auto (default: the tier picks)')
    .option('--resolution <r>', 'Clip resolution: 480p | 720p | 768p | 1080p | auto (each model renders the nearest it supports)')
    .option('-s, --style <style>', 'A style id (see `catalogs`)')
    .option('-a, --aspect <ratio>', '16:9 (default) | 9:16 | 1:1')
    .option('--lyrics <text>', 'The lyric sheet, if you have it')
    .option('--key <key>', 'Idempotency key (a retry with the same key returns the same project)')
    .option('-w, --wait', 'Wait for the song read to finish')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 1800)')
    .action(async (song: string | undefined, opts: { runId?: string; title?: string; mode?: string; tier?: string; engine?: string; resolution?: string; style?: string; aspect?: string; lyrics?: string; key?: string; wait?: boolean; timeout?: string }) => {
      const source = await songBody(song, opts.runId);
      if (!Object.keys(source).length) throw new CliError('Give a song file, an https URL, or --run-id <finished music run>.', 'missing_song');
      const body: Record<string, unknown> = { ...(source.url ? { song_url: source.url } : source) };
      for (const [k, v] of [['title', opts.title], ['mode', opts.mode], ['tier', opts.tier], ['style', opts.style], ['aspect_ratio', opts.aspect], ['lyrics', opts.lyrics]] as const) {
        if (v) body[k] = v;
      }
      if (opts.engine) body.engine = clearableWord(opts.engine);
      if (opts.resolution) body.resolution = clearableWord(opts.resolution);
      const p = await publicApiRequest<MvsView>('POST', '/music-video-projects', { body, idempotencyKey: opts.key || randomUUID() });
      await finish(p, opts, pollMs, `Created ${bold(p.id)} — reading the song (free)`);
    });

  mvs.command('list')
    .description('List your music video projects, most recent first')
    .action(async () => {
      const rows = await publicApiRequest<{ object: 'list'; data: Array<Record<string, any>> }>('GET', '/music-video-projects');
      printResult(rows, () => {
        if (!rows.data.length) {
          process.stdout.write(`${dim('No projects yet. Start one: genfire music-video-studio create song.mp3')}\n`);
          return;
        }
        printTable(rows.data.map((r) => ({
          id: r.id, title: r.title, stage: r.stage, mode: r.mode, aspect: r.aspect_ratio,
          shots: `${r.clips_ready}/${r.shot_count}`, busy: r.busy ? 'yes' : '', updated: String(r.updated_at ?? '').slice(0, 16).replace('T', ' '),
        })), ['id', 'title', 'stage', 'mode', 'aspect', 'shots', 'busy', 'updated']);
      });
    });

  mvs.command('get <projectId>')
    .description('Show a project: song, direction, shots, cut, running job and what to do next')
    .option('-w, --wait', 'Wait until the song read or the running job finishes')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 1800)')
    .action(async (projectId: string, opts: { wait?: boolean; timeout?: string }) => {
      const p = opts.wait
        ? await waitForProject(projectId, num(opts.timeout, '--timeout') ?? 1800, pollMs)
        : await publicApiRequest<MvsView>('GET', mvsPath(projectId));
      printResult(p, () => printProject(p));
    });

  mvs.command('song <projectId>')
    .description('The song map: sections with their lyrics and times, and the hook windows')
    .action(async (projectId: string) => {
      const s = await publicApiRequest<Record<string, any>>('GET', mvsPath(projectId, '/song'));
      printResult(s, () => {
        process.stdout.write(`${bold(s.title ?? projectId)} ${dim(`${s.status} · ${s.duration_sec} s${s.tempo ? ` · ${s.tempo} bpm` : ''}`)}\n`);
        printTable((s.sections ?? []).map((x: Record<string, any>, i: number) => ({
          '#': x.index ?? i, section: x.label ?? x.kind, start: x.start_sec, end: x.end_sec, lyric: String(x.lyric ?? x.lyrics ?? '').slice(0, 60),
        })), ['#', 'section', 'start', 'end', 'lyric']);
        for (const h of s.hooks ?? []) process.stdout.write(`${dim('hook')} ${h.id} ${h.start_sec}–${h.end_sec} s ${dim(h.first_line ?? '')}\n`);
      });
    });

  mvs.command('catalogs')
    .description('Modes, tiers, styles, caption presets, release outputs, limits and unit prices')
    .action(async () => {
      const c = await publicApiRequest<Record<string, unknown>>('GET', '/music-video-projects/catalogs');
      printResult(c, () => process.stdout.write(`${JSON.stringify(c, null, 2)}\n`));
    });

  mvs.command('shots <projectId>')
    .description('The shot list (the animatic): number, section, times, role, singing, keyframe and clip')
    .option('--section <n>', 'Only this song section')
    .action(async (projectId: string, opts: { section?: string }) => {
      const section = num(opts.section, '--section');
      const res = await publicApiRequest<{ data: MvsShotRow[] }>('GET', mvsPath(projectId, `/shots${section !== undefined ? `?section_index=${section}` : ''}`));
      printResult(res, () => printTable(res.data.map((s) => ({
        '#': s.number, id: s.id, section: s.section, time: `${s.start_sec}–${s.end_sec}`, role: s.role, sings: s.sings ? 'yes' : '',
        tier: s.tier, keyframe: s.keyframe.url ?? s.keyframe.status, clip: s.clip.url ? `${s.clip.draft ? 'draft ' : ''}${s.clip.url}` : s.clip.status,
      })), ['#', 'id', 'section', 'time', 'role', 'sings', 'tier', 'keyframe', 'clip']));
    });

  mvs.command('shot <projectId> <shot>')
    .description('One shot (id or number) with its prompt and every take')
    .action(async (projectId: string, shot: string) => {
      const s = await publicApiRequest<Record<string, unknown>>('GET', shotPath(projectId, shot));
      printResult(s, () => process.stdout.write(`${JSON.stringify(s, null, 2)}\n`));
    });

  jobOptions(
    mvs.command('estimate <projectId> <kind>')
      .description(`Price a job without starting it (free). Kinds: ${MVS_JOB_KINDS.join(', ')}`),
  ).action(async (projectId: string, kind: string, opts: MvsJobFlags & { job?: string }) => {
    const job = await jobFrom(kind, opts);
    const q = await publicApiRequest<MvsQuoteView>('POST', mvsPath(projectId, '/quote'), { body: { job } });
    printResult(q, () => {
      printQuote(q);
      process.stdout.write(`${dim(`Start it: ${jobCommand(projectId, job)} --yes`)}\n`);
    });
  });

  jobOptions(
    mvs.command('run <projectId> <kind>')
      .description(`Start a job (paid jobs quote first). Kinds: ${MVS_JOB_KINDS.join(', ')}`),
  )
    .option('-y, --yes', 'Accept the quoted price and start (capped at that price)')
    .option('--max-credits <n>', 'Start only if the quote is at most this; the run never charges above it')
    .option('--key <key>', 'Idempotency key (a retry with the same key replays instead of starting twice)')
    .option('-w, --wait', 'Wait for the job to finish')
    .option('--timeout <seconds>', 'With --wait: give up waiting after this long (default 1800)')
    .action(async (projectId: string, kind: string, opts: MvsJobFlags & { job?: string; yes?: boolean; maxCredits?: string; key?: string; wait?: boolean; timeout?: string }) => {
      const job = await jobFrom(kind, opts);
      let maxCredits = num(opts.maxCredits, '--max-credits');
      if (MVS_PAID_JOB_KINDS.has(String(job.kind))) {
        const q = await publicApiRequest<MvsQuoteView>('POST', mvsPath(projectId, '/quote'), { body: { job } });
        const confirmed = maxCredits !== undefined ? q.total <= maxCredits : Boolean(opts.yes);
        if (q.total > 0 && !confirmed) {
          printResult({ status: 'not_started', quote: q, ...(maxCredits !== undefined ? { max_credits: maxCredits } : {}) }, () => {
            printQuote(q);
            process.stdout.write(maxCredits !== undefined
              ? `${yellow('Nothing started:')} this job costs ${q.total}, above --max-credits ${maxCredits}.\n`
              : `${yellow('Nothing started.')} Re-run with --yes (or --max-credits ${q.total}) to start: ${jobCommand(projectId, job)} --yes\n`);
          });
          // Nothing started: a non-zero exit, as a run that did not complete (runs / exports).
          process.exitCode = 1;
          return;
        }
        // Capped at the price just quoted when the user accepted it with --yes.
        if (maxCredits === undefined) maxCredits = q.total;
      }
      const p = await publicApiRequest<MvsView>('POST', mvsPath(projectId, '/jobs'), {
        body: { job, ...(maxCredits !== undefined ? { max_credits: maxCredits } : {}) },
        idempotencyKey: opts.key || randomUUID(),
      });
      await finish(p, opts, pollMs, p.replayed ? `Already started under this key — ${bold(p.id)}` : `Started ${bold(String(job.kind))} on ${bold(p.id)}`);
    });

  mvs.command('update <projectId>')
    .description('Free edits: song, title, settings, range, treatment, brief, cut (--patch for anything else)')
    .option('--song <fileOrUrl>', 'Replace the song (resets the read, plan and shots; refused once paid takes exist)')
    .option('--run-id <id>', 'Replace the song with a finished music run')
    .option('-t, --title <title>', 'Rename the project')
    .option('-m, --mode <mode>', 'mix | performance | story | visualizer | lyric')
    .option('--tier <tier>', 'economy | standard | cinematic')
    .option('-s, --style <style>', 'A style id')
    .option('--custom-style <text>', 'A free-text look instead of a style')
    .option('-a, --aspect <ratio>', '16:9 | 9:16 | 1:1')
    .option('--density <d>', 'low | medium | high')
    .option('--isolate-vocals', 'Separate the vocal for lip-sync').option('--no-isolate-vocals', 'Lip-sync on the full mix')
    .option('--final-resolution <r>', '1080p | 4k (what cinematic drafts are finished at)')
    .option('--engine <id>', 'One model for every shot: seedance25 | seedance25_flash | kling4_flash | h3_turbo | h3_lipsync | auto (the tier picks)')
    .option('--resolution <r>', 'Clip resolution for every shot: 480p | 720p | 768p | 1080p | auto (each model renders the nearest it supports)')
    .option('--captions', 'Lyric captions on the cut').option('--no-captions', 'No captions')
    .option('--range <range>', 'full | a hook id | <start>-<end> in seconds')
    .option('--treatment <id>', 'Choose a treatment')
    .option('--brief <text>', 'Your own direction')
    .option('--use-cut <cutId>', 'The cut the release pack renders from')
    .option('--remove-cast <castId>', 'Remove a cast member')
    .option('--remove-set <setId>', 'Remove a set')
    .option('--remove-output <outputId>', 'Remove a release output')
    .option('--patch <json>', 'More PATCH keys as JSON (inline or a .json file)')
    .action(async (projectId: string, opts: MvsUpdateFlags & { song?: string; runId?: string; useCut?: string; removeCast?: string; removeSet?: string; removeOutput?: string; patch?: string }) => {
      const body = { ...(opts.patch ? await readJsonObject(opts.patch, '--patch') : {}), ...updateBodyFromFlags(opts) };
      const song = await songBody(opts.song, opts.runId);
      const calls: Array<() => Promise<MvsView>> = [];
      if (Object.keys(song).length) calls.push(() => publicApiRequest<MvsView>('POST', mvsPath(projectId, '/song'), { body: song }));
      if (Object.keys(body).length) calls.push(() => publicApiRequest<MvsView>('PATCH', mvsPath(projectId), { body }));
      if (opts.useCut) calls.push(() => publicApiRequest<MvsView>('POST', mvsPath(projectId, '/cuts/select'), { body: { cut_id: opts.useCut } }));
      if (opts.removeCast) calls.push(() => publicApiRequest<MvsView>('DELETE', mvsPath(projectId, `/cast/${encodeURIComponent(opts.removeCast!)}`)));
      if (opts.removeSet) calls.push(() => publicApiRequest<MvsView>('DELETE', mvsPath(projectId, `/sets/${encodeURIComponent(opts.removeSet!)}`)));
      if (opts.removeOutput) calls.push(() => publicApiRequest<MvsView>('DELETE', mvsPath(projectId, `/outputs/${encodeURIComponent(opts.removeOutput!)}`)));
      if (!calls.length) throw new CliError('Nothing to change: pass a flag (see --help) or --patch <json>.', 'nothing_to_change');
      let p!: MvsView;
      for (const call of calls) p = await call();
      printResult(p, () => {
        process.stdout.write(`${green('✓')} Updated ${bold(p.id)}\n`);
        printProject(p);
      });
    });

  mvs.command('add-cast <projectId>')
    .description('Add a cast member (free; a generated portrait is drawn by a paid `cast` job)')
    .requiredOption('-n, --name <name>', 'The name shots use')
    .option('--source <source>', 'photos | influencer | element | generated | masked (default: photos with --photo, else generated)')
    .option('--photo <fileOrUrl...>', 'Up to 4 photos of the artist (local files are uploaded)')
    .option('--influencer <id>', 'An influencer id')
    .option('--element <id>', 'An element id')
    .option('--role <role>', 'artist (default) | character')
    .option('-d, --description <text>', 'What they look like or wear')
    .action(async (projectId: string, opts: { name: string; source?: string; photo?: string[]; influencer?: string; element?: string; role?: string; description?: string }) => {
      const photos = opts.photo?.length ? await Promise.all(opts.photo.slice(0, 4).map(urlOrUpload)) : undefined;
      const source = opts.source ?? (photos ? 'photos' : opts.influencer ? 'influencer' : opts.element ? 'element' : 'generated');
      const body: Record<string, unknown> = { name: opts.name, source };
      if (photos) body.photo_urls = photos;
      if (opts.influencer) body.influencer_id = opts.influencer;
      if (opts.element) body.element_id = opts.element;
      if (opts.role) body.role = opts.role;
      if (opts.description) body.description = opts.description;
      const p = await publicApiRequest<MvsView>('POST', mvsPath(projectId, '/cast'), { body });
      printResult(p, () => { process.stdout.write(`${green('✓')} Added ${bold(opts.name)}\n`); printProject(p); });
    });

  mvs.command('add-set <projectId>')
    .description('Add a set (free; a set with no picture gets one from a paid `cast` job)')
    .requiredOption('-n, --name <name>', 'The set name')
    .option('-d, --description <text>', 'What the place looks like')
    .option('--ref <fileOrUrl...>', 'Up to 3 pictures of the place (local files are uploaded)')
    .action(async (projectId: string, opts: { name: string; description?: string; ref?: string[] }) => {
      const refs = opts.ref?.length ? await Promise.all(opts.ref.slice(0, 3).map(urlOrUpload)) : undefined;
      const body: Record<string, unknown> = { name: opts.name, ...(opts.description ? { description: opts.description } : {}), ...(refs ? { ref_urls: refs } : {}) };
      const p = await publicApiRequest<MvsView>('POST', mvsPath(projectId, '/sets'), { body });
      printResult(p, () => { process.stdout.write(`${green('✓')} Added set ${bold(opts.name)}\n`); printProject(p); });
    });

  mvs.command('edit-shot <projectId> <shot>')
    .description('Edit one shot (id or number). Free: redraw or reshoot it to see the change')
    .option('--prompt <text>', 'What is in the frame')
    .option('--motion <text>', 'Camera move and action')
    .option('--role <role>', 'performance | story | broll | visual')
    .option('--lip-sync', 'Sing this shot on camera').option('--no-lip-sync', 'Do not lip-sync this shot')
    .option('--tier <tier>', 'economy | standard | cinematic | project (back to the project tier)')
    .option('--cast <ids>', 'Cast ids in the shot, comma-separated')
    .option('--set <setId>', 'The set (none to clear)')
    .option('--engine <id>', 'Pin the video engine: seedance25 | seedance25_flash | kling4_flash | h3_turbo | h3_lipsync | auto (the tier picks)')
    .option('--camera <id>', 'Camera preset: static | push_in | pull_back | orbit_360 | arc_left | handheld | steadicam | tracking | crane_up | crane_down | truck_left | truck_right | tilt_up | whip_pan | low_angle_rise | top_down | none')
    .option('--motion-style <id>', 'slow_motion | speed_ramp | energetic | natural')
    .option('--resolution <r>', 'Clip resolution for this shot: 480p | 720p | 768p | 1080p | auto (the project\'s)')
    .action(async (projectId: string, shot: string, opts: { prompt?: string; motion?: string; role?: string; lipSync?: boolean; tier?: string; cast?: string; set?: string; engine?: string; camera?: string; motionStyle?: string; resolution?: string }) => {
      const body: Record<string, unknown> = {};
      if (opts.prompt) body.prompt = opts.prompt;
      if (opts.motion) body.motion = opts.motion;
      if (opts.role) body.role = opts.role;
      if (opts.lipSync !== undefined) body.lip_sync = opts.lipSync;
      if (opts.tier) body.tier = opts.tier.toLowerCase() === 'project' ? null : opts.tier.toLowerCase();
      const cast = list(opts.cast);
      if (cast) body.cast_ids = cast;
      if (opts.set) body.set_id = opts.set.toLowerCase() === 'none' ? null : opts.set;
      // The clear words become an explicit null; an unknown id is passed on and ignored by the server (never a 400).
      const clearable = (v: string, clear: string) => (v.trim().toLowerCase() === clear ? null : v.trim().toLowerCase());
      if (opts.engine) body.engine = clearable(opts.engine, 'auto');
      if (opts.camera) body.camera = clearable(opts.camera, 'none');
      if (opts.motionStyle) body.motion_style = clearable(opts.motionStyle, 'natural');
      if (opts.resolution) body.resolution = clearableWord(opts.resolution);
      if (!Object.keys(body).length) throw new CliError('Nothing to change: pass a flag (see --help).', 'nothing_to_change');
      const res = await publicApiRequest<Record<string, unknown>>('PATCH', shotPath(projectId, shot), { body });
      printResult(res, () => process.stdout.write(`${green('✓')} Shot ${shot} updated\n`));
    });

  mvs.command('shot-ops <projectId> <ops>')
    .description('Storyboard edits as JSON (inline or a .json file): split, merge, delete, reorder, retime, reuse, and set (tier / engine / resolution / camera / motion_style / lip_sync on many shots): { "ops": [{ "op": "split", "shot_id": 4, "at_sec": 31.2 }, { "op": "set", "shot_ids": [2, 3], "engine": "kling4_flash" }, …] }')
    .action(async (projectId: string, raw: string) => {
      const body = await readJsonObject(raw, '<ops>');
      const res = await publicApiRequest<MvsView & { skipped_ops?: Array<{ index: number; reason: string }> }>('POST', mvsPath(projectId, '/shots/ops'), { body });
      printResult(res, () => {
        process.stdout.write(`${green('✓')} Storyboard updated\n`);
        for (const s of res.skipped_ops ?? []) process.stdout.write(`${dim('Skipped op')} ${s.index}: ${s.reason}\n`);
      });
    });

  mvs.command('pick <projectId> <shot>')
    .description('Choose the take a shot uses (free), or --upload-keyframe your own frame')
    .option('--keyframe <takeId>', 'The keyframe take')
    .option('--clip <takeId>', 'The clip take')
    .option('--upload-keyframe <fileOrUrl>', 'Use your own image as the keyframe (local files are uploaded)')
    .action(async (projectId: string, shot: string, opts: { keyframe?: string; clip?: string; uploadKeyframe?: string }) => {
      let res: unknown = null;
      if (opts.keyframe) res = await publicApiRequest('POST', shotPath(projectId, shot, '/keyframe/select'), { body: { take_id: opts.keyframe } });
      if (opts.clip) res = await publicApiRequest('POST', shotPath(projectId, shot, '/clip/select'), { body: { take_id: opts.clip } });
      if (opts.uploadKeyframe) res = await publicApiRequest('POST', shotPath(projectId, shot, '/keyframe/upload'), { body: { url: await urlOrUpload(opts.uploadKeyframe) } });
      if (res === null) throw new CliError('Pass --keyframe <take-id>, --clip <take-id> or --upload-keyframe <file>.', 'nothing_to_change');
      printResult(res, () => process.stdout.write(`${green('✓')} Shot ${shot} updated\n`));
    });

  mvs.command('stop <projectId>')
    .description('Stop the running job between units (work already sent finishes and is billed)')
    .action(async (projectId: string) => {
      const p = await publicApiRequest<MvsView>('POST', mvsPath(projectId, '/stop'), { body: {} });
      printResult(p, () => {
        process.stdout.write(`${green('✓')} Stop requested on ${bold(p.id)}\n`);
        printJob(p);
      });
    });

  mvs.command('export <projectId>')
    .description('The release-pack zip (free): the cut, the release outputs, keyframes and a shot list')
    .action(async (projectId: string) => {
      const out = await publicApiRequest<{ object: 'music_video_export'; url: string; file_name: string; bytes: number; left_out?: string[] }>('POST', mvsPath(projectId, '/export'), { body: { kind: 'pack' } });
      printResult(out, () => {
        process.stdout.write(`${bold(out.file_name)} ${dim('→')} ${cyan(out.url)}\n`);
        for (const l of out.left_out ?? []) process.stdout.write(`${dim(`left out: ${l}`)}\n`);
      });
    });
}
