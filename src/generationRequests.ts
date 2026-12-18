import { Command, Option } from 'commander';
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { CliError } from './errors.js';
import { ISSUED_RUN_ID } from './runHelpers.js';
import { findExtensionSibling } from './upload.js';

/**
 * ONE flag set and ONE body builder per generation kind, shared by
 * `genfire generate <kind>` and `genfire cost <kind>`.
 *
 * Why shared: the API signs a `quote_token` over a fingerprint of the RAW
 * request body (backend PublicApiQuoteService.quoteInputsFor) and the submit
 * re-derives it from its own raw body — so a quote is only spendable when both
 * bodies carry the same price inputs, spelled the same way. Before this module
 * the two commands built their bodies separately and drifted:
 *   - `cost image` omitted `count` unless -n was passed, while `generate image`
 *     always sent `count: 1` → every default quote 409'd `quote_mismatch`;
 *   - `cost video` sent `generate_audio: true` by default (commander's
 *     `--no-audio` default), `generate video` sent nothing → same 409;
 *   - `cost video` could not express a reference video / source video / task /
 *     first-last frame / keyframes / LoRA at all, so it quoted the wrong
 *     endpoint (t2v rate for a Genjudo edit).
 * Building both bodies here makes "quote === charge" a property of the code
 * rather than of the user remembering to pass identical flags.
 *
 * Media inputs are resolved through an injected `resolveMedia` so the builders
 * stay pure and testable (the CLI passes resolveMediaInput, which uploads a
 * local path and resolves a `run_…` id to that run's output URL).
 */

export type MediaResolver = (input: string) => Promise<string>;

/**
 * The FREE `POST /v1/media/inspect` probe, injected the same way: Genjudo's
 * "Match the clip" sizes the run from the clip's measured length, and cost and
 * generate must measure it identically for the quote to stay spendable.
 */
export type MediaInspector = (url: string) => Promise<{ durationSeconds?: number | null; hasAudio?: boolean | null }>;

export const collect = (value: string, previous: string[] = []): string[] => previous.concat([value]);

function num(value: string | undefined, flag: string, opts: { int?: boolean; min?: number; max?: number } = {}): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || (opts.int && !Number.isInteger(n))) {
    throw new CliError(`${flag} must be ${opts.int ? 'an integer' : 'a number'} (got "${value}").`, 'invalid_option');
  }
  if ((opts.min !== undefined && n < opts.min) || (opts.max !== undefined && n > opts.max)) {
    throw new CliError(`${flag} must be between ${opts.min} and ${opts.max} (got ${n}).`, 'invalid_option');
  }
  return n;
}

function oneOf(value: string | undefined, allowed: readonly string[], flag: string): string | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (!allowed.includes(v)) {
    throw new CliError(`${flag} must be one of: ${allowed.join(', ')} (got "${value}").`, 'invalid_option');
  }
  return v;
}

async function readJsonFile(path: string, flag: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    throw new CliError(`Could not read ${flag} ${path}: ${(err as Error).message}`, 'invalid_option');
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new CliError(`${flag} ${path} is not valid JSON: ${(err as Error).message}`, 'invalid_option');
  }
}

/** `id` or `id:scale` → `{ id, scale? }` (trained image styles / video LoRAs). */
export function parseLoraSpecs(specs: string[] | undefined, flag: string, max: number): Array<{ id: string; scale?: number }> | undefined {
  if (!specs || specs.length === 0) return undefined;
  if (specs.length > max) {
    throw new CliError(`${flag} accepts at most ${max} entries.`, 'invalid_option');
  }
  return specs.map((spec) => {
    const idx = spec.lastIndexOf(':');
    if (idx === -1) return { id: spec.trim() };
    const id = spec.slice(0, idx).trim();
    const scale = num(spec.slice(idx + 1).trim(), `${flag} ${spec} scale`);
    if (!id) throw new CliError(`${flag} "${spec}" must look like ID or ID:SCALE.`, 'invalid_option');
    return { id, scale };
  });
}

/** Undefined-valued keys dropped, so a body carries only what the user set. */
function compact<T extends Record<string, unknown>>(body: T): T {
  for (const key of Object.keys(body)) {
    if (body[key] === undefined) delete body[key];
  }
  return body;
}

// ─── A prompt typed after a variadic flag ────────────────────────────────────

/**
 * `--ref-image <urlOrPath...>` (and the other `<…...>` media flags) is
 * variadic: commander hands it EVERY following word up to the next flag. So
 * `generate video -m video.seedance_2_5 --ref-video a.mov --ref-image me.jpg
 * "make her dance"` read the prompt as a second reference image — `generate
 * video` died with "missing required argument 'prompt'" and `cost video`
 * tried to upload the prompt as a file.
 *
 * When no prompt reached the positional, the LAST value of each variadic list
 * is looked at, and one that is clearly not media is taken back as the prompt
 * (`--ref-image a.jpg b.jpg` keeps working: both are files). Called by
 * generate AND cost, on the same parsed flags, so the two still build one body
 * (see the quote note at the top of this file).
 */
export const VIDEO_VARIADIC_FLAGS = ['refImage', 'refVideo', 'refAudio', 'refVideoTrim'] as const;

function pathExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when a trailing variadic value is the prompt rather than media. An
 * EXISTING path — file or directory, spaces and all (`Screen Recording.mov`,
 * `My Clips`) — is always media. Anything else with whitespace is prose: no
 * URL or run id has any. A single word is the prompt unless something about
 * it says media: a URL, an issued run id (`run_…`, `dash_video_…` — NOT any
 * word with an underscore, so `slow_motion` is a prompt), a slash or an
 * extension, or an `IMG_1234.MOV` beside it.
 */
export function looksLikePrompt(value: string, exists: (path: string) => boolean = pathExists): boolean {
  if (value.trim() === '') return true;
  if (exists(value)) return false;
  if (/\s/.test(value)) return true;
  if (/^https?:\/\//i.test(value) || ISSUED_RUN_ID.test(value)) return false;
  if (/[\\/]/.test(value) || /\.[A-Za-z0-9]{1,5}$/.test(value)) return false;
  return findExtensionSibling(value) === null;
}

/**
 * The prompt, recovered from the tail of one variadic list when the positional
 * got none (the list loses that value). Undefined when no tail reads as a
 * prompt; an error when two do, since which one was meant is a guess.
 */
/**
 * `generate speech --audio-url`: how many reference clips ride on the request.
 * Seed Audio 1.5 (`speech.seed_audio_1_5`) takes 6, every other model 3 — the
 * same quiet trim the flag has always applied, per model.
 */
export function speechReferenceAudioUrls(model: string | undefined, urls: string[] | undefined): string[] | undefined {
  if (!urls || urls.length === 0) return undefined;
  const max = /seed[-_ ]?audio[-_ ./]?1[._-]5(?![0-9])/i.test(model ?? '') ? 6 : 3;
  return urls.slice(0, max);
}

export function recoverTrailingPrompt(
  prompt: string | undefined,
  opts: object,
  keys: readonly string[],
  exists: (path: string) => boolean = pathExists
): string | undefined {
  if (prompt !== undefined) return prompt;
  const lists = opts as Record<string, unknown>;
  const hits = keys.filter((key) => {
    const list = lists[key];
    if (!Array.isArray(list) || list.length === 0) return false;
    const last = String(list[list.length - 1]);
    // A trim spec (`0:2-6`) is a --ref-video-trim value, never prose.
    if (key === 'refVideoTrim' && /^\s*\d+\s*:/.test(last)) return false;
    return looksLikePrompt(last, exists);
  });
  if (hits.length === 0) return undefined;
  if (hits.length > 1) {
    const values = hits.map((key) => `"${(lists[key] as string[]).at(-1)}"`).join(' and ');
    throw new CliError(
      `Both ${values} read as the prompt. Put the prompt right after the command (before the options), or after \`--\`.`,
      'ambiguous_prompt'
    );
  }
  const list = lists[hits[0]] as string[];
  const recovered = list[list.length - 1];
  lists[hits[0]] = list.length > 1 ? list.slice(0, -1) : undefined;
  return recovered;
}

// ─── Marketing Studio + brand grounding (image AND video) ────────────────────

export interface GroundingFlags {
  brand?: string;
  template?: string;
  adFormat?: string;
  hook?: string;
  setting?: string;
  product?: string;
  productImage?: string;
  avatar?: string;
  avatarImage?: string;
}

export function addGroundingOptions(cmd: Command): Command {
  return cmd
    .option('--brand <brandId>', 'Ground on a brand: its product photos become references and its colors/voice prefix the prompt (see: genfire brands list)')
    .option('--template <templateId>', 'Recreate a Marketing Studio AD TEMPLATE; supplies its own model, framing, resolution and (video) duration unless you override them. A prompt becomes the CHANGE to the template')
    .option('--ad-format <formatId>', 'Marketing genre (unboxing, tutorial, before-after…) — marketing_format_id')
    .option('--hook <hookId>', 'Marketing opening mechanic — marketing_hook_id')
    .option('--setting <settingId>', 'Marketing environment — marketing_setting_id')
    .option('--product <productId>', "Fill the template's PRODUCT slot from your stored brand products")
    .option('--product-image <urlOrPath>', "Fill the template's PRODUCT slot with a photo (URL, local path or run id)")
    .option('--avatar <avatarId>', "Fill the template's AVATAR slot (e.g. influencer:abc or preset:xyz)")
    .option('--avatar-image <urlOrPath>', "Fill the template's AVATAR slot with a photo (URL, local path or run id)");
}

async function buildGrounding(opts: GroundingFlags, resolveMedia: MediaResolver): Promise<Record<string, unknown>> {
  return compact({
    brand_id: opts.brand,
    marketing_template_id: opts.template,
    marketing_format_id: opts.adFormat,
    marketing_hook_id: opts.hook,
    marketing_setting_id: opts.setting,
    product_id: opts.product,
    product_image_url: opts.productImage ? await resolveMedia(opts.productImage) : undefined,
    avatar_id: opts.avatar,
    avatar_image_url: opts.avatarImage ? await resolveMedia(opts.avatarImage) : undefined
  });
}

// ─── Image ───────────────────────────────────────────────────────────────────

// very_low is image.ideogram_v4_6's alone (backend/src/lib/models/ideogram46.ts);
// the API refuses it on models whose tiers exclude it.
export const IMAGE_QUALITIES = ['very_low', 'low', 'medium', 'high', 'auto'] as const;
// 1.5K / 3K are image.seedream_v55's own tiers (the API refuses them
// elsewhere); 8K is image.kling_image_v4's.
export const IMAGE_RESOLUTIONS = ['1K', '1.5K', '2K', '3K', '4K', '8K'] as const;
// Ideogram 4.5 / 4.6 edits only (image.ideogram_v4_5, image.ideogram_v4_6).
// The API rejects it on every other model and without a source image, so the
// CLI checks the value only.
export const IMAGE_EDIT_PRECISIONS = ['regular', 'high'] as const;
// GPT Image 2.6 (image.gpt_image_26_sunburst / _flare). Mirrored from
// backend/src/lib/models/gptImage26.ts, which this package cannot import. The
// CLI checks spelling only: the API clamps frame counts / durations and notes
// what it adapted on the run (`notes`), so ranges are not refused here.
// jpeg is image.seedream_v55's (backend/src/lib/models/seedream55.ts); webp is
// image.nano_banana_3's, whose svg is a layered SVG (lib/models/nanoBanana3.ts).
export const IMAGE_OUTPUT_FORMATS = ['png', 'gif', 'svg', 'jpeg', 'webp'] as const;
export const IMAGE_REASONING_EFFORTS = ['low', 'medium', 'high'] as const;
// Seedream 5.5 (image.seedream_v55) and Ideogram 4.6 (image.ideogram_v4_6,
// which reads transparent | opaque and drops it on a Precise Edit); mirrored
// from lib/models/seedream55 and lib/models/ideogram46.
export const IMAGE_BACKGROUNDS = ['auto', 'transparent', 'opaque'] as const;
const MOODBOARD_STRENGTHS = ['subtle', 'balanced', 'strong'] as const;
const Z_IMAGE_CONTROL_MODES = ['none', 'canny', 'depth', 'pose'] as const;
const Z_IMAGE_TILING_MODES = ['both', 'horizontal', 'vertical'] as const;
/** Every image model but Kling Image 4.0 makes 1-4 per request (the API refuses more). */
const IMAGE_MAX_COUNT = 4;

// ─── Kling Image 4.0 (image.kling_image_v4) ──────────────────────────────────
// The API's seam limits (backend/src/lib/models/klingImage4.ts, which this
// package cannot import), mirrored for the checks made before anything
// uploads. Over 9 independent images the API renders 9; a series runs 2-10.
export const KLING_IMAGE4_ALIAS = 'image.kling_image_v4';
const KLING_IMAGE4_MAX_COUNT = 10;
const KLING_IMAGE4_MAX_ELEMENTS = 7;
const KLING_IMAGE4_MAX_ELEMENT_VIEWS = 3;

/** Kling Image 4.0's public alias. Never the Kling 4.0 VIDEO ids. */
export function isKlingImage4Alias(model?: string): boolean {
  return String(model ?? '').trim().toLowerCase() === KLING_IMAGE4_ALIAS;
}

// ─── Meta Muse Image 2 (image.muse_image_2) ─────────────────────────────────
// Mirrored from backend/src/lib/models/museImage2.ts, which this package
// cannot import: 1-10 images a request, edits from 1-10 images (-i), any ratio
// from 1:4 to 4:1 (the API writes and clamps it). Exact match: never Muse Image
// 1 (image.muse_image), never the Muse Video 2 ids.
export const MUSE_IMAGE2_ALIAS = 'image.muse_image_2';
const MUSE_IMAGE2_MAX_COUNT = 10;

/** Muse Image 2's public alias, and nothing else. */
export function isMuseImage2Alias(model?: string): boolean {
  return String(model ?? '').trim().toLowerCase() === MUSE_IMAGE2_ALIAS;
}

// ─── Nano Banana 3 (image.nano_banana_3 and its utility ids) ─────────────────
// Mirrored from backend/src/lib/models/nanoBanana3.ts, which this package
// cannot import. The API stays the validator of record: it clamps layers to
// 3-6 and num_layers likewise, snaps ratios and tiers, and notes what it
// adapted. The CLI checks spelling and trims over-long lists with a note
// (adapt, don't refuse) — identically on `cost` and `generate`.
export const NANO_BANANA_3_PERCEPTION_TASKS = ['metric_depth', 'surface_normals', 'instance_segmentation'] as const;
export const NANO_BANANA_3_PLACEMENTS = ['original', 'centered'] as const;
export const NANO_BANANA_3_UPSCALE_ALIAS = 'image.nano_banana_3_upscale';
export const NANO_BANANA_3_UPSCALE_RESOLUTIONS = ['2K', '4K', '8K'] as const;
const NANO_BANANA_3_MAX_LAYERS = 6;
const NANO_BANANA_3_MAX_OBJECTS = 10;
/** The ids that work ON a picture: the prompt only steers them, so it may be left out. */
const NANO_BANANA_3_PROMPT_OPTIONAL: ReadonlySet<string> = new Set([
  'image.nano_banana_3_layers', 'image.nano_banana_3_segment', 'image.nano_banana_3_perception', NANO_BANANA_3_UPSCALE_ALIAS,
]);

/** True for Nano Banana 3's layers / segment / perception / upscale ids, where a prompt is optional. */
export function nanoBanana3PromptOptional(model?: string): boolean {
  return NANO_BANANA_3_PROMPT_OPTIONAL.has(String(model ?? '').trim().toLowerCase());
}

/** Non-empty entries of a repeatable text flag, the first `max` kept (with a note), or undefined. */
function textList(values: string[] | undefined, max: number, flag: string): string[] | undefined {
  const kept = (values ?? []).map((v) => String(v ?? '').trim()).filter(Boolean);
  if (kept.length === 0) return undefined;
  if (kept.length > max) trimNote(`using the first ${max} of ${kept.length} ${flag} values.`);
  return kept.slice(0, max);
}

/** One image element: its front image plus up to 3 extra angles (more are trimmed with a note, never refused). */
export interface ImageElementSpec { frontal_image_url: string; reference_image_urls?: string[] }

/** `--element front[,view,...]` → its media inputs, front first (not yet resolved). */
export function parseElementSpec(spec: string): string[] {
  const parts = String(spec ?? '').split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new CliError('--element needs a front image, then up to 3 more angles, comma-separated (e.g. --element hero.png,hero_side.png).', 'invalid_elements');
  }
  // Adapt, don't refuse: extra angles are left out (never uploaded), as the API would trim them.
  if (parts.length > 1 + KLING_IMAGE4_MAX_ELEMENT_VIEWS) {
    trimNote(`--element ${parts[0]}: using the front image and its first ${KLING_IMAGE4_MAX_ELEMENT_VIEWS} angles (${parts.length - 1} given).`);
  }
  return parts.slice(0, 1 + KLING_IMAGE4_MAX_ELEMENT_VIEWS);
}

function trimNote(line: string): void {
  process.stderr.write(`Note: ${line}\n`);
}

/**
 * `--elements-file` entries, then `--element` entries, each media input
 * resolved (URL, local path or run id). Undefined when neither flag is given.
 */
async function buildImageElements(opts: ImageFlags, resolveMedia: MediaResolver): Promise<ImageElementSpec[] | undefined> {
  const specs: string[][] = [];
  if (opts.elementsFile) {
    const raw = await readJsonFile(opts.elementsFile, '--elements-file');
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new CliError(`--elements-file must hold a JSON array of 1-${KLING_IMAGE4_MAX_ELEMENTS} { frontal_image_url, reference_image_urls? } objects.`, 'invalid_elements');
    }
    for (const entry of raw) {
      const frontal = (entry as any)?.frontal_image_url;
      const views = (entry as any)?.reference_image_urls ?? [];
      if (typeof frontal !== 'string' || !frontal.trim() || !Array.isArray(views) || views.some((v) => typeof v !== 'string')) {
        throw new CliError('--elements-file: every element needs a frontal_image_url string, and reference_image_urls (optional) must be an array of strings.', 'invalid_elements');
      }
      const kept = views.map((v: string) => v.trim()).filter(Boolean);
      if (kept.length > KLING_IMAGE4_MAX_ELEMENT_VIEWS) {
        trimNote(`--elements-file: using the first ${KLING_IMAGE4_MAX_ELEMENT_VIEWS} of ${kept.length} reference_image_urls for ${frontal.trim()}.`);
      }
      specs.push([frontal.trim(), ...kept.slice(0, KLING_IMAGE4_MAX_ELEMENT_VIEWS)]);
    }
  }
  for (const spec of opts.element ?? []) specs.push(parseElementSpec(spec));
  if (specs.length === 0) return undefined;
  if (specs.length > KLING_IMAGE4_MAX_ELEMENTS) {
    trimNote(`using the first ${KLING_IMAGE4_MAX_ELEMENTS} of ${specs.length} elements (--elements-file first, then --element).`);
  }
  const out: ImageElementSpec[] = [];
  for (const [front, ...views] of specs.slice(0, KLING_IMAGE4_MAX_ELEMENTS)) {
    const element: ImageElementSpec = { frontal_image_url: await resolveMedia(front) };
    if (views.length > 0) {
      element.reference_image_urls = [];
      for (const view of views) element.reference_image_urls.push(await resolveMedia(view));
    }
    out.push(element);
  }
  return out;
}

export interface ImageFlags extends GroundingFlags {
  model?: string;
  aspectRatio?: string;
  count?: string;
  /** Kling Image 4.0: one coherent set of `count` images (default 4 when -n is not given). */
  series?: boolean;
  /** Kling Image 4.0 elements, `front[,view,...]` each. */
  element?: string[];
  /** Kling Image 4.0 elements as a JSON array of { frontal_image_url, reference_image_urls? }. */
  elementsFile?: string;
  image?: string[];
  mask?: string;
  quality?: string;
  resolution?: string;
  editPrecision?: string;
  outputFormat?: string;
  reasoningEffort?: string;
  /** Alias of reasoningEffort (OpenAI's name); --reasoning-effort wins when both are given. */
  complexity?: string;
  frameCount?: string;
  frameDurationMs?: string;
  markup?: string;
  background?: string;
  moodboard?: string;
  moodboardStrength?: string;
  imageStyle?: string[];
  strength?: string;
  negativePrompt?: string;
  controlMode?: string;
  controlScale?: string;
  tilingMode?: string;
  /** Nano Banana 3: the video an image is made from (video_url). */
  video?: string;
  /** Nano Banana 3 Layers: ordered layer descriptions (repeatable), else numLayers. */
  layer?: string[];
  /** --layers, the hidden plural spelling of --layer (merged after it). */
  layers?: string[];
  numLayers?: string;
  /** Nano Banana 3 Cutout: things to cut out (repeatable), where to place them, or a marked copy. */
  object?: string[];
  /** --objects, the hidden plural spelling of --object (merged after it). */
  objects?: string[];
  placement?: string;
  markedImage?: string;
  /** Nano Banana 3 Perception: the map, and the category an instance map traces. */
  task?: string;
  target?: string;
}

export function addImageRequestOptions(cmd: Command): Command {
  cmd
    .option('-m, --model <model>', 'Public model alias, e.g. image.nano_banana_2 (default: the API default image model)')
    .option('-a, --aspect-ratio <ratio>', 'Aspect ratio (16:9, 9:16, 1:1, …; see limits in `genfire models get`; default 16:9). A ONE-clip Genjudo run (video.seedance_2_5, exactly one --ref-video, --task reference / none or editing) defaults to auto — the clip\'s own frame, the same default the API applies')
    // No commander default: 1 is applied in the builder, so a --series run
    // without -n can leave the set size to the API (4).
    .option('-n, --count <n>', `Number of images, 1-${IMAGE_MAX_COUNT} (default 1). ${KLING_IMAGE4_ALIAS}: 1-9, or with --series the set size, 2-${KLING_IMAGE4_MAX_COUNT} (default 4). ${MUSE_IMAGE2_ALIAS}: 1-${MUSE_IMAGE2_MAX_COUNT}`)
    .option(
      '-i, --image <urlOrPath>',
      `Source/reference image: URL, local path (auto-uploaded) or a completed run id. Repeat for a multi-image edit (up to 14; GPT Image 2 / 2.5 / 2.6 / Seedream / Qwen / Nano Banana — Grok uses the first 3; Ideogram 4.5 / 4.6 = the source plus up to 4 references (3 with --mask); Ideogram Vector = up to 5 references; ${KLING_IMAGE4_ALIAS} = up to 10 together with --element, cited @Image1, @Image2…; ${MUSE_IMAGE2_ALIAS} = up to 10)`,
      collect,
      [] as string[]
    )
    .option('--series', `${KLING_IMAGE4_ALIAS} only: ONE coherent set of related images, returned in order (storyboards, product sets, a character across scenes); -n is the set size, 2-${KLING_IMAGE4_MAX_COUNT} (default 4). Each image is billed`)
    .option(
      '--element <front[,view...]>',
      `${KLING_IMAGE4_ALIAS} only: a subject (character, product) kept consistent — its front image, then up to ${KLING_IMAGE4_MAX_ELEMENT_VIEWS} more angles, comma-separated (URLs, local paths or run ids; a lone front is its own view). Repeat for up to ${KLING_IMAGE4_MAX_ELEMENTS}; cite them in the prompt as @Element1, @Element2…. Runs the edit path; -i images + elements are 10 at most (extra images are trimmed). Every element image is billed as an input`,
      collect,
      [] as string[]
    )
    .option('--elements-file <path>', `${KLING_IMAGE4_ALIAS} elements as a JSON array of { frontal_image_url, reference_image_urls? } (the --element form, from a file; --element entries follow these)`)
    .option('--mask <urlOrPath>', 'Inpaint mask (white = repaint, black = keep), same size as the source. Needs -i. Models with capabilities.masked_inpaint only')
    .option('-q, --quality <level>', 'Quality tier: very_low, low, medium, high, auto (image.gpt_image_2 / image.gpt_image_25_*; image.gpt_image_26_* prices its own ladder, low 4x / medium 20x / high 22x, so quote it with `genfire cost image`) — image.grok_imagine_2 takes low or medium; image.ideogram_v4_5 and image.ideogram_vector take low, medium or high (default medium); image.ideogram_v4_6 takes very_low, low, medium or high (default medium; very_low is its alone — the cheapest drafts, rendered at 2K at most)')
    .option('-r, --resolution <res>', 'Output resolution: 1K, 2K, 4K (image.grok_imagine_pro / image.grok_imagine_2 = 1K or 2K; image.nano_banana_2 / image.nano_banana_2_1 / image.nano_banana_pro = 1K, 2K or 4K; image.ideogram_v4_5 = 1K or 2K, default 2K, same price; image.ideogram_v4_6 = 1K, 2K or 4K, default 2K, 1K and 2K same price, 4K costs more (text-to-image only: edits and very_low run at 2K); image.krea_3 = 1K or 2K, default 1K, 2K costs 4x; image.seedream_v55 = 1K, 1.5K, 2K or 3K, default 2K, 4K runs at 3K, priced per tier; image.minimax_h3_image / image.minimax_h3_image_highspeed = 1K, 2K or 4K, default 2K, 1K and 2K same price; image.kling_image_v4 = 2K, 4K or 8K, default 2K, priced per tier; image.nano_banana_3 = 1K, 2K, 4K or 8K, default 1K (2K on its layers / segment / perception; 2K, 4K or 8K on image.nano_banana_3_upscale), priced per tier — quote it with `genfire cost image`)')
    .option('--edit-precision <level>', `Edit precision: ${IMAGE_EDIT_PRECISIONS.join(', ')} (image.ideogram_v4_5 / image.ideogram_v4_6 edits with -i only). high = Precise Edit: keeps every pixel the prompt does not name, same price`)
    .option('--output-format <format>', `Output: ${IMAGE_OUTPUT_FORMATS.join(', ')}. image.seedream_v55: png or jpeg, same price. image.gpt_image_26_sunburst / image.gpt_image_26_flare: png, gif or svg — gif = ONE animated GIF, billed ×ceil(frames ÷ 6); svg = ONE vector (with -i the edit renders, then is vectorized), plus a vectorizing fee. Both make one output whatever -n says. image.nano_banana_3: png, jpeg or webp, or svg = ONE layered, editable SVG plus a PNG preview (flat price)`)
    .option('--reasoning-effort <level>', `How much GPT Image 2.6 plans before drawing: ${IMAGE_REASONING_EFFORTS.join(', ')} (default low — fastest; high is best for dense text and layouts). No extra cost`)
    .option('--complexity <level>', 'Alias of --reasoning-effort (OpenAI\'s name for it)')
    .option('--frame-count <n>', 'GIF frames, 2-16 (default 9; with --output-format gif). At most 12 are sent and billed — the run\'s notes say so')
    .option('--frame-duration-ms <ms>', 'Milliseconds per GIF frame, 20-2000 on a 10 ms grid (default 200; with --output-format gif)')
    .option('--markup <urlOrPath>', 'GPT Image 2.6 edits (with -i): a transparent PNG of circles / arrows / notes drawn over the FIRST image to show what to change (URL, local path or run id). Left out beside --mask')
    .option('--background <mode>', `Background: ${IMAGE_BACKGROUNDS.join(', ')} (image.seedream_v55, image.ideogram_v4_6 and image.nano_banana_3 only — not on an Ideogram Precise Edit; default auto). transparent = a PNG with an alpha channel (logos, stickers, cut-outs). Same price`)
    .option('--moodboard <moodboardId>', 'Style the image after one of your moodboards (see: genfire moodboards list)')
    .option('--moodboard-strength <level>', `How hard the moodboard steers: ${MOODBOARD_STRENGTHS.join(', ')}`)
    .option('--image-style <id[:scale]>', 'Trained image style (LoRA) from `genfire image-styles list`, optional :scale. Repeat for up to 3. Required by image.flux_lora; also read by the Z-Image Turbo models', collect, [] as string[])
    .option('--strength <0-1>', 'Image-to-image strength (image.z_image_turbo / image.z_image_tiling with -i only)')
    .option('--negative-prompt <text>', 'What to keep out of the image (image.z_image_base only)')
    .option('--control-mode <mode>', `ControlNet guide: ${Z_IMAGE_CONTROL_MODES.join(', ')} (image.z_image_controlnet only)`)
    .option('--control-scale <0-1>', 'ControlNet strength (image.z_image_controlnet only)')
    .option('--tiling-mode <mode>', `Seamless tiling axis: ${Z_IMAGE_TILING_MODES.join(', ')} (image.z_image_tiling only)`)
    // Nano Banana 3 (image.nano_banana_3 and its utility ids). The utilities
    // work ON the -i picture, so their prompt may be left out.
    .option('--video <urlOrPath>', 'image.nano_banana_3: make the image from this video — a file up to 15 MB (URL, local path or run id) or a YouTube link; -i images add references')
    .option('--layer <description>', `image.nano_banana_3_layers: one layer to split the -i picture into, in order, the first = the clean background. Repeat for 3-${NANO_BANANA_3_MAX_LAYERS} (more are left out); each layer is billed. Or --num-layers`, collect, [] as string[])
    .option('--num-layers <n>', `image.nano_banana_3_layers without --layer: how many layers, 3-${NANO_BANANA_3_MAX_LAYERS} (default 4; the API clamps)`)
    .option('--object <description>', `image.nano_banana_3_segment: a thing to cut out of the -i picture, one transparent PNG each, each billed. Repeat for up to ${NANO_BANANA_3_MAX_OBJECTS} (more are left out)`, collect, [] as string[])
    .option('--placement <mode>', `image.nano_banana_3_segment: ${NANO_BANANA_3_PLACEMENTS.join(', ')} (default original — each cutout in place on the full canvas; centered centers it)`)
    .option('--marked-image <urlOrPath>', 'image.nano_banana_3_segment: the -i picture with a red box or arrow on what to cut out (instead of --object)')
    .option('--task <map>', `image.nano_banana_3_perception: ${NANO_BANANA_3_PERCEPTION_TASKS.join(', ')} (default metric_depth)`)
    .option('--target <category>', 'image.nano_banana_3_perception with --task instance_segmentation: the category to map, e.g. "people"')
    // The plural spellings people reach for (the API field names) work too,
    // feeding the same lists — hidden so the help shows one name per field.
    .addOption(new Option('--layers <description>').argParser(collect).default([] as string[]).hideHelp())
    .addOption(new Option('--objects <description>').argParser(collect).default([] as string[]).hideHelp());
  return addGroundingOptions(cmd);
}

/** Validation that needs no network — runs before any upload. */
export function validateImageFlags(opts: ImageFlags): void {
  const maxCount = isKlingImage4Alias(opts.model) ? KLING_IMAGE4_MAX_COUNT : isMuseImage2Alias(opts.model) ? MUSE_IMAGE2_MAX_COUNT : IMAGE_MAX_COUNT;
  const count = num(opts.count ?? '1', '--count', { int: true, min: 1, max: maxCount });
  void count;
  // More than 7 subjects / 3 angles are trimmed with a note in buildImageElements (adapt, don't refuse);
  // only an element with no front image is refused here, before any upload.
  for (const spec of opts.element ?? []) {
    if (String(spec ?? '').split(',').every((part) => !part.trim())) parseElementSpec(spec);
  }
  if ((opts.image?.length ?? 0) > 14) {
    throw new CliError('At most 14 -i/--image inputs are allowed for a multi-image edit', 'too_many_images');
  }
  if (opts.quality && !(IMAGE_QUALITIES as readonly string[]).includes(opts.quality)) {
    throw new CliError(`--quality must be one of: ${IMAGE_QUALITIES.join(', ')}`, 'invalid_quality');
  }
  if (opts.resolution && !(IMAGE_RESOLUTIONS as readonly string[]).includes(opts.resolution)) {
    throw new CliError(`--resolution must be one of: ${IMAGE_RESOLUTIONS.join(', ')}`, 'invalid_resolution');
  }
  if (opts.mask && !(opts.image && opts.image.length > 0)) {
    throw new CliError('--mask repaints part of a source image — pass the source with -i.', 'mask_requires_image');
  }
  if (opts.moodboardStrength && !opts.moodboard) {
    throw new CliError('--moodboard-strength needs --moodboard.', 'invalid_option');
  }
  oneOf(opts.moodboardStrength, MOODBOARD_STRENGTHS, '--moodboard-strength');
  oneOf(opts.editPrecision, IMAGE_EDIT_PRECISIONS, '--edit-precision');
  oneOf(opts.outputFormat, IMAGE_OUTPUT_FORMATS, '--output-format');
  oneOf(opts.background, IMAGE_BACKGROUNDS, '--background');
  oneOf(opts.reasoningEffort, IMAGE_REASONING_EFFORTS, '--reasoning-effort');
  oneOf(opts.complexity, IMAGE_REASONING_EFFORTS, '--complexity');
  num(opts.frameCount, '--frame-count', { int: true });
  num(opts.frameDurationMs, '--frame-duration-ms');
  oneOf(opts.controlMode, Z_IMAGE_CONTROL_MODES, '--control-mode');
  oneOf(opts.tilingMode, Z_IMAGE_TILING_MODES, '--tiling-mode');
  num(opts.strength, '--strength', { min: 0, max: 1 });
  num(opts.controlScale, '--control-scale', { min: 0, max: 1 });
  parseLoraSpecs(opts.imageStyle, '--image-style', 3);
  // Nano Banana 3: spelling only — ranges and list lengths are clamped / trimmed.
  oneOf(opts.placement, NANO_BANANA_3_PLACEMENTS, '--placement');
  oneOf(opts.task, NANO_BANANA_3_PERCEPTION_TASKS, '--task');
  num(opts.numLayers, '--num-layers', { int: true });
}

/**
 * The `/v1/images/generations` body (minus `prompt`, `mentions` and the
 * run-scoping fields, which the generate command adds). The same object is
 * what `genfire cost image` posts to /v1/models/estimate-cost.
 */
export async function buildImageRequest(opts: ImageFlags, resolveMedia: MediaResolver): Promise<Record<string, unknown>> {
  validateImageFlags(opts);
  const urls: string[] = [];
  for (const input of opts.image ?? []) urls.push(await resolveMedia(input));
  return compact({
    model: opts.model,
    aspect_ratio: opts.aspectRatio,
    // ALWAYS sent (default 1): the quote fingerprint keys `count`, so a body
    // that omits it hashes differently from one that says 1. The one
    // exception is a --series with no -n: left out, the API renders (and
    // bills) its default set of 4 — `cost` and `generate` both omit it, so
    // the quote still matches.
    count: opts.series && opts.count === undefined ? undefined : num(opts.count ?? '1', '--count', { int: true }),
    // Kling Image 4.0: a series and its elements are price inputs, built here
    // so `genfire cost image` quotes the same body `generate image` sends.
    series: opts.series ? true : undefined,
    image_url: urls.length === 1 ? urls[0] : undefined,
    image_urls: urls.length > 1 ? urls : undefined,
    elements: await buildImageElements(opts, resolveMedia),
    mask_url: opts.mask ? await resolveMedia(opts.mask) : undefined,
    quality: opts.quality,
    resolution: opts.resolution,
    edit_precision: opts.editPrecision?.trim().toLowerCase(),
    // GPT Image 2.6. output_format + frame_count are price inputs, built here
    // so `genfire cost image` quotes the same body `generate image` sends.
    output_format: opts.outputFormat?.trim().toLowerCase(),
    reasoning_effort: (opts.reasoningEffort ?? opts.complexity)?.trim().toLowerCase(),
    frame_count: num(opts.frameCount, '--frame-count', { int: true }),
    frame_duration_ms: num(opts.frameDurationMs, '--frame-duration-ms'),
    markup_image_url: opts.markup ? await resolveMedia(opts.markup) : undefined,
    // Seedream 5.5 / Ideogram 4.6 (not a price input).
    background: opts.background?.trim().toLowerCase(),
    moodboard_id: opts.moodboard,
    moodboard_strength: opts.moodboardStrength?.trim().toLowerCase(),
    loras: parseLoraSpecs(opts.imageStyle, '--image-style', 3),
    strength: num(opts.strength, '--strength'),
    negative_prompt: opts.negativePrompt,
    control_mode: opts.controlMode?.trim().toLowerCase(),
    control_scale: num(opts.controlScale, '--control-scale'),
    tiling_mode: opts.tilingMode?.trim().toLowerCase(),
    // Nano Banana 3. A video, the layer / object lists and num_layers are
    // price inputs (mode and billed outputs), built here so `genfire cost
    // image` quotes the same body `generate image` sends.
    video_url: opts.video ? await resolveMedia(opts.video) : undefined,
    layers: textList([...(opts.layer ?? []), ...(opts.layers ?? [])], NANO_BANANA_3_MAX_LAYERS, '--layer'),
    num_layers: num(opts.numLayers, '--num-layers', { int: true }),
    objects: textList([...(opts.object ?? []), ...(opts.objects ?? [])], NANO_BANANA_3_MAX_OBJECTS, '--object'),
    placement: opts.placement?.trim().toLowerCase(),
    marked_image_url: opts.markedImage ? await resolveMedia(opts.markedImage) : undefined,
    task: opts.task?.trim().toLowerCase(),
    target: opts.target?.trim() || undefined,
    ...(await buildGrounding(opts, resolveMedia))
  });
}

/** Nano Banana 3 upscale flags on `generate upscale-image` (Topaz takes --scale). */
export interface UpscaleImageFlags {
  image: string;
  scale?: string;
  model?: string;
  resolution?: string;
}

/**
 * The `/v1/images/upscale` body (minus the run-scoping fields). Topaz stays the
 * default and keeps its body exactly (`scale_factor`, 2 unless given). A
 * --resolution with no -m can only mean Nano Banana 3 — Topaz takes a factor,
 * never a target tier — so that model is named (with a note) instead of the
 * tier being dropped or the call refused.
 */
export async function buildUpscaleImageRequest(opts: UpscaleImageFlags, resolveMedia: MediaResolver): Promise<Record<string, unknown>> {
  const resolution = opts.resolution === undefined ? undefined : opts.resolution.trim().toUpperCase();
  if (resolution !== undefined && !(NANO_BANANA_3_UPSCALE_RESOLUTIONS as readonly string[]).includes(resolution)) {
    throw new CliError(`--resolution must be one of: ${NANO_BANANA_3_UPSCALE_RESOLUTIONS.join(', ')} (got "${opts.resolution}").`, 'invalid_resolution');
  }
  let model = opts.model?.trim() || undefined;
  if (!model && resolution) {
    model = NANO_BANANA_3_UPSCALE_ALIAS;
    trimNote(`--resolution ${resolution} is a Nano Banana 3 upscale (${NANO_BANANA_3_UPSCALE_ALIAS}); Topaz takes --scale.`);
  }
  const nanoBanana3 = model?.toLowerCase() === NANO_BANANA_3_UPSCALE_ALIAS;
  let scale: number | undefined;
  if (opts.scale !== undefined || !nanoBanana3) {
    scale = Number(opts.scale ?? '2');
    if (scale !== 2 && scale !== 4) {
      throw new CliError(`Invalid --scale: ${opts.scale}. Use 2 or 4.`, 'invalid_scale_factor');
    }
  }
  return compact({
    source_image_url: await resolveMedia(opts.image),
    model,
    // Topaz's factor; a Nano Banana 3 run sends one only when --scale was typed.
    scale_factor: scale,
    resolution
  });
}

// ─── Vectorize (POST /v1/images/vectorize) ───────────────────────────────────

// Mirrored from backend/src/lib/models/ideogramVectorEndpoints.ts
// (IDEOGRAM_VECTORIZE_MODES), which this package cannot import. Same price.
export const VECTORIZE_MODES = ['default', 'simple'] as const;

export interface VectorizeFlags {
  image: string;
  mode?: string;
}

/**
 * The `/v1/images/vectorize` body (minus the run-scoping fields). `mode` is
 * sent only when given, so the API default applies otherwise.
 */
export async function buildVectorizeRequest(opts: VectorizeFlags, resolveMedia: MediaResolver): Promise<Record<string, unknown>> {
  const mode = oneOf(opts.mode, VECTORIZE_MODES, '--mode');
  return compact({
    image_url: await resolveMedia(opts.image),
    mode
  });
}

// ─── Video ───────────────────────────────────────────────────────────────────

// H3 Max Styles — mirrored from backend/src/lib/models/h3MaxStyles.ts
// (H3_MAX_STYLE_IDS / H3_MAX_DAMAGE_LEVELS / H3_MAX_STYLES_PUBLIC_ALIAS),
// which this package cannot import. The API stays the validator of record.
export const H3_MAX_STYLES_ALIAS = 'video.hailuo_03_max_styles';
export const H3_MAX_STYLE_IDS = ['vhs', 'retro_toon_70s', 'low_poly', 'hand_drawn', '16bit_pixel'] as const;
export const H3_MAX_DAMAGE_LEVELS = ['light', 'medium', 'heavy'] as const;
// backend/src/lib/cameraTrajectory.ts CAMERA_PATH_IDS.
export const CAMERA_PATH_IDS = [
  'orbit', 'orbit_reverse', 'half_orbit', 'quarter_orbit', 'dolly_in', 'dolly_out',
  'crane_up', 'low_angle', 'top_down', 'arc_push', 'spiral', 'hero_reveal'
] as const;
const VIDEO_TASKS = ['reference', 'editing', 'extension'] as const;
// H3 Max Insert — mirrored from backend/src/lib/models/h3MaxInsert.ts
// (H3_MAX_INSERT_PUBLIC_ALIAS / _MIN_START_SECONDS / _MAX_TIME_SECONDS). The
// API re-checks the window against the MEASURED source; these are the
// clip-independent bounds only.
export const H3_MAX_INSERT_ALIAS = 'video.hailuo_03_max_insert';
const H3_MAX_INSERT_MIN_START_SECONDS = 1.625;
const H3_MAX_INSERT_MAX_TIME_SECONDS = 60;
// H3 Max Recast — mirrored from backend/src/lib/models/h3MaxRecast.ts
// (H3_MAX_RECAST_PUBLIC_ALIAS / _MAX_REFERENCE_IMAGES / _MIN/_MAX_SOURCE_SECONDS)
// and the registry's `limits.resolutions`. No flag of its own: the clip rides
// --source-video and the cast --ref-image. The API measures the clip (its
// length is the price) and stays the validator of record; these are the
// input-shape rules a run would 400 on anyway.
export const H3_MAX_RECAST_ALIAS = 'video.hailuo_03_max_recast';
const H3_MAX_RECAST_MAX_REFERENCE_IMAGES = 4;
const H3_MAX_RECAST_RESOLUTIONS = ['768p', '1080p'] as const;

/** True for the Recast alias however it is spelled (the seam's own normalisation). */
export function isH3MaxRecastAlias(model?: string): boolean {
  const normalized = String(model || '').toLowerCase().replace(/[^a-z0-9]+/g, '_');
  return normalized.includes('h3_max_recast') || normalized.includes('hailuo_03_max_recast');
}

// H3 Max Relight — mirrored from backend/src/lib/models/h3MaxRelight.ts
// (H3_MAX_RELIGHT_PUBLIC_ALIAS / _RESOLUTIONS / _MAX_SOURCE_SECONDS). The clip
// rides --source-video and the ONE lighting image --ref-image (or --image,
// which the API folds into it). No prompt field: the prompt argument is
// ignored. The API measures the clip and stays the validator of record.
export const H3_MAX_RELIGHT_ALIAS = 'video.hailuo_03_max_relight';
const H3_MAX_RELIGHT_RESOLUTIONS = ['480p', '768p', '1080p', '2k'] as const;

/** True for the Relight alias however it is spelled (the seam's own normalisation). */
export function isH3MaxRelightAlias(model?: string): boolean {
  const normalized = String(model || '').toLowerCase().replace(/[^a-z0-9]+/g, '_');
  return normalized.includes('h3_max_relight') || normalized.includes('hailuo_03_max_relight');
}

/** `Low Poly`, `low-poly`, `retro-toon-70s` → the canonical id, or undefined. */
export function normalizeVideoStyle(value: string): (typeof H3_MAX_STYLE_IDS)[number] | undefined {
  const id = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return (H3_MAX_STYLE_IDS as readonly string[]).includes(id) ? (id as (typeof H3_MAX_STYLE_IDS)[number]) : undefined;
}

export interface VideoFlags extends GroundingFlags {
  model?: string;
  aspectRatio?: string;
  duration?: string;
  resolution?: string;
  image?: string;
  startImage?: string;
  endImage?: string;
  firstFrame?: string;
  lastFrame?: string;
  sourceVideo?: string;
  /** The --source-video window (Kling 4.0 / Flash edits): `video_trim_start` / `video_trim_duration`. */
  sourceTrimStart?: string;
  sourceTrimDuration?: string;
  refImage?: string[];
  refVideo?: string[];
  refVideoTrim?: string[];
  refAudio?: string[];
  keyframe?: string[];
  draftCacheUrl?: string;
  fileUrl?: string;
  webUrl?: string;
  lora?: string[];
  elementsFile?: string;
  multiPrompt?: string[];
  shotType?: string;
  cameraPath?: string;
  cameraTrajectory?: string;
  /** commander's `--no-audio`: true unless negated. */
  audio?: boolean;
  bitrate?: string;
  bitrateMode?: string;
  task?: string;
  /** Seedance 2.5 / Kling 4.5 draft: a 480p preview the 1080p final is rendered from. */
  draft?: boolean;
  /** Happy Wan Prime 4K HDR: with -r 4k, sends `hdr: true` (the same render as -r 4k_hdr). */
  hdr?: boolean;
  style?: string;
  damageLevel?: string;
  insertStart?: string;
  insertResume?: string;
  /** commander's `--no-color-match`: true unless negated. */
  colorMatch?: boolean;
  /** `--keep-clip-audio` / `--no-keep-clip-audio`; undefined when neither was passed. */
  keepClipAudio?: boolean;
}

export function addVideoRequestOptions(cmd: Command): Command {
  cmd
    .option('-m, --model <model>', 'Public model alias, e.g. video.kling_v4 (default: the API default video model)')
    .option('-a, --aspect-ratio <ratio>', 'Aspect ratio (16:9, 9:16, 1:1, …; see limits in `genfire models get`; default 16:9). Genjudo runs (video.seedance_2_5 / video.seedance_2_5_flash with a --ref-video, any --task) default to auto: the clip\'s own frame — the API applies the same default to a one-clip run')
    .option('-d, --duration <seconds>', 'Duration in seconds (model-dependent; default 5 — on video.seedance_2_5 / _flash too, which never pick their own length; up to 45 on video.happy_wan* and video.kling_v4_5; 4-30 on video.muse_video_2*, where an _edit with -d left off runs its source\'s length). video.seedance_2_5 / _flash with exactly one --ref-video, --task reference (or no --task) and -a left off (or auto) defaults to the clip\'s own measured length instead (the API also follows the clip when -a is the clip\'s own ratio) — rounded up to a whole second, 4-30, whether or not the clip\'s sound is kept — the same default the API applies')
    .option('-r, --resolution <resolution>', `Output resolution, model-dependent (e.g. 480p, 720p, 1080p, 4k; 480p or 720p on video.seedance_2_5_flash, where higher runs at 720p; 480p, 720p (the default) or 1080p on ${HAPPY_WAN_ALIAS} / _edit / _extend, where 2k / 4k run (and bill) at 1080p; 480p, 720p (the default), 1080p, 4k or 4k_hdr (4K HDR — or 4k with --hdr) on ${HAPPY_WAN_PRIME_ALIAS} / _edit / _extend; ${H3_MAX_RECAST_RESOLUTIONS.join(' or ')} on ${H3_MAX_RECAST_ALIAS}; 720p only on ${MUSE_VIDEO2_ALIAS} / _edit / _extend, where any other value runs (and bills) 720p). Higher resolutions cost more credits.`)
    .option('--hdr', `Happy Wan Prime only, with -r 4k (${HAPPY_WAN_PRIME_ALIAS} / _edit / _extend): render 4K HDR — sends hdr: true, the same render and price as -r 4k_hdr. No effect without 4k or on any other model`)
    .option('-i, --image <urlOrPath>', 'Start frame (image-to-video): URL, local path (auto-uploaded) or a completed run id — e.g. a video run\'s last_frame_url to continue that shot. On video.seedance_2_5 / _flash with any --ref-image / --ref-video / --ref-audio it is not animated: the API adds it to the reference images after your --ref-image list, as the next @ImageN')
    .option('--end-image <urlOrPath>', 'Last frame the clip lands on, paired with --image (or --start-image on Kling O3 / Kling 4.0); on video.kling_v4 it also rides beside --ref-image / --ref-video / --elements-file, start optional (each frame counts toward its 10 images). Supported where capabilities.end_frame is true (Seedance, Kling V3/O3/2.6/4.0/4.5, Hailuo 03/02 Standard, Flux 3 Max). On video.happy_wan it works alone too (image-to-video) or beside references; on video.kling_v4_5 it works alone too; video.muse_video_2* pins no end frame, so it is sent as the next reference image (alone too)')
    .option('--start-image <urlOrPath>', 'Kling O3 / Kling 4.0 structured start frame (start_image_url) — use with --elements-file / --multi-prompt; other models take --image')
    .option('--first-frame <urlOrPath>', 'First frame of a first/last-frame clip (needs --last-frame; models with capabilities.first_last_frame)')
    .option('--last-frame <urlOrPath>', 'Last frame of a first/last-frame clip (needs --first-frame)')
    .option('--source-video <urlOrPath>', `Source clip to edit / extend / restyle / recast (video-to-video models — capabilities.source_video). Source-tracking edits bill the clip's measured length. On ${KLING4_ALIAS} / video.kling_v4_flash it makes the run a video EDIT: the clip to change (cite it as @Video1; 3-30s, Flash 3-20s — a longer one is cut to fit), the prompt describes the change, --ref-video clips become @Video2… (up to 4), and with -d left off the output runs the clip's length. On ${HAPPY_WAN_ALIAS}_edit / ${HAPPY_WAN_ALIAS}_prime_edit it is the clip to change ("Video 1"; the output runs its length, prompt required) and on ${HAPPY_WAN_ALIAS}_extend / ${HAPPY_WAN_ALIAS}_prime_extend the clip to continue (-d is the NEW segment, 2-45s, and only that segment comes back; it takes reference clips only — --ref-image / --ref-audio are left out); --ref-video clips follow as "Video 2"… (up to 9, 45s total with the source). On ${MUSE_VIDEO2_ALIAS}_edit it is the clip to change (@Video1, prompt required; --ref-video clips follow from @Video2, 5 clips and 30s total with the source — cut to fit, a clip under 4s is held to 4s; with -d left off the output runs its length) and on ${MUSE_VIDEO2_ALIAS}_extend the clip to continue (only its last 30s are read; -d is the NEW clip, 4-30s, and only that clip comes back; --ref-image / --ref-audio allowed); both bill output + input clip seconds. On ${H3_MAX_RECAST_ALIAS} it is the clip whose people are recast (5-30s, no single shot over 15s; billed per second of it) — pass the photos with --ref-image and "" as the prompt if you have nothing to add. On ${H3_MAX_RELIGHT_ALIAS} it is the clip to relight (up to 15s; billed per second of it) — pass ONE lighting image with --ref-image and "" as the prompt`)
    .option('--source-trim-start <seconds>', `Kling 4.0 / Flash edit (${KLING4_ALIAS} / video.kling_v4_flash with --source-video) and Happy Wan Edit / Extend: second of the clip where the part to edit starts (default 0). Only the window is sent, and billed; other models ignore it`)
    .option('--source-trim-duration <seconds>', 'Kling 4.0 / Flash edit and Happy Wan Edit / Extend: seconds of --source-video to use, from --source-trim-start (default: to the clip\'s end, at most 30s / Flash 20s; 45s on Happy Wan). With -d left off a Kling 4 edit runs this length')
    .option('--ref-image <urlOrPath...>', `Reference image URL(s), local paths or run ids — cite in the prompt as Image 1, Image 2, … (Hailuo 03, Wan 3.0) or @Image1, @Image2, … (Seedance). Up to 9 on most models, 10 on Wan 3.0 / Omni Flash 1.1 / Kling 4.0 / video.seedance_2_5_flash, 30 on video.seedance_2_5, 20 on ${MUSE_VIDEO2_ALIAS}* (cite as @Image1…). On ${H3_MAX_RECAST_ALIAS} these are the new cast: 1-${H3_MAX_RECAST_MAX_REFERENCE_IMAGES} photos, one per person, replacing the main people left to right`)
    .option('--ref-video <urlOrPath...>', 'Reference clip URL(s), local paths or run ids — cite as Video 1… (Hailuo 03, Wan 3.0) or @Video1… (Seedance). Up to 3 on Hailuo 03 and Seedance 2.0, 5 on Wan 3.0 (15s total), 5 on video.kling_v4 (cite as @Video1…; each 3-30s, 30s TOTAL together with element videos — a longer pool is trimmed to fit), 10 on video.seedance_2_5 (each 2-30s, 30s TOTAL across the pool), 5 on video.seedance_2_5_flash (same rules), 10 on video.happy_wan (cite as Video 1…; 45s TOTAL, cut to fit), 5 on video.muse_video_2 (cite as @Video1…; each at least 4s — shorter is held to 4s — 30s TOTAL, cut to fit; billed per input second; 4 beside the source on video.muse_video_2_edit, none on _extend). On video.seedance_2_5 / _flash this is also the clip --task edits, extends or transfers motion from: --task editing and extension take exactly ONE clip, and an edit needs at least 4s of it. A prompt typed after this list is picked out of it (or put the prompt first)')
    .option('--ref-video-trim <spec...>', 'Time window for a --ref-video clip, as N:START-END in seconds (0-based N), e.g. --ref-video-trim 1:3-8 uses seconds 3–8 of the second clip. Only the window is sent. Must fit the model\'s per-clip cap (3s Omni Flash 1.1, 15s Hailuo 03 / Wan 3.0, 30s Seedance 2.0; 2-30s on video.seedance_2_5 / _flash, where every window shares the 30s pool)')
    .option('--ref-audio <urlOrPath...>', 'Reference audio URL(s), local paths or run ids — cite as Audio 1… (Hailuo 03, Wan 3.0) or @Audio1… (Seedance). Up to 3 on Hailuo 03 and Seedance 2.0 (2-15s each), 10 on video.seedance_2_5 (each 2-30s and ≤15 MB, 30s TOTAL across the pool), 5 on video.seedance_2_5_flash (same rules), 5 on Wan 3.0 (15s total), 10 on video.happy_wan* (cite as Audio 1…; none on Happy Wan Extend, which takes reference clips only), 5 on video.muse_video_2* (cite as @Audio1…; the first 30s of each is used). Gives a character a consistent voice. Needs at least one --ref-image or --ref-video alongside it (or, on Happy Wan Edit, the --source-video) — except on video.muse_video_2*, which takes it alone')
    .option('--keyframe <FRAME:urlOrPath>', 'Pin an image at a 24 fps frame index, e.g. --keyframe 0:start.png --keyframe 96:end.png (Flux 3 / Flux 3 Max keyframes-to-video; capabilities.keyframes). Repeatable', collect, [] as string[])
    .option('--draft-cache-url <url>', 'Flux 3 draft-enhance: the draft_cache_url a previous /draft run returned')
    .option('--file-url <urlOrPath>', 'Document to ground the clip on (Wan 3.0 reference-to-video; turns thinking on)')
    .option('--web-url <url>', 'Web page to ground the clip on (Wan 3.0 reference-to-video; turns thinking on)')
    .option('--lora <id[:scale]>', 'Trained video model (subject LoRA) from `genfire trained-models list`, optional :scale. Repeat for up to 3 (Hailuo 03)', collect, [] as string[])
    .option('--elements-file <path>', `Kling O3 / Kling 4.0 elements: JSON array of { frontal_image_url | video_url, reference_image_urls?, voice_id? } — up to 3 on Kling O3 (one with a video); up to ${KLING4_MAX_ELEMENTS} on ${KLING4_ALIAS} (up to ${KLING4_MAX_VIDEO_ELEMENTS} with a video), where an image element is a front + 1-3 extra angles (a lone image is used as its own view)`)
    .option('--multi-prompt <[SECONDS:]prompt>', `Kling O3 / Kling 4.0 multi-shot: one shot per flag, optional leading duration (1-15 s on Kling O3, 1-${KLING4_MAX_SHOT_SECONDS} s on ${KLING4_ALIAS}, whose shots add up to the clip — pass "" as the prompt there), e.g. --multi-prompt "5:she opens the door" --multi-prompt "he waves"`, collect, [] as string[])
    .option('--shot-type <type>', 'Kling O3 multi-shot mode: customize | intelligent')
    .option('--camera-path <preset>', `H3 Max Multi Angle camera move: ${CAMERA_PATH_IDS.join(', ')}`)
    .option('--camera-trajectory <file>', 'H3 Max Multi Angle explicit camera path: JSON array of 2-12 { time, azimuth, elevation, distance } keyframes')
    .option('--no-audio', 'Disable audio generation if the model supports it')
    .option('--bitrate <mode>', 'Output encode quality: standard or high (high = larger, higher-quality file at no extra cost). Seedance 2.0 Standard/Fast only — it has no effect on video.seedance_2_5 / _flash (not sent) or any other model (ignored by the API)')
    .option('--bitrate-mode <mode>', 'Alias of --bitrate (kept for scripts written before --bitrate existed)')
    .option('--draft', 'video.seedance_2_5 and video.kling_v4_5 (Kling 4.5 Preview) only (video.seedance_2_5_flash has no draft — the API refuses it): render a 480p PREVIEW (-r is ignored) — Seedance 2.5 at the 480p price, Kling 4.5 at its own draft rate (kling_v4_5_480p). Happy with it? `genfire generate draft-final <run_id>` renders that same shot in native 1080p at a direct render\'s price — Seedance 2.5 also `--resolution 4k`, within 7 days; Kling 4.5 1080p only, within 1 hour')
    .option('--task <task>', 'GENFIRE GENJUDO, video.seedance_2_5 and video.seedance_2_5_flash (faster and cheaper, 480p / 720p) only: reference (motion transfer — the --ref-video supplies the motion, --ref-image supplies who performs it; with ONE clip and -a / -d left off it MATCHES THE CLIP, its frame and its measured length), editing (video edit — re-light, swap, clean up the --ref-video itself; the output follows the source, so leave -a and -d off) or extension (continue the clip). editing and extension need exactly one --ref-video. A video.seedance_2_5 / _flash run with a --ref-video and no --task runs as reference. With ONE clip, reference and editing keep the clip\'s own sound (when it has a soundtrack and no --ref-audio is sent) unless you pass --no-keep-clip-audio or --no-audio. These are exactly the defaults the API applies to a one-clip run — never to two or more clips, never to extension — so leaving them to the CLI or the API renders the same clip. Recipes with the prompts written for you: genfire genjudo presets')
    .option('--keep-clip-audio', 'Genjudo (video.seedance_2_5 / _flash with a --ref-video): keep the CLIP\'S OWN SOUND. The clip goes in silent and its original audio is laid back on the result, instead of a generated soundtrack. The default for a ONE-clip --task reference (also when --task is omitted) or --task editing run whose clip has a soundtrack, when no --ref-audio is sent — as in the web Genjudo and the API. No effect on --task extension (the new seconds have no source audio)')
    .option('--no-keep-clip-audio', 'Genjudo: let the model make the soundtrack instead of keeping the clip\'s own — sends keep_source_audio false, so the API\'s keep-the-clip-sound default does not apply either (add --no-audio for a silent result)')
    .option('--style <style>', `H3 Max Styles look: ${H3_MAX_STYLE_IDS.join(', ')}. Runs on ${H3_MAX_STYLES_ALIAS} (picked for you when -m is omitted): 5-15s, fixed 768p with audio, one flat rate for every look. Optional --image first frame; no --end-image or references`)
    .option('--damage-level <level>', `With --style vhs only: tape wear, ${H3_MAX_DAMAGE_LEVELS.join(', ')} (default medium)`)
    .option('--insert-start <seconds>', `H3 Max Insert: second of --source-video where the NEW scene begins (≥${H3_MAX_INSERT_MIN_START_SECONDS}). Needs --insert-resume; runs on ${H3_MAX_INSERT_ALIAS} (picked for you when -m is omitted). The prompt and/or --ref-image (≤9) / --ref-video (≤3) describe the new scene; -d (5-13) is the new scene's length and the only seconds billed; the whole edited clip comes back`)
    .option('--insert-resume <seconds>', `H3 Max Insert: second where the original footage picks up again — after --insert-start, ≤${H3_MAX_INSERT_MAX_TIME_SECONDS} and before the clip ends (leave footage after it for the transition)`)
    .option('--no-color-match', 'H3 Max Insert: do not grade the new scene to the source (it is colour-matched by default)');
  return addGroundingOptions(cmd);
}

/** `N:START-END` → `{ index, start, end }`; index checked against the pool size. */
export function parseRefVideoTrims(specs: string[] | undefined, poolSize: number): Array<{ index: number; start: number; end: number }> {
  return (specs ?? []).map((spec) => {
    const m = /^(\d+):(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/.exec(spec.trim());
    if (!m) {
      throw new CliError(`--ref-video-trim "${spec}" must look like N:START-END (e.g. 1:3-8).`, 'invalid_reference_video_trim');
    }
    const index = Number(m[1]);
    const start = Number(m[2]);
    const end = Number(m[3]);
    if (index >= poolSize) {
      throw new CliError(`--ref-video-trim ${spec}: there is no --ref-video #${index} (0-based).`, 'invalid_reference_video_trim');
    }
    if (end <= start) {
      throw new CliError(`--ref-video-trim ${spec}: END must be after START.`, 'invalid_reference_video_trim');
    }
    return { index, start, end };
  });
}

// ─── Alibaba Happy Wan (video.happy_wan / _edit / _extend, + _prime tier) ────

const HAPPY_WAN_ALIAS = 'video.happy_wan';
/** The Prime tier — the only Happy Wan rows that render 4k / 4k_hdr. */
const HAPPY_WAN_PRIME_ALIAS = 'video.happy_wan_prime';
/** Happy Wan's longest single clip (and an Extend's longest new segment), seconds. */
const HAPPY_WAN_MAX_SECONDS = 45;
/** The Happy Wan row a model alias names (either tier: standard or Prime), or null. */
export function happyWanRow(model?: string): 'generate' | 'edit' | 'extend' | null {
  const m = /^video\.happy_wan(?:_prime)?(?:_(edit|extend))?$/.exec(String(model ?? '').trim().toLowerCase());
  if (!m) return null;
  return m[1] === 'edit' ? 'edit' : m[1] === 'extend' ? 'extend' : 'generate';
}

// ─── Meta Muse Video 2 (video.muse_video_2 / _edit / _extend) ───────────────
// Mirrored from backend/src/lib/models/museVideo2.ts, which this package
// cannot import. 720p only, 4-30 whole seconds (the API clamps), sound always
// generated — no audio toggle, so --no-audio is not sent. The main row takes
// text, a first frame, or references (up to 20 --ref-image / 5 --ref-audio /
// 5 --ref-video, cited @Image1 / @Audio1 / @Video1), its mode following the
// media. An end frame rides as a reference image (alone too) — the API adapts
// it, as it does audio-only references. _edit changes --source-video (@Video1;
// more clips follow from @Video2), _extend continues it (image / audio
// references allowed; only the new clip comes back).
export const MUSE_VIDEO2_ALIAS = 'video.muse_video_2';
const MUSE_VIDEO2_MAX_SECONDS = 30;

/** The Muse Video 2 row a model alias names, or null. Exact: never Muse Image (1 or 2). */
export function museVideo2Row(model?: string): 'generate' | 'edit' | 'extend' | null {
  const m = /^video\.muse_video_2(?:_(edit|extend))?$/.exec(String(model ?? '').trim().toLowerCase());
  if (!m) return null;
  return m[1] === 'edit' ? 'edit' : m[1] === 'extend' ? 'extend' : 'generate';
}

// ─── Kling 4.5 Preview (video.kling_v4_5) ───────────────────────────────────
// Text, or a first / last frame (--image, --end-image): 3-45 s whole seconds
// (the API clamps), 1080p, sound always generated — no audio toggle, so
// --no-audio is not sent. No references, elements or multi-shot (the API
// leaves them out). Exact match: never a Kling 4.0 alias, never a `kling`
// substring (isKling4Alias does not take it either).
export const KLING45_ALIAS = 'video.kling_v4_5';
const KLING45_MAX_SECONDS = 45;

/** Kling 4.5 Preview's public alias, and nothing else. */
export function isKling45Alias(model?: string): boolean {
  return String(model ?? '').trim().toLowerCase() === KLING45_ALIAS;
}

// ─── Kling 4.0 (video.kling_v4 / video.kling_v4_flash) ──────────────────────
// The API's seam limits, mirrored for the checks made before anything uploads.
const KLING4_ALIAS = 'video.kling_v4';
const KLING4_MAX_ELEMENTS = 7;
const KLING4_MAX_VIDEO_ELEMENTS = 3;
const KLING4_MAX_SHOT_SECONDS = 30;

/** Any Kling 4.0 alias (4.0 or Flash). */
export function isKling4Alias(model?: string): boolean {
  return /^video\.kling_v4(?:_flash)?$/.test(String(model ?? '').trim().toLowerCase());
}

/**
 * `[SECONDS:]prompt` → `{ prompt, duration? }` (Kling O3 wants the duration as
 * a string). Shots run 1-15 s on Kling O3 and 1-30 s on Kling 4.0 (`model`).
 */
export function parseMultiPrompt(specs: string[] | undefined, model?: string): Array<{ prompt: string; duration?: string }> | undefined {
  if (!specs || specs.length === 0) return undefined;
  const maxShotSeconds = isKling4Alias(model) ? KLING4_MAX_SHOT_SECONDS : 15;
  return specs.map((spec) => {
    const m = /^(\d{1,2})\s*:\s*([\s\S]+)$/.exec(spec);
    if (m) {
      const seconds = Number(m[1]);
      if (seconds < 1 || seconds > maxShotSeconds) {
        throw new CliError(`--multi-prompt "${spec}": shot duration must be 1-${maxShotSeconds} seconds.`, 'invalid_multi_prompt');
      }
      return { prompt: m[2].trim(), duration: String(seconds) };
    }
    if (!spec.trim()) throw new CliError('--multi-prompt needs a prompt.', 'invalid_multi_prompt');
    return { prompt: spec.trim() };
  });
}

/** `--insert-start` / `--insert-resume` → seconds, clip-independent bounds checked; undefined when neither was passed. */
export function parseInsertWindow(opts: Pick<VideoFlags, 'insertStart' | 'insertResume' | 'sourceVideo'>): { start: number; resume: number } | undefined {
  if (opts.insertStart === undefined && opts.insertResume === undefined) return undefined;
  if (opts.insertStart === undefined || opts.insertResume === undefined) {
    throw new CliError('--insert-start and --insert-resume are the two edit points of H3 Max Insert — pass both.', 'insert_window_required');
  }
  const start = num(opts.insertStart.replace(/s$/i, ''), '--insert-start', { min: H3_MAX_INSERT_MIN_START_SECONDS, max: H3_MAX_INSERT_MAX_TIME_SECONDS })!;
  const resume = num(opts.insertResume.replace(/s$/i, ''), '--insert-resume', { min: H3_MAX_INSERT_MIN_START_SECONDS, max: H3_MAX_INSERT_MAX_TIME_SECONDS })!;
  if (resume <= start) {
    throw new CliError(`--insert-resume (${resume}) must be later than --insert-start (${start}).`, 'invalid_insert_window');
  }
  if (!opts.sourceVideo) {
    throw new CliError('H3 Max Insert cuts a new scene into an existing clip — pass it with --source-video.', 'source_video_url_required');
  }
  return { start, resume };
}

/**
 * H3 Max Recast's input shape, refused locally before anything uploads: the
 * clip and at least one cast photo are both required (there is no text or
 * image mode to fall back on), the cast caps at 4, and it has no reference
 * clip / audio pool or start frame. A no-op for every other model.
 */
export function validateRecastFlags(opts: VideoFlags): void {
  if (!isH3MaxRecastAlias(opts.model)) return;
  if (!opts.sourceVideo) {
    throw new CliError('H3 Max Recast recasts the people in an existing clip — pass it with --source-video (5-30s).', 'source_video_url_required');
  }
  if (opts.image || opts.startImage || opts.endImage || opts.firstFrame || opts.lastFrame) {
    throw new CliError('H3 Max Recast takes the new people\'s photos as --ref-image, not as a start / end frame.', 'unsupported_input_combination');
  }
  const cast = opts.refImage?.length ?? 0;
  if (cast === 0) {
    throw new CliError('H3 Max Recast needs a photo of each new person — pass 1-4 with --ref-image (photo 1 replaces the leftmost main person).', 'reference_image_urls_required');
  }
  if (cast > H3_MAX_RECAST_MAX_REFERENCE_IMAGES) {
    throw new CliError(`H3 Max Recast takes up to ${H3_MAX_RECAST_MAX_REFERENCE_IMAGES} people (one --ref-image each) — remove ${cast - H3_MAX_RECAST_MAX_REFERENCE_IMAGES}.`, 'invalid_reference_image_urls');
  }
  if (opts.refVideo?.length || opts.refAudio?.length) {
    throw new CliError('H3 Max Recast takes cast photos only — no --ref-video or --ref-audio (the clip keeps its own sound).', 'unsupported_reference_media');
  }
  // Spelled as the API lists it (`limits.resolutions`, lower-case) — that is
  // what the body sends and what the API checks.
  const resolution = opts.resolution?.trim();
  if (resolution !== undefined && !(H3_MAX_RECAST_RESOLUTIONS as readonly string[]).includes(resolution)) {
    throw new CliError(`H3 Max Recast renders ${H3_MAX_RECAST_RESOLUTIONS.join(' or ')} (got "${opts.resolution}").`, 'invalid_resolution');
  }
}

/**
 * H3 Max Relight's input shape, refused locally before anything uploads: the
 * clip and ONE lighting image (--ref-image, or --image) are both required, and
 * it has no reference clip / audio pool. A no-op for every other model.
 */
export function validateRelightFlags(opts: VideoFlags): void {
  if (!isH3MaxRelightAlias(opts.model)) return;
  if (!opts.sourceVideo) {
    throw new CliError('H3 Max Relight relights an existing clip — pass it with --source-video (up to 15s; a longer clip uses its first 15s).', 'source_video_url_required');
  }
  const lights = (opts.refImage?.length ?? 0) + (opts.image ? 1 : 0);
  if (lights === 0) {
    throw new CliError('H3 Max Relight needs a lighting image — pass ONE with --ref-image (a sphere render of the light you want).', 'reference_image_urls_required');
  }
  if (lights > 1) {
    throw new CliError('H3 Max Relight takes ONE lighting image (--ref-image or --image, not both / not several).', 'invalid_reference_image_urls');
  }
  if (opts.refVideo?.length || opts.refAudio?.length) {
    throw new CliError('H3 Max Relight takes one lighting image only — no --ref-video or --ref-audio (the clip keeps its own sound).', 'unsupported_reference_media');
  }
  const resolution = opts.resolution?.trim();
  if (resolution !== undefined && !(H3_MAX_RELIGHT_RESOLUTIONS as readonly string[]).includes(resolution)) {
    throw new CliError(`H3 Max Relight renders ${H3_MAX_RELIGHT_RESOLUTIONS.join(', ')} (got "${opts.resolution}").`, 'invalid_resolution');
  }
}

/** Validation that needs no network — runs before anything is uploaded. */
export function validateVideoFlags(opts: VideoFlags): void {
  validateRecastFlags(opts);
  validateRelightFlags(opts);
  const style = opts.style !== undefined ? normalizeVideoStyle(opts.style) : undefined;
  if (opts.style !== undefined && !style) {
    throw new CliError(`--style must be one of: ${H3_MAX_STYLE_IDS.join(', ')} (got "${opts.style}").`, 'invalid_video_style');
  }
  const damage = opts.damageLevel?.trim().toLowerCase();
  if (damage !== undefined && !(H3_MAX_DAMAGE_LEVELS as readonly string[]).includes(damage)) {
    throw new CliError(`--damage-level must be one of: ${H3_MAX_DAMAGE_LEVELS.join(', ')}.`, 'invalid_damage_level');
  }
  if (damage !== undefined && style !== 'vhs') {
    throw new CliError('--damage-level is the VHS tape wear — pass it with --style vhs.', 'unsupported_damage_level');
  }
  // The end frame is where an image-to-video clip lands — without a start
  // frame there is nothing to interpolate from. Kling 4.0 (not Flash) also
  // takes an end frame beside references, where the start is optional.
  const kling4EndBesideReferences = String(opts.model ?? '').trim().toLowerCase() === KLING4_ALIAS
    && Boolean(opts.refImage?.length || opts.refVideo?.length || opts.elementsFile);
  // Happy Wan takes a last frame ALONE (image-to-video) and beside anything
  // else (it rides as the next reference image) — the API adapts it.
  const hwRow = happyWanRow(opts.model);
  // Kling 4.5 Preview takes an end frame ALONE too (its image-to-video); Muse
  // Video 2 sends it as a reference image, alone or beside anything.
  const museRow = museVideo2Row(opts.model);
  if (opts.endImage && !opts.image && !opts.startImage && !kling4EndBesideReferences && !hwRow && !isKling45Alias(opts.model) && !museRow) {
    throw new CliError(
      '--end-image is the LAST frame of an image-to-video clip. Pair it with --image (or --start-image on Kling O3 / Kling 4.0), or on video.kling_v4 send it beside --ref-image / --ref-video / --elements-file.',
      'missing_start_frame'
    );
  }
  if (Boolean(opts.firstFrame) !== Boolean(opts.lastFrame)) {
    throw new CliError('--first-frame and --last-frame must be passed together.', 'invalid_first_last_frame');
  }
  // A Happy Wan Edit / Extend source IS the visual reference ("Video 1").
  // Muse Video 2 takes reference audio alone (its reference-to-video does).
  if (opts.refAudio?.length && !opts.refImage?.length && !opts.refVideo?.length
    && !((hwRow === 'edit' || hwRow === 'extend') && opts.sourceVideo) && !museRow) {
    throw new CliError(
      '--ref-audio cannot be the only reference. Add at least one --ref-image or --ref-video.',
      'invalid_reference_audio'
    );
  }
  const bitrate = opts.bitrate ?? opts.bitrateMode;
  if (bitrate && bitrate !== 'standard' && bitrate !== 'high') {
    throw new CliError('--bitrate must be standard or high.', 'invalid_bitrate_mode');
  }
  // --bitrate on video.seedance_2_5 (no encode setting) is simply not sent —
  // see buildVideoRequest — and the API ignores it on every other model
  // without the capability; neither value is refused (owner decision
  // 2026-10-12). --image beside reference media on 2.5 is not refused either:
  // the API folds the image into the reference images as the next @ImageN.
  const task = oneOf(opts.task, VIDEO_TASKS, '--task');
  if ((task === 'editing' || task === 'extension') && !opts.refVideo?.length) {
    throw new CliError(
      `--task ${task} works on an existing clip. Pass it with --ref-video (and cite it as @Video1 in the prompt).`,
      'task_requires_reference_video'
    );
  }
  // The API refuses more than one (task_requires_one_reference_video) — after
  // every clip was uploaded. Same rule, before anything is.
  if ((task === 'editing' || task === 'extension') && (opts.refVideo?.length ?? 0) > 1) {
    throw new CliError(
      `--task ${task} works on ONE clip at a time — pass a single --ref-video (got ${opts.refVideo!.length}).`,
      'task_requires_one_reference_video'
    );
  }
  if (opts.keepClipAudio === true) {
    if (!isGenjudoModel(opts.model)) {
      throw new CliError(`--keep-clip-audio is a Genjudo option — run it on -m ${GENJUDO_MODEL} (or ${GENJUDO_FLASH_MODEL}).`, 'unsupported_genjudo_option');
    }
    if (!opts.refVideo?.length) {
      throw new CliError('--keep-clip-audio keeps a clip\'s own sound — pass the clip with --ref-video.', 'keep_clip_audio_requires_reference_video');
    }
    // On --task extension it has no effect (the new seconds have no source
    // sound): not refused, and not sent (genjudoFields) — the API ignores it too.
  }
  oneOf(opts.shotType, ['customize', 'intelligent'], '--shot-type');
  oneOf(opts.cameraPath, CAMERA_PATH_IDS, '--camera-path');
  if (opts.cameraPath && opts.cameraTrajectory) {
    throw new CliError('Pass --camera-path OR --camera-trajectory, not both.', 'invalid_camera_trajectory');
  }
  // Happy Wan runs up to 45 s (the API clamps it into 2-45), Kling 4.5 too
  // (3-45); 30 elsewhere — Muse Video 2 included (the API clamps 1-3 to 4).
  num(opts.duration, '--duration', { int: true, min: 1, max: hwRow ? HAPPY_WAN_MAX_SECONDS : isKling45Alias(opts.model) ? KLING45_MAX_SECONDS : museVideo2Row(opts.model) ? MUSE_VIDEO2_MAX_SECONDS : 30 });
  const insertWindow = parseInsertWindow(opts);
  if (opts.colorMatch === false && !insertWindow) {
    throw new CliError('--no-color-match is an H3 Max Insert setting — pass it with --insert-start / --insert-resume.', 'unsupported_color_match');
  }
  parseRefVideoTrims(opts.refVideoTrim, opts.refVideo?.length ?? 0);
  num(opts.sourceTrimStart, '--source-trim-start');
  num(opts.sourceTrimDuration, '--source-trim-duration');
  parseMultiPrompt(opts.multiPrompt, opts.model);
  parseLoraSpecs(opts.lora, '--lora', 3);
  for (const spec of opts.keyframe ?? []) {
    if (!/^\d+:.+$/.test(spec)) {
      throw new CliError(`--keyframe "${spec}" must look like FRAME:urlOrPath (e.g. 0:start.png).`, 'invalid_keyframes');
    }
  }
}

// ─── Genfire Genjudo defaults (video.seedance_2_5 / _flash + --task) ─────────

const GENJUDO_MODEL = 'video.seedance_2_5';
// Seedance 2.5's speed tier: the same request shape, `task` and one-clip
// defaults (the API gates both on the 2.5 engine family), at 480p / 720p with
// smaller reference pools and no draft. Everything below treats it as 2.5.
const GENJUDO_FLASH_MODEL = 'video.seedance_2_5_flash';
/**
 * Seedance 2.6 (admins first — the API treats it as unknown until it is
 * launched): 2.5's successor with the same request shape, `task` and one-clip
 * defaults (the API gates them on the 2.5-shaped family), at 720p / 1080p /
 * 4k with no draft. Everything below treats it as 2.5.
 */
export const SEEDANCE_26_ALIAS = 'video.seedance_2_6';
/**
 * Seedance 2.6 Flash (its own launch flag, admins first; Atlas only): 2.6's
 * request shape, `task` and one-clip defaults at 720p / 1080p, smaller
 * reference pools, no draft. Everything below treats it as 2.5 too.
 */
export const SEEDANCE_26_FLASH_ALIAS = 'video.seedance_2_6_flash';
const GENJUDO_MODELS: ReadonlySet<string> = new Set([GENJUDO_MODEL, GENJUDO_FLASH_MODEL, SEEDANCE_26_ALIAS, SEEDANCE_26_FLASH_ALIAS]);
// Shortest / longest single Seedance 2.5 pass — the web Genjudo's
// GEDI_MIN/MAX_DURATION_SECONDS (frontend buildGediRequest). Flash shares both.
const GENJUDO_MIN_SECONDS = 4;
const GENJUDO_MAX_SECONDS = 30;

export function isGenjudoModel(model?: string): boolean {
  return GENJUDO_MODELS.has(String(model ?? '').trim().toLowerCase());
}

/**
 * The task a Seedance 2.5 run with a clip actually RUNS: `--task`, or —
 * omitted — `reference`, the default the API leaves to the model (it sends
 * no task and the model applies "reference"). So every Genjudo default below
 * treats "no --task" exactly like `--task reference`. Undefined off Genjudo.
 */
function genjudoTask(opts: VideoFlags): string | undefined {
  if (!isGenjudoModel(opts.model) || !opts.refVideo?.length) return undefined;
  return opts.task?.trim().toLowerCase() || 'reference';
}

/**
 * The task of a ONE-clip Genjudo run the API applies its defaults to —
 * video.seedance_2_5, EXACTLY one --ref-video, `reference` (or no --task) or
 * `editing`. Undefined otherwise: two or more clips and extension get the
 * plain API defaults (16:9, 5 s, a generated soundtrack), and so get nothing
 * filled in here either.
 */
function genjudoDefaultTask(opts: VideoFlags): 'reference' | 'editing' | undefined {
  const task = genjudoTask(opts);
  if ((opts.refVideo?.length ?? 0) !== 1) return undefined;
  return task === 'reference' || task === 'editing' ? task : undefined;
}

/**
 * "Match the clip" length — the web's gediAutoDurationSeconds and the API's:
 * the clip's seconds rounded UP, clamped to what one pass renders (4-30),
 * whether or not its own sound is laid back on. A run that follows the clip
 * renders a whole-second length the provider picks (live 2026-10-12: a 4.5 s
 * window rendered 5.06 s), so rounding up bills what renders. Trade-off: a
 * kept soundtrack can end up to a second before the last frame.
 */
export function matchClipSeconds(clipSeconds: number): number {
  // Capped and rounded to the millisecond FIRST, exactly like the backend
  // (referenceVideoTrim seedance25FollowSourceBillableSeconds): a 1.1–16.1
  // window is 15.000…2 in floats, and ceiling that would send 16 for a 15 s clip.
  const clip = Math.round(Math.min(clipSeconds, GENJUDO_MAX_SECONDS) * 1000) / 1000;
  return Math.min(GENJUDO_MAX_SECONDS, Math.max(GENJUDO_MIN_SECONDS, Math.ceil(clip)));
}

/**
 * The Genjudo fields the web sends and the API ALSO defaults on its own —
 * filled in here under exactly the API's conditions, so the CLI renders the
 * same clip against a server that applies them and one that does not yet, and
 * the cost and generate bodies stay identical (both are built here):
 *   - ONE clip, reference (or no --task) or editing (genjudoDefaultTask):
 *     the frame follows the clip (`aspect_ratio: auto`) unless -a was passed;
 *   - ONE clip, reference, no -d, -a left off or auto: "Match the clip" — its
 *     measured length (the trimmed window when trimmed) plus `follow_source`;
 *   - ONE clip, reference / editing, no --keep-clip-audio / --no-keep-clip-
 *     audio / --no-audio, no --ref-audio, and a clip with a soundtrack: its
 *     own sound (`keep_source_audio`, the generated track off).
 * Two or more clips and extension get none of these, as from the API. The
 * clip is probed (the free POST /media/inspect) only when a default depends
 * on it. An unmeasurable clip fails a length match; when only the sound
 * depended on the probe, the sound fields are left to the API, which applies
 * the same rule to its own measurement. Explicit flags are sent as given —
 * `--no-keep-clip-audio` as `keep_source_audio: false`, or the API's default
 * would put the clip's sound back on (never on extension, where it has no effect).
 */
async function genjudoFields(
  opts: VideoFlags,
  referenceVideoUrls: string[] | undefined,
  trims: Array<{ index: number; start: number; end: number }>,
  inspectMedia: MediaInspector | undefined
): Promise<Record<string, unknown>> {
  const task = genjudoTask(opts);
  if (!task || !referenceVideoUrls?.length) return {};
  const fields: Record<string, unknown> = {};
  if (task !== 'extension' && opts.keepClipAudio === false) fields.keep_source_audio = false;
  // Never on extension, where it has no effect: sending it there would also
  // turn the generated soundtrack off and leave the new seconds silent.
  if (task !== 'extension' && opts.keepClipAudio === true) {
    fields.keep_source_audio = true;
    fields.generate_audio = false;
  }
  const defaultTask = genjudoDefaultTask(opts);
  if (!defaultTask) return fields;

  if (opts.aspectRatio === undefined) fields.aspect_ratio = 'auto';
  const followsClip = opts.aspectRatio === undefined || opts.aspectRatio.trim().toLowerCase() === 'auto';
  const matchLength = defaultTask === 'reference' && opts.duration === undefined && followsClip;
  const soundByDefault = opts.keepClipAudio === undefined && opts.audio !== false && !opts.refAudio?.length;
  if (!matchLength && !soundByDefault) return fields;

  let reason = '';
  const probe = inspectMedia
    ? await inspectMedia(referenceVideoUrls[0]).catch((err: unknown) => {
        reason = ` (${err instanceof Error ? err.message : String(err)})`;
        return null;
      })
    : null;
  if (soundByDefault && probe && probe.hasAudio !== false) {
    fields.keep_source_audio = true;
    fields.generate_audio = false;
  }
  if (matchLength) {
    const full = Number(probe?.durationSeconds);
    if (!Number.isFinite(full) || full <= 0) {
      throw new CliError(
        `Could not measure the --ref-video to match its length${reason}. Pass -d <seconds> (4-30) to set the length yourself.`,
        'reference_video_unmeasured'
      );
    }
    const trim = trims.find((t) => t.index === 0);
    const seconds = trim ? Math.max(0, Math.min(trim.end, full) - Math.min(trim.start, full)) : full;
    fields.duration = matchClipSeconds(seconds);
    fields.follow_source = true;
  }
  return fields;
}

async function resolveAll(entries: string[] | undefined, resolveMedia: MediaResolver): Promise<string[] | undefined> {
  if (!entries || entries.length === 0) return undefined;
  return Promise.all(entries.map((entry) => resolveMedia(entry)));
}

/**
 * The `/v1/videos/generations` body (minus `prompt` and the run-scoping
 * fields). `genfire cost video` posts the same object to
 * /v1/models/estimate-cost, so the routing (t2v / i2v / ref / edit / Genjudo
 * video-ref) and the quote fingerprint match the real submit.
 */
export async function buildVideoRequest(
  opts: VideoFlags,
  resolveMedia: MediaResolver,
  context: { inspectMedia?: MediaInspector } = {}
): Promise<Record<string, unknown>> {
  validateVideoFlags(opts);
  const style = opts.style !== undefined ? normalizeVideoStyle(opts.style) : undefined;
  const insertWindow = parseInsertWindow(opts);

  const [referenceImageUrls, referenceVideoUrls, referenceAudioUrls] = await Promise.all([
    resolveAll(opts.refImage, resolveMedia),
    resolveAll(opts.refVideo, resolveMedia),
    resolveAll(opts.refAudio, resolveMedia)
  ]);
  const trims = parseRefVideoTrims(opts.refVideoTrim, referenceVideoUrls?.length ?? 0);

  const keyframes = opts.keyframe && opts.keyframe.length > 0
    ? await Promise.all(opts.keyframe.map(async (spec) => {
        const idx = spec.indexOf(':');
        return { frame_index: Number(spec.slice(0, idx)), image_url: await resolveMedia(spec.slice(idx + 1)) };
      }))
    : undefined;

  let elements: unknown;
  if (opts.elementsFile) {
    elements = await readJsonFile(opts.elementsFile, '--elements-file');
    // Kling 4.0 takes up to 7 (the API refuses a 4th element video, or any on
    // Flash); Kling O3 — and an unnamed model — 3.
    const maxElements = isKling4Alias(opts.model) ? KLING4_MAX_ELEMENTS : 3;
    if (!Array.isArray(elements) || elements.length === 0 || elements.length > maxElements) {
      throw new CliError(
        isKling4Alias(opts.model)
          ? `--elements-file must hold a JSON array of 1-${KLING4_MAX_ELEMENTS} Kling 4.0 element objects.`
          : '--elements-file must hold a JSON array of 1-3 Kling O3 element objects (up to 7 on video.kling_v4).',
        'invalid_elements'
      );
    }
  }
  let cameraTrajectory: unknown;
  if (opts.cameraTrajectory) {
    cameraTrajectory = await readJsonFile(opts.cameraTrajectory, '--camera-trajectory');
    if (!Array.isArray(cameraTrajectory) || cameraTrajectory.length < 2 || cameraTrajectory.length > 12) {
      throw new CliError('--camera-trajectory must hold a JSON array of 2-12 { time, azimuth, elevation, distance } keyframes.', 'invalid_camera_trajectory');
    }
  }

  const one = async (value: string | undefined) => (value ? resolveMedia(value) : undefined);
  const genjudo = await genjudoFields(opts, referenceVideoUrls, trims, context.inspectMedia);
  return compact({
    // A style, and an insert window, each have one engine; everything else
    // keeps the API default.
    model: opts.model ?? (style ? H3_MAX_STYLES_ALIAS : insertWindow ? H3_MAX_INSERT_ALIAS : undefined),
    aspect_ratio: opts.aspectRatio ?? genjudo.aspect_ratio,
    duration: num(opts.duration, '--duration', { int: true }) ?? genjudo.duration,
    resolution: opts.resolution,
    image_url: await one(opts.image),
    start_image_url: await one(opts.startImage),
    end_image_url: await one(opts.endImage),
    first_frame_url: await one(opts.firstFrame),
    last_frame_url: await one(opts.lastFrame),
    source_video_url: await one(opts.sourceVideo),
    // The source's window — the API folds it into the source's
    // reference_video_trims entry on a Kling 4 edit (cut and billed with the
    // other clips). Built here so `cost video` quotes the window `generate
    // video` sends; without a source there is nothing to window, so nothing
    // is sent (never refused).
    video_trim_start: opts.sourceVideo ? num(opts.sourceTrimStart, '--source-trim-start') : undefined,
    video_trim_duration: opts.sourceVideo ? num(opts.sourceTrimDuration, '--source-trim-duration') : undefined,
    reference_image_urls: referenceImageUrls,
    reference_video_urls: referenceVideoUrls,
    reference_video_trims: trims.length > 0 ? trims : undefined,
    reference_audio_urls: referenceAudioUrls,
    keyframes,
    draft_cache_url: opts.draftCacheUrl,
    file_url: await one(opts.fileUrl),
    web_url: opts.webUrl,
    loras: parseLoraSpecs(opts.lora, '--lora', 3),
    elements,
    multi_prompt: parseMultiPrompt(opts.multiPrompt, opts.model),
    shot_type: opts.shotType?.trim().toLowerCase(),
    camera_path: opts.cameraPath?.trim().toLowerCase(),
    camera_trajectory: cameraTrajectory,
    // Only an explicit opt-out is sent. The API defaults to audio on, and the
    // quote fingerprint keys generate_audio only when it is a boolean — so
    // sending `true` by default made every default quote unspendable. Kling
    // 4.0 has no audio toggle at all (the API ignores it), so --no-audio is
    // not sent there — nor on Kling 4.5 or Muse Video 2, whose sound is always
    // generated.
    generate_audio: isKling4Alias(opts.model) || isKling45Alias(opts.model) || museVideo2Row(opts.model) ? undefined : opts.audio === false ? false : genjudo.generate_audio,
    // video.seedance_2_5 / _flash have no encode setting: --bitrate has no effect there,
    // so it is not sent (the same body for `cost video` and `generate video`).
    bitrate_mode: isGenjudoModel(opts.model) ? undefined : (opts.bitrate ?? opts.bitrateMode),
    task: opts.task?.trim().toLowerCase(),
    // Genjudo: the clip's own sound back on the result, and "Match the clip".
    // Sent only when they apply — the API 400s both on any other model.
    keep_source_audio: genjudo.keep_source_audio,
    follow_source: genjudo.follow_source,
    // Only when set: the API keys `draft` into the quote fingerprint only
    // when sent, so an absent flag keeps every non-draft quote spendable.
    draft: opts.draft ? true : undefined,
    // Same rule for Happy Wan Prime's 4K HDR switch: sent only with --hdr.
    // -r 4k_hdr goes as given in `resolution`; the API reads either spelling.
    hdr: opts.hdr ? true : undefined,
    video_style: style,
    damage_level: opts.damageLevel?.trim().toLowerCase(),
    insert_start_time: insertWindow?.start,
    insert_resume_time: insertWindow?.resume,
    // Only the explicit opt-out is sent: the API defaults to true, and any
    // other model 400s a color_match it was sent.
    color_match: opts.colorMatch === false ? false : undefined,
    ...(await buildGrounding(opts, resolveMedia))
  });
}

/**
 * `genfire cost video -n` → the `count` the estimate is sent, or undefined
 * when -n was not passed. Sent as given on every model: video.seedance_2_5
 * renders ONE video per request and the API clamps a count above 1 to 1
 * (quoting one video) rather than refusing it (owner decision 2026-10-12).
 */
export function videoEstimateCount(_model: string | undefined, count: string | undefined): number | undefined {
  return num(count, '--count', { int: true });
}

// ─── Seedance 2.5 / Kling 4.5 draft → 1080p (Seedance also 4k) final ─────────

/**
 * The /v1 path of a draft's 1080p / 4k final (or its estimate). Takes the draft's
 * run id (`run_…`, or a `dash_video_…` id from `genfire runs list`) or its
 * output video_id — whatever `generate video --draft` printed.
 */
export function draftFinalPath(draftId: string, estimate = false): string {
  const id = String(draftId ?? '').trim();
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new CliError('Pass the draft\'s run id (run_…) from `genfire generate video --draft`, or its output video_id.', 'invalid_draft_id');
  }
  return `/videos/generations/${encodeURIComponent(id)}/final${estimate ? '/estimate' : ''}`;
}

/**
 * The body of a draft-final render or estimate: `resolution` only when sent
 * (the API reads `4k` / `2160p` as 4k and anything else as the 1080p default,
 * and a Kling 4.5 final is 1080p whatever is sent, so it is passed through,
 * not validated here), `project_id` on a render.
 */
export function draftFinalBody(opts: { resolution?: string; project?: string }): Record<string, string> {
  const resolution = typeof opts.resolution === 'string' ? opts.resolution.trim() : '';
  return {
    ...(resolution ? { resolution } : {}),
    ...(opts.project ? { project_id: opts.project } : {}),
  };
}

// ─── Speech ──────────────────────────────────────────────────────────────────

export interface SpeechExtraFlags {
  influencer?: string;
  dialogueFile?: string;
  stability?: string;
  voiceSettings?: string;
}

/**
 * The speech fields beyond plain text + voice: an influencer `mention`, a
 * multi-voice `dialogue`, and the ElevenLabs voice tuning. Shared with
 * `genfire cost speech` because `dialogue` changes both the price (dialogue
 * rate, characters summed across lines) and the quote fingerprint.
 */
export async function buildSpeechExtras(text: string | undefined, opts: SpeechExtraFlags): Promise<Record<string, unknown>> {
  let dialogue: Array<{ text: string; voice_id: string }> | undefined;
  if (opts.dialogueFile) {
    const parsed = await readJsonFile(opts.dialogueFile, '--dialogue-file');
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new CliError('--dialogue-file must hold a non-empty JSON array of { text, voice_id } lines.', 'invalid_dialogue');
    }
    dialogue = parsed.map((line: any, i: number) => {
      if (!line || typeof line.text !== 'string' || !line.text.trim() || typeof line.voice_id !== 'string' || !line.voice_id.trim()) {
        throw new CliError(`--dialogue-file line ${i} needs a non-empty text and voice_id.`, 'invalid_dialogue');
      }
      return { text: line.text, voice_id: line.voice_id };
    });
    if (text) {
      throw new CliError('Pass the text OR --dialogue-file, not both.', 'invalid_arguments');
    }
  } else if (!text) {
    throw new CliError('Provide the text to speak, or --dialogue-file.', 'missing_text');
  }

  let mention: { influencer_id?: string; handle?: string } | undefined;
  if (opts.influencer) {
    const value = opts.influencer.trim();
    mention = value.startsWith('@') ? { handle: value.slice(1) } : { influencer_id: value };
  }

  let voiceSettings: unknown;
  if (opts.voiceSettings) {
    try {
      voiceSettings = JSON.parse(opts.voiceSettings);
    } catch (err) {
      throw new CliError(`--voice-settings is not valid JSON: ${(err as Error).message}`, 'invalid_option');
    }
    if (!voiceSettings || typeof voiceSettings !== 'object' || Array.isArray(voiceSettings)) {
      throw new CliError('--voice-settings must be a JSON object.', 'invalid_option');
    }
  }

  return compact({
    dialogue,
    mention,
    stability: num(opts.stability, '--stability', { min: 0, max: 1 }),
    voice_settings: voiceSettings
  });
}

// ─── Music (ElevenLabs 2026-11 extras) ──────────────────────────────────────

export const MUSIC_GENERATION_MODES = ['track', 'loop', 'ambience'] as const;
export const MUSIC_CONDITION_STRENGTHS = ['low', 'medium', 'high', 'xhigh'] as const;

export interface MusicExtraFlags {
  vocal?: string;
  vocalStrength?: string;
  generationMode?: string;
  phoneticNames?: boolean;
  waveform?: boolean;
  referenceAudio?: string;
  referenceStartMs?: string;
  conditionStrength?: string;
  addSfx?: boolean;
  separateTracks?: boolean;
  useAudioAsReference?: boolean;
  /** Models that take them (see `genfire models get <model>`): a melody to follow, and the singer's gender. */
  melodyAudio?: string;
  vocalGender?: string;
}

export const MUSIC_VOCAL_GENDERS = ['female', 'male'] as const;

/**
 * The 2026-11 ElevenLabs music fields of `genfire generate music`, as wire
 * fields. Pure (the reference audio is resolved by the caller, since it may
 * upload). Typos fail here, before any upload; values the API adapts (a
 * strength above 2, a long lyric sheet) are left for the API to adapt.
 */
export function buildMusicExtraFields(opts: MusicExtraFlags, context: { hasVideo: boolean }): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (opts.vocal !== undefined) {
    const vocal = opts.vocal.trim();
    if (!vocal) throw new CliError('--vocal needs an id (see `genfire vocals list`).', 'invalid_vocal');
    out.finetune_id = vocal;
  }
  if (opts.vocalStrength !== undefined) {
    if (!out.finetune_id) throw new CliError('--vocal-strength needs --vocal.', 'invalid_arguments');
    const strength = Number(opts.vocalStrength);
    if (!Number.isFinite(strength)) throw new CliError(`Invalid --vocal-strength: ${opts.vocalStrength}. Use a number 0-2.`, 'invalid_vocal_strength');
    out.finetune_strength = strength;
  }
  if (opts.generationMode !== undefined) {
    const mode = opts.generationMode.trim().toLowerCase();
    if (!(MUSIC_GENERATION_MODES as readonly string[]).includes(mode)) {
      throw new CliError(`Invalid --generation-mode: ${opts.generationMode}. Use ${MUSIC_GENERATION_MODES.join(', ')}.`, 'invalid_generation_mode');
    }
    out.generation_mode = mode;
  }
  if (opts.phoneticNames) out.use_phonetic_names = true;
  if (opts.waveform) out.with_waveform = true;
  if (opts.vocalGender !== undefined) {
    const gender = opts.vocalGender.trim().toLowerCase();
    if (!(MUSIC_VOCAL_GENDERS as readonly string[]).includes(gender)) {
      throw new CliError(`Invalid --vocal-gender: ${opts.vocalGender}. Use ${MUSIC_VOCAL_GENDERS.join(' or ')}.`, 'invalid_vocal_gender');
    }
    out.vocal_gender = gender;
  }
  if (opts.melodyAudio !== undefined && context.hasVideo) {
    throw new CliError('--melody-audio is for prompt / lyrics mode, not --video.', 'invalid_arguments');
  }
  if (opts.referenceAudio !== undefined && context.hasVideo) {
    throw new CliError('--reference-audio is for prompt / plan mode; with --video use --use-audio-as-reference.', 'invalid_arguments');
  }
  if (opts.referenceStartMs !== undefined) {
    if (!opts.referenceAudio) throw new CliError('--reference-start-ms needs --reference-audio.', 'invalid_arguments');
    const startMs = Number(opts.referenceStartMs);
    if (!Number.isInteger(startMs) || startMs < 0) {
      throw new CliError(`Invalid --reference-start-ms: ${opts.referenceStartMs}. Use a whole number of ms, 0 or more.`, 'invalid_reference_start');
    }
    out.reference_start_ms = startMs;
  }
  if (opts.conditionStrength !== undefined) {
    if (!opts.referenceAudio) throw new CliError('--condition-strength needs --reference-audio.', 'invalid_arguments');
    const level = opts.conditionStrength.trim().toLowerCase();
    if (!(MUSIC_CONDITION_STRENGTHS as readonly string[]).includes(level)) {
      throw new CliError(`Invalid --condition-strength: ${opts.conditionStrength}. Use ${MUSIC_CONDITION_STRENGTHS.join(', ')}.`, 'invalid_condition_strength');
    }
    out.condition_strength = level;
  }
  const videoOnly: Array<[keyof MusicExtraFlags, string, string]> = [
    ['addSfx', '--add-sfx', 'add_sfx'],
    ['separateTracks', '--separate-tracks', 'separate_tracks'],
    ['useAudioAsReference', '--use-audio-as-reference', 'use_audio_as_reference'],
  ];
  for (const [flag, name, field] of videoOnly) {
    if (!opts[flag]) continue;
    if (!context.hasVideo) throw new CliError(`${name} needs --video (video-to-music).`, 'invalid_arguments');
    out[field] = true;
  }
  // --separate-tracks without --add-sfx is sent as-is: the API ignores it and
  // says so in output.notes (adapt, don't refuse).
  return out;
}
