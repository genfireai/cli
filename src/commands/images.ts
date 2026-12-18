import { Command } from 'commander';
import type { Batch, BatchItem, Run } from '@genfire/sdk';
import { extname } from 'node:path';
import { createClient } from '../client.js';
import { CliError } from '../errors.js';
import { bold, cyan, dim, green, printResult, red, yellow } from '../output.js';
import { downloadOutputs, extractOutputUrls, reportRunCompletion } from '../runHelpers.js';
import { collect } from '../generationRequests.js';
import { resolveAll } from './musicVocals.js';
import {
  addBillableOptions,
  addWaitOptions,
  numberFlag,
  printNotes,
  settleRun,
  submitBillable,
  type BillableFlags,
  type WaitFlags
} from './billableRoute.js';

/**
 * Image tools over their own /v1 routes (each billed per call, each with a
 * free `…/estimate-cost` twin; see billableRoute.ts for the shared flags):
 *
 *   images expand            /v1/images/expand             outpaint: a wider canvas, the picture kept as it is
 *   images character-sheet   /v1/images/character-sheets   one sheet (close-up, rear, front on grey) of any character
 *   images camera-angles     /v1/images/camera-angles      the same scene from other camera positions (a batch)
 *
 * Inputs may be a URL, a local file (uploaded first) or a completed run id.
 * Unusual values are sent as typed: the API adapts them (clamps a zoom, reads
 * an unknown anchor as center, cuts long text) and lists each change in
 * `output.notes`.
 */

type DownloadFlags = { output?: string; download: boolean };

export interface ExpandPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * `--padding top,right,bottom,left`, CSS-style: one value is every side, two
 * are vertical,horizontal, three are top,horizontal,bottom. A value over 1 is
 * pixels; 0–1 (or a percentage, `25%`) is a fraction of that side.
 */
export function parsePadding(raw: string): ExpandPadding {
  const parts = raw.split(/[\s,]+/).map((p) => p.trim()).filter(Boolean);
  const values = parts.map((part) => {
    const percent = /%$/.test(part);
    const n = Number(part.replace(/(px|%)$/i, ''));
    if (!Number.isFinite(n) || n < 0) {
      throw new CliError(`--padding "${raw}": "${part}" is not a size. Use top,right,bottom,left in pixels (or 0–1 / 25% of that side).`, 'invalid_padding');
    }
    return percent ? n / 100 : n;
  });
  if (values.length < 1 || values.length > 4) {
    throw new CliError(`--padding "${raw}" takes 1–4 values: top,right,bottom,left.`, 'invalid_padding');
  }
  const [top, right = top, bottom = top, left = right] = values;
  return { top, right, bottom, left };
}

export interface ExpandFlags {
  aspectRatio?: string;
  padding?: string;
  anchor?: string;
  zoomOut?: string;
  prompt?: string;
}

/** The POST /v1/images/expand body (team and quote are added by submitBillable). Pure, so the wire shape is testable. */
export function buildExpandBody(imageUrl: string, flags: ExpandFlags): Record<string, unknown> {
  const zoomOut = numberFlag(flags.zoomOut, '--zoom-out', { min: 0 });
  const padding = flags.padding === undefined ? undefined : parsePadding(flags.padding);
  const aspectRatio = flags.aspectRatio?.trim();
  const anchor = flags.anchor?.trim().toLowerCase();
  const prompt = flags.prompt?.trim();
  return {
    image_url: imageUrl,
    ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    ...(padding ? { padding } : {}),
    ...(anchor ? { anchor } : {}),
    ...(zoomOut !== undefined ? { zoom_out: zoomOut } : {}),
    ...(prompt ? { prompt } : {})
  };
}

export interface CharacterSheetFlags {
  description?: string;
  notes?: string;
  quality?: string;
  project?: string;
}

/** The POST /v1/images/character-sheets body. Needs reference images, a description, or both. */
export function buildCharacterSheetBody(imageUrls: string[], flags: CharacterSheetFlags): Record<string, unknown> {
  const description = flags.description?.trim();
  if (imageUrls.length === 0 && !description) {
    throw new CliError('Pass at least one reference image, or --description "…" (or both).', 'missing_input');
  }
  const notes = flags.notes?.trim();
  const quality = flags.quality?.trim().toLowerCase();
  return {
    ...(imageUrls.length > 0 ? { image_urls: imageUrls } : {}),
    ...(description ? { description } : {}),
    ...(notes ? { notes } : {}),
    ...(quality ? { quality } : {}),
    ...(flags.project ? { project_id: flags.project } : {})
  };
}

export interface CameraAnglesFlags {
  angle?: string[];
  count?: string;
}

/** The POST /v1/images/camera-angles body. No --angle → the API's standard set (--count of them). */
export function buildCameraAnglesBody(imageUrl: string, flags: CameraAnglesFlags): Record<string, unknown> {
  const angles = (flags.angle ?? []).map((a) => a.trim()).filter(Boolean);
  const count = numberFlag(flags.count, '--count', { integer: true, min: 1 });
  return {
    image_url: imageUrl,
    ...(angles.length > 0 ? { angles } : {}),
    ...(count !== undefined ? { count } : {})
  };
}

function imageExt(url: string): string {
  try {
    const ext = extname(new URL(url).pathname).toLowerCase();
    return /^\.[a-z0-9]{2,5}$/.test(ext) ? ext : '.png';
  } catch {
    return '.png';
  }
}

/**
 * The pictures a finished image run made, each once. Expand returns both
 * `images[]` and `image_url` (the same picture), so the generic walk would
 * save it twice.
 */
export function imageOutputFiles(run: Pick<Run, 'output'> & Partial<Run>, base: string): Array<{ url: string; suggestedName: string }> {
  const output = (run.output ?? {}) as Record<string, unknown>;
  const urls: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === 'string' && /^https?:\/\//i.test(value) && !urls.includes(value)) urls.push(value);
  };
  if (Array.isArray(output.images)) {
    for (const image of output.images) add(typeof image === 'string' ? image : (image as { url?: unknown } | null)?.url);
  }
  if (urls.length === 0) add(output.image_url);
  if (urls.length === 0) return extractOutputUrls(run as Run, base);
  return urls.map((url, i) => ({ url, suggestedName: `${base}${i > 0 ? `-${i + 1}` : ''}${imageExt(url)}` }));
}

/** Wait for an image run, save its pictures, report. */
async function finishImageRun(queued: Run, base: string, opts: WaitFlags & DownloadFlags): Promise<void> {
  const run = await settleRun(queued, opts);
  if (!run) return;
  printNotes(run.output);
  const files = run.status === 'completed' ? imageOutputFiles(run, base) : [];
  if (run.status === 'completed' && !opts.download) {
    printResult({ run, downloaded_to: [] }, () => {
      process.stderr.write(`${green('Run completed.')} ${dim(`(${run.id})`)}\n`);
      for (const file of files) process.stdout.write(`${file.url}\n`);
    });
    return;
  }
  const written = files.length > 0 ? await downloadOutputs(files, opts.output) : [];
  reportRunCompletion(run, written);
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'angle';
}

/** One camera-angles batch item's label: the angle asked for, by position. */
function angleOf(item: Pick<BatchItem, 'index' | 'custom_id'>, angles: string[]): string {
  return angles[item.index] ?? item.custom_id ?? `angle ${item.index + 1}`;
}

interface CameraAnglesBatch extends Batch {
  angles?: string[];
  items?: BatchItem[];
}

function parseDurationMs(value: string, flag: string): number {
  const match = value.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m)?$/i);
  if (!match) throw new CliError(`Invalid duration for ${flag}: ${value}`, 'invalid_duration');
  const amount = Number(match[1]);
  const unit = (match[2] || 's').toLowerCase();
  if (unit === 'ms') return Math.max(1, Math.round(amount));
  if (unit === 'm') return Math.round(amount * 60 * 1000);
  return Math.round(amount * 1000);
}

async function finishCameraAngles(created: CameraAnglesBatch, opts: WaitFlags & DownloadFlags): Promise<void> {
  const angles = Array.isArray(created.angles) ? created.angles.map(String) : [];
  if (!opts.wait) {
    printResult(created, () => {
      process.stderr.write(`${dim('Batch queued:')} ${created.id} ${dim(`(${created.status}, ${created.total_items} angles)`)}\n`);
      angles.forEach((angle, i) => process.stderr.write(`${dim(`  ${i + 1}.`)} ${angle}\n`));
      process.stderr.write(`${dim('Re-check with:')} genfire batch get ${created.id}\n`);
    });
    return;
  }

  const client = await createClient();
  process.stderr.write(`${dim(`Polling batch ${created.id} (${created.total_items} angles)...`)}\n`);
  const finished = await client.waitForBatch(created.id, {
    intervalMs: parseDurationMs(opts.waitInterval, '--wait-interval'),
    timeoutMs: parseDurationMs(opts.waitTimeout, '--wait-timeout'),
    onTick: (current, elapsed) => {
      if (!['completed', 'failed', 'partial'].includes(current.status)) {
        process.stderr.write(dim(`  status=${current.status} done=${current.completed_items}/${current.total_items} elapsed=${Math.round(elapsed / 1000)}s\r`));
      }
    }
  });
  process.stderr.write('\n');

  const items = (await client.listBatchItems(finished.id)).data;
  const files: Array<{ url: string; suggestedName: string }> = [];
  for (const item of items) {
    if (item.status !== 'completed' || !item.output) continue;
    const [first] = imageOutputFiles({ output: item.output }, `angle-${item.index + 1}`);
    if (first) files.push({ url: first.url, suggestedName: `angle-${item.index + 1}-${slug(angleOf(item, angles))}${imageExt(first.url)}` });
  }
  const written = opts.download && files.length > 0
    // Several pictures need a directory; one may go to a file path.
    ? await downloadOutputs(files, opts.output)
    : [];

  printResult({ batch: finished, angles, items, downloaded_to: written }, () => {
    const tone = finished.status === 'completed' ? green : finished.status === 'failed' ? red : yellow;
    process.stderr.write(`${tone(`Batch ${finished.status}.`)} ${dim(`(${finished.id}) ${finished.completed_items}/${finished.total_items} completed, ${finished.failed_items} failed`)}\n`);
    for (const item of items) {
      const label = angleOf(item, angles);
      if (item.status === 'completed') {
        const url = imageOutputFiles({ output: item.output }, 'angle')[0]?.url ?? '';
        process.stdout.write(`${bold(label)} ${cyan(url)}\n`);
      } else {
        process.stderr.write(`${red(`${label}: ${item.status}`)}${item.error?.message ? dim(`: ${item.error.message}`) : ''}\n`);
      }
    }
    for (const path of written) process.stderr.write(`${dim('Saved:')} ${path}\n`);
  });
  if (finished.status === 'failed') {
    throw new CliError(`All ${finished.total_items} camera angles failed.`, finished.error?.code || 'batch_failed');
  }
}

function downloadOptions(cmd: Command): Command {
  return cmd
    .option('-o, --output <path>', 'Where to save the result: a file path or a directory; defaults to cwd')
    .option('--no-download', "Don't download the result; only print the URL");
}

export function registerImagesCommand(program: Command): void {
  const images = program
    .command('images')
    .description('Image tools: expand (outpaint), character sheets and new camera angles of an image');

  // ---- expand (billed, flat) ----
  addWaitOptions(downloadOptions(addBillableOptions(
    images
      .command('expand <image>')
      .description('Expand an image onto a bigger canvas (outpaint): the picture stays as it is and new surroundings are painted around it. URL, local file or run id. BILLED per image')
      .option('--aspect-ratio <W:H>', 'Target shape, e.g. 16:9 (a portrait becomes a landscape)')
      .option('--padding <top,right,bottom,left>', 'Room to add on each side: pixels, or 0–1 / 25% of that side (1–4 values, CSS-style)')
      .option('--anchor <side>', 'Where the original sits on the new canvas: center (default) | top | bottom | left | right')
      .option('--zoom-out <factor>', 'Zoom out by this factor, 1.05–3 (default 1.5 when neither --aspect-ratio nor --padding is given)')
      .option('--prompt <text>', 'What the new surroundings should show (optional)'),
    'images expand'
  ))).action(async (image: string, opts: ExpandFlags & BillableFlags & WaitFlags & DownloadFlags) => {
    buildExpandBody('', opts); // flags are checked before anything uploads
    const [imageUrl] = await resolveAll([image]);
    const run = await submitBillable<Run>('/images/expand', buildExpandBody(imageUrl, opts), opts);
    if (run) await finishImageRun(run, 'expanded', opts);
  });

  // ---- character-sheet (billed) ----
  addWaitOptions(downloadOptions(addBillableOptions(
    images
      .command('character-sheet [images...]')
      .description('Draw one character sheet (close-up, rear and front views on grey, 1536x1024) of any character, from up to 8 reference images and/or a description. BILLED')
      .option('--description <text>', 'Who the character is and how they look (needed when no image is given)')
      .option('--notes <text>', 'Anything else the sheet must get right, e.g. "keep the scar on the left cheek"')
      .option('--quality <quality>', 'low | medium (default) | high')
      .option('--project <projectId>', 'File the sheet into this project when it completes'),
    'images character-sheet'
  ))).action(async (inputs: string[] | undefined, opts: CharacterSheetFlags & BillableFlags & WaitFlags & DownloadFlags) => {
    const refs = (inputs ?? []).filter(Boolean);
    buildCharacterSheetBody(refs, opts); // a missing input fails before anything uploads
    const imageUrls = refs.length > 0 ? await resolveAll(refs) : [];
    const run = await submitBillable<Run>('/images/character-sheets', buildCharacterSheetBody(imageUrls, opts), opts);
    if (run) await finishImageRun(run, 'character-sheet', opts);
  });

  // ---- camera-angles (billed per angle, a batch) ----
  addWaitOptions(downloadOptions(addBillableOptions(
    images
      .command('camera-angles <image>')
      .description('See the same scene from other camera positions: one image per angle, as a batch. URL, local file or run id. BILLED per angle')
      .option('--angle <words>', 'A camera position in plain words, e.g. "low angle from the left"; repeat for up to 8 (default: 4 standard angles)', collect, [] as string[])
      .option('--count <n>', 'How many of the standard angles, 1–8, when no --angle is given'),
    'images camera-angles'
  ))).action(async (image: string, opts: CameraAnglesFlags & BillableFlags & WaitFlags & DownloadFlags) => {
    buildCameraAnglesBody('', opts);
    const [imageUrl] = await resolveAll([image]);
    const created = await submitBillable<CameraAnglesBatch>('/images/camera-angles', buildCameraAnglesBody(imageUrl, opts), opts);
    if (created) await finishCameraAngles(created, opts);
  });
}
