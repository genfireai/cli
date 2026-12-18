import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import {
  buildImageRequest,
  buildSpeechExtras,
  buildVectorizeRequest,
  buildVideoRequest,
  draftFinalPath,
  looksLikePrompt,
  matchClipSeconds,
  parseLoraSpecs,
  parseMultiPrompt,
  recoverTrailingPrompt,
  validateVideoFlags,
  VIDEO_VARIADIC_FLAGS,
  videoEstimateCount
} from './generationRequests.js';
import { registerGenerateCommands } from './commands/generate.js';
import { registerCostCommand } from './commands/cost.js';

// A quote from `genfire cost` is only spendable on `genfire generate` when both
// bodies carry the same price inputs spelled the same way — the API hashes the
// RAW body on both sides (PublicApiQuoteService.quoteInputsFor). These tests
// drive the real commander wiring for both commands against a stubbed fetch
// and require the two bodies to be identical apart from `prompt`.

interface Captured { url: string; method: string; body: any; headers?: Record<string, string> }

const passthrough = async (input: string) => (input.startsWith('http') ? input : `https://cdn.example/${input}`);

/** What the stubbed `POST /media/inspect` measures every clip at (null = unreadable). */
let inspectSeconds: number | null = 7.4;
/** What the inspect mock says about the clip's soundtrack (the API returns a boolean). */
let inspectHasAudio: boolean | undefined = true;

async function runCli(argv: string[]): Promise<Captured[]> {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GENFIRE_API_KEY;
  const originalBase = process.env.GENFIRE_API_BASE_URL;
  const calls: Captured[] = [];
  process.env.GENFIRE_API_KEY = 'test-key';
  process.env.GENFIRE_API_BASE_URL = 'https://api.example.test/v1';
  const run = { id: 'run_1', object: 'run', status: 'queued', capability: 'video_generation', endpoint: 'x', created_at: '2026-01-01T00:00:00Z' };
  // Swallow the command's printed text (strings); pass the test runner's own
  // stream (buffers) through. Stray CLI output on this process's stdout
  // intermittently broke the runner's stream in CI ("Unable to deserialize
  // cloned data").
  const originalOut = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (typeof chunk !== 'string') return (originalOut as (...args: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
    return true;
  }) as typeof process.stdout.write;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const method = String(init.method || 'GET');
    // The storage PUT carries the file's bytes, not JSON.
    if (method === 'PUT') {
      calls.push({ url: String(url), method, body: undefined, headers: (init.headers ?? {}) as Record<string, string> });
      return new Response('', { status: 200 });
    }
    calls.push({ url: String(url), method, body: init.body === undefined ? undefined : JSON.parse(String(init.body)), headers: (init.headers ?? {}) as Record<string, string> });
    const path = new URL(String(url)).pathname.replace(/^\/v1/, '');
    let payload: unknown = { object: 'list', data: [] };
    if (path === '/uploads') {
      const req = calls[calls.length - 1].body;
      payload = {
        asset_id: `asset_${req.filename}`,
        upload_url: `https://storage.example/put/${encodeURIComponent(req.filename)}`,
        asset_url: `https://cdn.example/uploads/${encodeURIComponent(req.filename)}`,
        content_type: req.content_type ?? 'application/octet-stream',
        expires_at: '2026-10-20T00:00:00.000Z'
      };
    } else if (path === '/media/inspect') {
      if (inspectSeconds === null) {
        return new Response(JSON.stringify({ status: 422, code: 'media_unreadable', detail: 'Could not read the media at that URL' }), { status: 422, headers: { 'Content-Type': 'application/json' } });
      }
      payload = { object: 'media_inspection', durationSeconds: inspectSeconds, width: 1080, height: 1920, ...(inspectHasAudio === undefined ? {} : { hasAudio: inspectHasAudio }) };
    } else if (path === '/models/estimate-cost') {
      payload = { object: 'cost_estimate', model: 'm', capability: 'c', credits: 1, unit: 'total', breakdown: {} };
    } else if (path === '/account/credits') {
      payload = { account_id: 'a', balance: 10, currency: 'credits' };
    } else if (path.startsWith('/runs/') || path.endsWith('/generations') || path.endsWith('/final') || path === '/images/vectorize' || path === '/images/upscale') {
      payload = run;
    } else if (path.endsWith('/final/estimate')) {
      payload = { object: 'cost_estimate', model: 'video.seedance_2_5', capability: 'video_generation', credits: 470, unit: 'total', breakdown: {}, expires_at: '2026-10-12T12:00:00.000Z' };
    } else if (path === '/models') {
      payload = { object: 'list', data: [
        { id: 'image.default_one', capability: 'image_generation', is_default: true },
        { id: 'video.default_one', capability: 'video_generation', is_default: true }
      ] };
    } else if (path === '/elements') {
      payload = { object: 'list', data: [{ id: 'el_1', handle: 'bottle', name: 'Bottle' }] };
    }
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
  try {
    const program = new Command().exitOverride();
    registerGenerateCommands(program);
    registerCostCommand(program);
    await program.parseAsync(argv, { from: 'user' });
  } finally {
    process.stdout.write = originalOut;
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GENFIRE_API_KEY;
    else process.env.GENFIRE_API_KEY = originalKey;
    if (originalBase === undefined) delete process.env.GENFIRE_API_BASE_URL;
    else process.env.GENFIRE_API_BASE_URL = originalBase;
  }
  return calls;
}

function bodyOf(calls: Captured[], suffix: string): any {
  const hit = calls.find((c) => c.method === 'POST' && c.url.endsWith(suffix));
  assert.ok(hit, `expected a POST to ${suffix}; saw ${calls.map((c) => `${c.method} ${c.url}`).join(', ')}`);
  return hit!.body;
}

test('generate video and cost video send the same body for the same flags (quote stays spendable)', async () => {
  const flags = [
    '-m', 'video.seedance_2_5', '-d', '8', '-r', '1080p',
    '--ref-image', 'https://cdn.example/a.png',
    '--ref-video', 'https://cdn.example/clip.mp4',
    '--ref-video-trim', '0:1-6',
    '--task', 'editing', '--bitrate', 'standard', '--no-audio'
  ];
  const gen = bodyOf(await runCli(['generate', 'video', 'relight @Video1', ...flags, '--no-wait']), '/videos/generations');
  const est = bodyOf(await runCli(['cost', 'video', 'relight @Video1', ...flags]), '/models/estimate-cost');
  const { prompt, ...genRest } = gen;
  assert.equal(prompt, 'relight @Video1');
  assert.deepEqual(genRest, est);
  assert.equal(est.generate_audio, false);
  // --bitrate has no effect on Seedance 2.5, so neither body carries it.
  assert.equal('bitrate_mode' in est, false);
  assert.deepEqual(est.reference_video_trims, [{ index: 0, start: 1, end: 6 }]);
  assert.equal(est.task, 'editing');
});

test('video: audio is NOT sent unless --no-audio (a default `true` broke every default quote)', async () => {
  const est = bodyOf(await runCli(['cost', 'video', 'x', '-m', 'video.veo_3_1']), '/models/estimate-cost');
  assert.equal('generate_audio' in est, false);
  const gen = bodyOf(await runCli(['generate', 'video', 'x', '-m', 'video.veo_3_1', '--no-wait']), '/videos/generations');
  assert.equal('generate_audio' in gen, false);
});

test('generate image and cost image agree, and count is always sent (default 1)', async () => {
  const flags = ['-m', 'image.gpt_image_2', '-q', 'high', '-r', '2K', '-i', 'https://cdn.example/src.png', '--mask', 'https://cdn.example/m.png'];
  const gen = bodyOf(await runCli(['generate', 'image', 'swap the sky', ...flags, '--no-wait']), '/images/generations');
  const est = bodyOf(await runCli(['cost', 'image', 'swap the sky', ...flags]), '/models/estimate-cost');
  const { prompt, ...genRest } = gen;
  assert.equal(prompt, 'swap the sky');
  assert.deepEqual(genRest, est);
  assert.equal(est.count, 1);
  assert.equal(est.mask_url, 'https://cdn.example/m.png');
});

test('Ideogram 4.5: --edit-precision reaches both bodies as edit_precision, identically', async () => {
  const flags = [
    '-m', 'image.ideogram_v4_5', '-q', 'high', '-r', '2K', '-a', '4:5',
    '-i', 'https://cdn.example/poster.png', '-i', 'https://cdn.example/ref.png', '--edit-precision', 'HIGH'
  ];
  const gen = bodyOf(await runCli(['generate', 'image', 'make the headline say "SALE"', ...flags, '--no-wait']), '/images/generations');
  const est = bodyOf(await runCli(['cost', 'image', 'make the headline say "SALE"', ...flags]), '/models/estimate-cost');
  const { prompt, ...genRest } = gen;
  assert.equal(prompt, 'make the headline say "SALE"');
  assert.deepEqual(genRest, est, 'a quote stays spendable');
  assert.equal(gen.edit_precision, 'high', 'normalised to lowercase');
  assert.equal(gen.model, 'image.ideogram_v4_5');
  assert.deepEqual(gen.image_urls, ['https://cdn.example/poster.png', 'https://cdn.example/ref.png']);
  // Unset stays unset: the API default ('regular') applies and other models never see the key.
  const plain = bodyOf(await runCli(['generate', 'image', 'a logo', '-m', 'image.ideogram_v4_5', '--no-wait']), '/images/generations');
  assert.equal('edit_precision' in plain, false);
  await assert.rejects(buildImageRequest({ editPrecision: 'max' }, passthrough), /--edit-precision must be one of: regular, high/);
});

test('Ideogram 4.6: very_low, 4K and --background reach both bodies identically', async () => {
  const flags = ['-m', 'image.ideogram_v4_6', '-q', 'very_low', '-r', '4K', '-a', '4:1', '--background', 'Transparent', '-n', '2'];
  const gen = bodyOf(await runCli(['generate', 'image', 'a poster that says "NIGHT MARKET"', ...flags, '--no-wait']), '/images/generations');
  const est = bodyOf(await runCli(['cost', 'image', 'a poster that says "NIGHT MARKET"', ...flags]), '/models/estimate-cost');
  const { prompt, ...genRest } = gen;
  assert.equal(prompt, 'a poster that says "NIGHT MARKET"');
  // quality + resolution are price inputs: a quote is only spendable when they match.
  assert.deepEqual(genRest, est, 'a quote stays spendable');
  assert.equal(gen.model, 'image.ideogram_v4_6');
  assert.equal(gen.quality, 'very_low');
  // Sent as asked; the API adapts very_low (and a 4:1 ratio) at 4K to 2K and bills 2K.
  assert.equal(gen.resolution, '4K');
  assert.equal(gen.aspect_ratio, '4:1');
  assert.equal(gen.background, 'transparent', 'normalised to lowercase');
  assert.equal(gen.count, 2);
  await assert.rejects(buildImageRequest({ quality: 'ultra_low' }, passthrough), /--quality must be one of: very_low, low, medium, high, auto/);
});

test('Ideogram 4.6: an edit carries the source, references, mask and --edit-precision on both bodies', async () => {
  const flags = [
    '-m', 'image.ideogram_v4_6', '-q', 'high',
    '-i', 'https://cdn.example/poster.png', '-i', 'https://cdn.example/ref.png',
    '--mask', 'https://cdn.example/mask.png', '--edit-precision', 'high'
  ];
  const gen = bodyOf(await runCli(['generate', 'image', 'make the headline say "SALE"', ...flags, '--no-wait']), '/images/generations');
  const est = bodyOf(await runCli(['cost', 'image', 'make the headline say "SALE"', ...flags]), '/models/estimate-cost');
  const { prompt, ...genRest } = gen;
  assert.equal(prompt, 'make the headline say "SALE"');
  assert.deepEqual(genRest, est, 'a quote stays spendable');
  assert.deepEqual(gen.image_urls, ['https://cdn.example/poster.png', 'https://cdn.example/ref.png']);
  assert.equal(gen.mask_url, 'https://cdn.example/mask.png');
  assert.equal(gen.edit_precision, 'high');
  // Unset stays unset: the API defaults (medium, 2K, regular, no background) apply.
  const plain = bodyOf(await runCli(['generate', 'image', 'a logo', '-m', 'image.ideogram_v4_6', '--no-wait']), '/images/generations');
  for (const key of ['quality', 'resolution', 'edit_precision', 'background']) assert.equal(key in plain, false, `${key} is not sent unless asked for`);
});

test('GPT Image 2.6: GIF / planning / markup flags reach both bodies identically', async () => {
  const flags = [
    '-m', 'image.gpt_image_26_flare', '-q', 'medium', '-i', 'https://cdn.example/src.png',
    '--output-format', 'GIF', '--frame-count', '14', '--frame-duration-ms', '125',
    '--complexity', 'Low', '--markup', 'https://cdn.example/marks.png'
  ];
  const gen = bodyOf(await runCli(['generate', 'image', 'make the circled cup steam', ...flags, '--no-wait']), '/images/generations');
  const est = bodyOf(await runCli(['cost', 'image', 'make the circled cup steam', ...flags]), '/models/estimate-cost');
  const { prompt, ...genRest } = gen;
  assert.equal(prompt, 'make the circled cup steam');
  // output_format + frame_count are price inputs: a quote is only spendable when they match.
  assert.deepEqual(genRest, est, 'a quote stays spendable');
  assert.equal(gen.output_format, 'gif', 'normalised to lowercase');
  // Out-of-range frames / off-grid durations are the API's to clamp (and note), not the CLI's to refuse.
  assert.equal(gen.frame_count, 14);
  assert.equal(gen.frame_duration_ms, 125);
  assert.equal(gen.reasoning_effort, 'low', '--complexity is an alias of --reasoning-effort');
  assert.equal('complexity' in gen, false, 'sent under the one canonical field');
  assert.equal(gen.markup_image_url, 'https://cdn.example/marks.png');

  // --reasoning-effort wins over its alias; unset 2.6 flags stay off the wire.
  const both = await buildImageRequest({ reasoningEffort: 'high', complexity: 'low' }, passthrough);
  assert.equal(both.reasoning_effort, 'high');
  const plain = await buildImageRequest({ model: 'image.gpt_image_26_sunburst' }, passthrough);
  for (const key of ['output_format', 'reasoning_effort', 'frame_count', 'frame_duration_ms', 'markup_image_url']) {
    assert.equal(key in plain, false, `${key} is not sent unless asked for`);
  }
  // A local markup path / run id resolves like every other media input.
  const local = await buildImageRequest({ image: ['src.png'], markup: 'marks.png' }, passthrough);
  assert.equal(local.markup_image_url, 'https://cdn.example/marks.png');

  // webp is Nano Banana 3's now; an unknown format is still caught before any upload.
  await assert.rejects(buildImageRequest({ outputFormat: 'tiff' }, passthrough), /--output-format must be one of: png, gif, svg/);
  await assert.rejects(buildImageRequest({ reasoningEffort: 'max' }, passthrough), /--reasoning-effort must be one of: low, medium, high/);
  await assert.rejects(buildImageRequest({ frameCount: '9.5' }, passthrough), /--frame-count must be an integer/);
});

test('Seedream 5.5: --background, jpeg and the 1.5K / 3K tiers reach both bodies identically', async () => {
  const flags = [
    '-m', 'image.seedream_v55', '-r', '1.5K', '--background', 'Transparent', '--output-format', 'JPEG',
    '-i', 'https://cdn.example/a.png', '-i', 'https://cdn.example/b.png',
  ];
  const gen = bodyOf(await runCli(['generate', 'image', 'a sticker of a fox', ...flags, '--no-wait']), '/images/generations');
  const est = bodyOf(await runCli(['cost', 'image', 'a sticker of a fox', ...flags]), '/models/estimate-cost');
  const { prompt, ...genRest } = gen;
  assert.equal(prompt, 'a sticker of a fox');
  assert.deepEqual(genRest, est, 'a quote stays spendable');
  assert.equal(gen.resolution, '1.5K');
  assert.equal(gen.background, 'transparent', 'normalised to lowercase');
  // jpeg + transparent is the API's to adapt (it saves png and notes it), not the CLI's to refuse.
  assert.equal(gen.output_format, 'jpeg');
  assert.deepEqual(gen.image_urls, ['https://cdn.example/a.png', 'https://cdn.example/b.png']);
  const threeK = await buildImageRequest({ model: 'image.seedream_v55', resolution: '3K' }, passthrough);
  assert.equal(threeK.resolution, '3K');
  const plain = await buildImageRequest({ model: 'image.seedream_v55' }, passthrough);
  assert.equal('background' in plain, false, 'background is not sent unless asked for');
  await assert.rejects(buildImageRequest({ background: 'checkerboard' }, passthrough), /--background must be one of: auto, transparent, opaque/);
});

test('Ideogram Vector: image.ideogram_vector rides the image body, and generate and cost agree', async () => {
  const flags = ['-m', 'image.ideogram_vector', '-q', 'high', '-a', '4:1', '-i', 'https://cdn.example/ref.png'];
  const gen = bodyOf(await runCli(['generate', 'image', 'a fox mark', ...flags, '--no-wait']), '/images/generations');
  const est = bodyOf(await runCli(['cost', 'image', 'a fox mark', ...flags]), '/models/estimate-cost');
  const { prompt, ...genRest } = gen;
  assert.equal(prompt, 'a fox mark');
  // The reference rides into the estimate too: with it, high is the pricier rate.
  assert.deepEqual(genRest, est, 'a quote stays spendable');
  assert.equal(gen.model, 'image.ideogram_vector');
  assert.equal(gen.image_url, 'https://cdn.example/ref.png');
  assert.equal(gen.aspect_ratio, '4:1');
});

test('generate vectorize posts image_url (+ mode only when given) to /images/vectorize under an Idempotency-Key', async () => {
  const calls = await runCli(['generate', 'vectorize', '--image', 'https://cdn.example/logo.png', '--mode', 'Simple', '--project', 'proj_1', '--no-wait']);
  const hit = calls.find((c) => c.method === 'POST' && c.url.endsWith('/images/vectorize'));
  assert.ok(hit, 'posted to /images/vectorize');
  assert.deepEqual(hit!.body, { image_url: 'https://cdn.example/logo.png', mode: 'simple', project_id: 'proj_1' });
  assert.ok(hit!.headers?.['Idempotency-Key'], 'billable route: the key rides the header');
  const plain = bodyOf(await runCli(['generate', 'vectorize', '--image', 'https://cdn.example/logo.png', '--no-wait']), '/images/vectorize');
  assert.equal('mode' in plain, false, 'unset stays unset: the API default applies');
  // A local path is uploaded first; the body carries the asset URL.
  const dir = mkdtempSync(join(tmpdir(), 'gf-vec-'));
  try {
    const file = join(dir, 'logo.png');
    writeFileSync(file, 'png');
    const uploaded = bodyOf(await runCli(['generate', 'vectorize', '--image', file, '--no-wait']), '/images/vectorize');
    assert.equal(uploaded.image_url, 'https://cdn.example/uploads/logo.png');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  await assert.rejects(buildVectorizeRequest({ image: 'x', mode: 'detailed' }, passthrough), /--mode must be one of: default, simple/);
});

test('an @element handle in an image prompt no longer dies as an unknown influencer', async () => {
  const calls = await runCli(['generate', 'image', '@bottle on marble', '-m', 'image.nano_banana_2', '--no-wait']);
  const gen = bodyOf(calls, '/images/generations');
  assert.equal(gen.prompt, '@bottle on marble');
  assert.equal(gen.mentions, undefined);
});

test('cost video without -m prices the API default model', async () => {
  const calls = await runCli(['cost', 'video', 'a fox']);
  assert.equal(bodyOf(calls, '/models/estimate-cost').model, 'video.default_one');
});

test('buildVideoRequest maps every structured input onto its wire field', async () => {
  const body = await buildVideoRequest({
    model: 'video.kling_o3',
    startImage: 'start.png',
    endImage: 'end.png',
    multiPrompt: ['5:she opens the door', 'he waves'],
    shotType: 'Customize',
    lora: ['lora_a:0.8', 'lora_b'],
    keyframe: ['0:k0.png', '96:k1.png'],
    firstFrame: 'f.png',
    lastFrame: 'l.png',
    sourceVideo: 'src.mp4',
    webUrl: 'https://example.com/page',
    cameraPath: 'orbit',
    brand: 'brand_1',
    template: 'tpl_1',
    productImage: 'prod.png',
    audio: true
  }, passthrough);
  assert.deepEqual(body, {
    model: 'video.kling_o3',
    start_image_url: 'https://cdn.example/start.png',
    end_image_url: 'https://cdn.example/end.png',
    first_frame_url: 'https://cdn.example/f.png',
    last_frame_url: 'https://cdn.example/l.png',
    source_video_url: 'https://cdn.example/src.mp4',
    keyframes: [
      { frame_index: 0, image_url: 'https://cdn.example/k0.png' },
      { frame_index: 96, image_url: 'https://cdn.example/k1.png' }
    ],
    web_url: 'https://example.com/page',
    loras: [{ id: 'lora_a', scale: 0.8 }, { id: 'lora_b' }],
    multi_prompt: [{ prompt: 'she opens the door', duration: '5' }, { prompt: 'he waves' }],
    shot_type: 'customize',
    camera_path: 'orbit',
    brand_id: 'brand_1',
    marketing_template_id: 'tpl_1',
    product_image_url: 'https://cdn.example/prod.png'
  });
});

test('video validation fails before anything uploads', () => {
  assert.throws(() => validateVideoFlags({ endImage: 'e.png' }), /Pair it with --image/);
  assert.doesNotThrow(() => validateVideoFlags({ endImage: 'e.png', startImage: 's.png' }));
  assert.throws(() => validateVideoFlags({ firstFrame: 'f.png' }), /together/);
  assert.throws(() => validateVideoFlags({ task: 'editing' }), /--ref-video/);
  assert.throws(() => validateVideoFlags({ cameraPath: 'barrel_roll' }), /--camera-path must be one of/);
  assert.throws(() => validateVideoFlags({ damageLevel: 'heavy', style: 'low_poly' }), /--style vhs/);
  assert.throws(() => validateVideoFlags({ refVideo: ['a.mp4'], refVideoTrim: ['1:0-3'] }), /no --ref-video #1/);
  assert.throws(() => validateVideoFlags({ keyframe: ['start.png'] }), /FRAME:urlOrPath/);
});

test('H3 Max Insert: the window + --no-color-match reach both bodies identically, and pick the model', async () => {
  const flags = [
    '--source-video', 'https://cdn.example/src.mp4', '--insert-start', '2.5s', '--insert-resume', '6',
    '--ref-image', 'https://cdn.example/dragon.png', '-d', '8', '-r', '480p', '--no-color-match'
  ];
  const gen = bodyOf(await runCli(['generate', 'video', 'a dragon swoops past', ...flags, '--no-wait']), '/videos/generations');
  const est = bodyOf(await runCli(['cost', 'video', 'a dragon swoops past', ...flags]), '/models/estimate-cost');
  const { prompt, ...genRest } = gen;
  assert.equal(prompt, 'a dragon swoops past');
  assert.deepEqual(genRest, est);
  assert.equal(est.model, 'video.hailuo_03_max_insert');
  assert.equal(est.insert_start_time, 2.5);
  assert.equal(est.insert_resume_time, 6);
  assert.equal(est.color_match, false);

  // color_match is only ever the explicit opt-out; an explicit -m is kept.
  const plain = await buildVideoRequest({ model: 'video.hailuo_03_max_insert', sourceVideo: 'src.mp4', insertStart: '2', insertResume: '4', colorMatch: true }, passthrough);
  assert.equal('color_match' in plain, false);
  assert.equal(plain.model, 'video.hailuo_03_max_insert');
  const other = await buildVideoRequest({ model: 'video.veo_3_1', colorMatch: true }, passthrough);
  for (const key of ['insert_start_time', 'insert_resume_time', 'color_match']) assert.equal(key in other, false);
});

test('H3 Max Insert flag validation fails before anything uploads', () => {
  const src = { sourceVideo: 'src.mp4' };
  assert.throws(() => validateVideoFlags({ ...src, insertStart: '2' }), /pass both/);
  assert.throws(() => validateVideoFlags({ ...src, insertResume: '4' }), /pass both/);
  assert.throws(() => validateVideoFlags({ ...src, insertStart: '1', insertResume: '4' }), /--insert-start must be between/);
  assert.throws(() => validateVideoFlags({ ...src, insertStart: '5', insertResume: '3' }), /must be later than/);
  assert.throws(() => validateVideoFlags({ ...src, insertStart: '2', insertResume: '61' }), /--insert-resume must be between/);
  assert.throws(() => validateVideoFlags({ ...src, insertStart: 'soon', insertResume: '4' }), /must be a number/);
  assert.throws(() => validateVideoFlags({ insertStart: '2', insertResume: '4' }), /--source-video/);
  assert.throws(() => validateVideoFlags({ colorMatch: false }), /--insert-start/);
  assert.doesNotThrow(() => validateVideoFlags({ ...src, insertStart: '2', insertResume: '4', colorMatch: false }));
});

test('H3 Max Recast: clip + cast ride the existing flags, identically on cost and generate, with an empty prompt', async () => {
  const flags = [
    '-m', 'video.hailuo_03_max_recast', '--source-video', 'https://cdn.example/src.mp4',
    '--ref-image', 'https://cdn.example/p1.png', '--ref-image', 'https://cdn.example/p2.png', '-r', '768p'
  ];
  const gen = bodyOf(await runCli(['generate', 'video', '', ...flags, '--no-wait']), '/videos/generations');
  const est = bodyOf(await runCli(['cost', 'video', ...flags]), '/models/estimate-cost');
  const { prompt, ...genRest } = gen;
  assert.equal(prompt, '');
  assert.deepEqual(genRest, est);
  assert.equal(est.model, 'video.hailuo_03_max_recast');
  assert.equal(est.source_video_url, 'https://cdn.example/src.mp4');
  assert.deepEqual(est.reference_image_urls, ['https://cdn.example/p1.png', 'https://cdn.example/p2.png']);
  assert.equal(est.resolution, '768p');
  // No window, no duration default: nothing Insert-shaped rides along.
  for (const key of ['insert_start_time', 'insert_resume_time', 'color_match', 'duration']) assert.equal(key in est, false);
});

test('Kling 4 edit: --source-trim-start / --source-trim-duration window the source identically on cost and generate', async () => {
  const flags = [
    '-m', 'video.kling_v4_flash', '--source-video', 'https://cdn.example/src.mp4',
    '--source-trim-start', '2.5', '--source-trim-duration', '6'
  ];
  const gen = bodyOf(await runCli(['generate', 'video', 'make it snow', ...flags, '--no-wait']), '/videos/generations');
  const est = bodyOf(await runCli(['cost', 'video', 'make it snow', ...flags]), '/models/estimate-cost');
  const { prompt, ...genRest } = gen;
  assert.equal(prompt, 'make it snow');
  assert.deepEqual(genRest, est, 'the window is priced as it is sent');
  assert.equal(est.video_trim_start, 2.5);
  assert.equal(est.video_trim_duration, 6);
  // No -d: the output follows the (windowed) source, so no duration rides along.
  assert.equal('duration' in est, false);

  // Without a source there is nothing to window: not sent, never refused.
  const noSource = await buildVideoRequest({ model: 'video.kling_v4', sourceTrimStart: '1', sourceTrimDuration: '4' }, passthrough);
  assert.equal('video_trim_start' in noSource, false);
  assert.equal('video_trim_duration' in noSource, false);
  // A start alone rides alone (the API runs it to the clip's end).
  const startOnly = await buildVideoRequest({ model: 'video.kling_v4', sourceVideo: 'src.mp4', sourceTrimStart: '3' }, passthrough);
  assert.equal(startOnly.video_trim_start, 3);
  assert.equal('video_trim_duration' in startOnly, false);
  assert.throws(() => validateVideoFlags({ sourceVideo: 'src.mp4', sourceTrimStart: 'soon' }), /--source-trim-start must be a number/);
});

test('H3 Max Recast flag validation fails before anything uploads — and only on Recast', () => {
  const recast = { model: 'video.hailuo_03_max_recast', sourceVideo: 'src.mp4', refImage: ['a.png'] };
  assert.doesNotThrow(() => validateVideoFlags(recast));
  assert.doesNotThrow(() => validateVideoFlags({ ...recast, refImage: ['a', 'b', 'c', 'd'], resolution: '1080p' }));
  assert.throws(() => validateVideoFlags({ ...recast, sourceVideo: undefined }), /--source-video/);
  assert.throws(() => validateVideoFlags({ ...recast, refImage: undefined }), /pass 1-4 with --ref-image/);
  assert.throws(() => validateVideoFlags({ ...recast, refImage: ['a', 'b', 'c', 'd', 'e'] }), /up to 4 people .* remove 1/);
  assert.throws(() => validateVideoFlags({ ...recast, refVideo: ['r.mp4'] }), /cast photos only/);
  assert.throws(() => validateVideoFlags({ ...recast, image: 'start.png' }), /as --ref-image, not as a start/);
  assert.throws(() => validateVideoFlags({ ...recast, resolution: '480p' }), /768p or 1080p/);
  // The same flags on any other model are untouched by the Recast rules.
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.hailuo_03_max', resolution: '480p' }));
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.hailuo_03_max_3d', sourceVideo: 'src.mp4' }));
});

test('H3 Max Relight: clip + ONE lighting image, identically on cost and generate, with an empty prompt', async () => {
  const flags = [
    '-m', 'video.hailuo_03_max_relight', '--source-video', 'https://cdn.example/src.mp4',
    '--ref-image', 'https://cdn.example/sphere.png', '-r', '2k'
  ];
  const gen = bodyOf(await runCli(['generate', 'video', '', ...flags, '--no-wait']), '/videos/generations');
  const est = bodyOf(await runCli(['cost', 'video', ...flags]), '/models/estimate-cost');
  const { prompt, ...genRest } = gen;
  assert.equal(prompt, '');
  assert.deepEqual(genRest, est);
  assert.equal(est.model, 'video.hailuo_03_max_relight');
  assert.deepEqual(est.reference_image_urls, ['https://cdn.example/sphere.png']);
  assert.equal(est.resolution, '2k');
  assert.equal('duration' in est, false);
});

test('H3 Max Relight flag validation fails before anything uploads — and only on Relight', () => {
  const relight = { model: 'video.hailuo_03_max_relight', sourceVideo: 'src.mp4', refImage: ['sphere.png'] };
  assert.doesNotThrow(() => validateVideoFlags(relight));
  // --image is accepted as the lighting image too.
  assert.doesNotThrow(() => validateVideoFlags({ ...relight, refImage: undefined, image: 'sphere.png' }));
  for (const resolution of ['480p', '768p', '1080p', '2k']) assert.doesNotThrow(() => validateVideoFlags({ ...relight, resolution }));
  assert.throws(() => validateVideoFlags({ ...relight, sourceVideo: undefined }), /--source-video/);
  assert.throws(() => validateVideoFlags({ ...relight, refImage: undefined }), /needs a lighting image/);
  assert.throws(() => validateVideoFlags({ ...relight, refImage: ['a', 'b'] }), /ONE lighting image/);
  assert.throws(() => validateVideoFlags({ ...relight, image: 'start.png' }), /ONE lighting image/);
  assert.throws(() => validateVideoFlags({ ...relight, refVideo: ['r.mp4'] }), /no --ref-video/);
  assert.throws(() => validateVideoFlags({ ...relight, resolution: '720p' }), /renders 480p, 768p, 1080p, 2k/);
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.hailuo_03_max', resolution: '480p' }));
});

test('image builder: styles, Z-Image tuning and grounding', async () => {
  const body = await buildImageRequest({
    model: 'image.z_image_turbo',
    count: '2',
    imageStyle: ['sty_1:1.2'],
    strength: '0.4',
    moodboard: 'mb_1',
    moodboardStrength: 'Strong',
    avatar: 'influencer:abc',
    image: ['a.png']
  }, passthrough);
  assert.deepEqual(body, {
    model: 'image.z_image_turbo',
    count: 2,
    image_url: 'https://cdn.example/a.png',
    moodboard_id: 'mb_1',
    moodboard_strength: 'strong',
    loras: [{ id: 'sty_1', scale: 1.2 }],
    strength: 0.4,
    avatar_id: 'influencer:abc'
  });
  await assert.rejects(buildImageRequest({ mask: 'm.png' }, passthrough), /pass the source with -i/);
  await assert.rejects(buildImageRequest({ count: '5' }, passthrough), /between 1 and 4/);
});

test('Kling Image 4.0: --series, --element and 8K reach both bodies identically, and @Image1 / @Element1 are no handles', async () => {
  const flags = [
    '-m', 'image.kling_image_v4', '--series', '-n', '10', '-r', '8K', '-a', '3:2',
    '-i', 'https://cdn.example/style.png',
    '--element', 'https://cdn.example/hero.png, https://cdn.example/hero_side.png',
    '--element', 'https://cdn.example/chest.png',
  ];
  const prompt = 'a storyboard: @Element1 finds @Element2 in the style of @Image1';
  const gen = bodyOf(await runCli(['generate', 'image', prompt, ...flags, '--no-wait']), '/images/generations');
  const est = bodyOf(await runCli(['cost', 'image', prompt, ...flags]), '/models/estimate-cost');
  const { prompt: sent, ...genRest } = gen;
  assert.equal(sent, prompt, 'positional tokens stay in the prompt for the model');
  assert.equal(gen.mentions, undefined, 'nothing bound as an influencer');
  assert.deepEqual(genRest, est, 'a quote stays spendable');
  assert.equal(gen.series, true);
  assert.equal(gen.count, 10);
  assert.equal(gen.resolution, '8K');
  assert.equal(gen.image_url, 'https://cdn.example/style.png');
  assert.deepEqual(gen.elements, [
    { frontal_image_url: 'https://cdn.example/hero.png', reference_image_urls: ['https://cdn.example/hero_side.png'] },
    { frontal_image_url: 'https://cdn.example/chest.png' },
  ]);

  // A series with no -n leaves the set size to the API (its default) — on both sides.
  const bare = ['-m', 'image.kling_image_v4', '--series'];
  const genBare = bodyOf(await runCli(['generate', 'image', 'a product set', ...bare, '--no-wait']), '/images/generations');
  const estBare = bodyOf(await runCli(['cost', 'image', 'a product set', ...bare]), '/models/estimate-cost');
  assert.equal('count' in genBare, false);
  assert.equal('count' in estBare, false);
  assert.equal(genBare.series, true);
  // Without --series the count is still always sent, and no Kling field rides along.
  const plain = await buildImageRequest({ model: 'image.kling_image_v4' }, passthrough);
  assert.equal(plain.count, 1);
  assert.equal('series' in plain, false);
  assert.equal('elements' in plain, false);
});

test('Kling Image 4.0: count reaches 10 only on image.kling_image_v4, and extra element angles / subjects are trimmed, not refused', async () => {
  assert.equal((await buildImageRequest({ model: 'image.kling_image_v4', count: '10' }, passthrough)).count, 10);
  await assert.rejects(buildImageRequest({ model: 'image.kling_image_v4', count: '11' }, passthrough), /between 1 and 10/);
  // Kling 4.0 VIDEO is not the image model.
  await assert.rejects(buildImageRequest({ model: 'video.kling_v4', count: '5' }, passthrough), /between 1 and 4/);
  await assert.rejects(buildImageRequest({ model: 'image.nano_banana_2', count: '5', series: true }, passthrough), /between 1 and 4/);

  const views = await buildImageRequest({ model: 'image.kling_image_v4', element: ['front.png,left.png,right.png,back.png'] }, passthrough);
  assert.deepEqual(views.elements, [{
    frontal_image_url: 'https://cdn.example/front.png',
    reference_image_urls: ['https://cdn.example/left.png', 'https://cdn.example/right.png', 'https://cdn.example/back.png'],
  }]);
  // Adapt, don't refuse: a 4th angle and an 8th element are trimmed (with a stderr note), not refused.
  type Els = Array<{ frontal_image_url: string; reference_image_urls?: string[] }>;
  const trimmedViews = (await buildImageRequest({ element: ['a.png,b.png,c.png,d.png,e.png'] }, passthrough)).elements as Els;
  assert.deepEqual(trimmedViews[0].reference_image_urls, ['https://cdn.example/b.png', 'https://cdn.example/c.png', 'https://cdn.example/d.png']);
  await assert.rejects(buildImageRequest({ element: [' , '] }, passthrough), /needs a front image/);
  const eight = Array.from({ length: 8 }, (_, i) => `el_${i}.png`);
  const seven = (await buildImageRequest({ element: eight }, passthrough)).elements as Els;
  assert.equal(seven.length, 7);
  assert.equal(seven[6].frontal_image_url, 'https://cdn.example/el_6.png');

  // --elements-file entries come first, --element entries follow; 7 in all.
  const dir = mkdtempSync(join(tmpdir(), 'kling-image4-'));
  try {
    const file = join(dir, 'elements.json');
    writeFileSync(file, JSON.stringify([{ frontal_image_url: 'https://cdn.example/a.png', reference_image_urls: ['https://cdn.example/a2.png'] }]));
    const both = await buildImageRequest({ model: 'image.kling_image_v4', elementsFile: file, element: ['b.png'] }, passthrough);
    assert.deepEqual(both.elements, [
      { frontal_image_url: 'https://cdn.example/a.png', reference_image_urls: ['https://cdn.example/a2.png'] },
      { frontal_image_url: 'https://cdn.example/b.png' },
    ]);
    const capped = (await buildImageRequest({ elementsFile: file, element: Array.from({ length: 7 }, (_, i) => `el_${i}.png`) }, passthrough)).elements as Els;
    assert.equal(capped.length, 7);
    assert.equal(capped[0].frontal_image_url, 'https://cdn.example/a.png');
    writeFileSync(file, JSON.stringify([{ reference_image_urls: ['https://cdn.example/a2.png'] }]));
    await assert.rejects(buildImageRequest({ elementsFile: file }, passthrough), /frontal_image_url/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── Nano Banana 3 (image.nano_banana_3 and its utility ids) ─────────────────

test('Nano Banana 3: layers / cutout / perception / video / svg flags reach both bodies identically', async () => {
  const cases: Array<{ prompt: string; flags: string[]; expect: Record<string, unknown> }> = [
    {
      prompt: '',
      flags: ['-m', 'image.nano_banana_3_layers', '-i', 'https://cdn.example/room.png', '--layer', 'empty room', '--layer', 'sofa', '--layer', 'lamp', '-r', '4K'],
      expect: { image_url: 'https://cdn.example/room.png', layers: ['empty room', 'sofa', 'lamp'], resolution: '4K' },
    },
    {
      prompt: '',
      flags: ['-m', 'image.nano_banana_3_layers', '-i', 'https://cdn.example/room.png', '--num-layers', '9'],
      // Sent as given: the API clamps num_layers to 3-6.
      expect: { num_layers: 9 },
    },
    {
      prompt: '',
      flags: ['-m', 'image.nano_banana_3_segment', '-i', 'https://cdn.example/room.png', '--object', 'sofa', '--object', 'lamp', '--placement', 'Centered', '--marked-image', 'https://cdn.example/marked.png'],
      expect: { objects: ['sofa', 'lamp'], placement: 'centered', marked_image_url: 'https://cdn.example/marked.png' },
    },
    {
      prompt: '',
      flags: ['-m', 'image.nano_banana_3_perception', '-i', 'https://cdn.example/room.png', '--task', 'instance_segmentation', '--target', 'chairs'],
      expect: { task: 'instance_segmentation', target: 'chairs' },
    },
    {
      prompt: 'the best frame as a poster',
      flags: ['-m', 'image.nano_banana_3', '--video', 'https://www.youtube.com/watch?v=abc123', '-i', 'https://cdn.example/logo.png', '-a', '8:1'],
      expect: { video_url: 'https://www.youtube.com/watch?v=abc123', image_url: 'https://cdn.example/logo.png', aspect_ratio: '8:1' },
    },
    {
      prompt: 'a fox sticker',
      flags: ['-m', 'image.nano_banana_3', '--output-format', 'webp', '--background', 'transparent', '-r', '8K', '-n', '4'],
      expect: { output_format: 'webp', background: 'transparent', resolution: '8K', count: 4 },
    },
    { prompt: 'a flat fox logo', flags: ['-m', 'image.nano_banana_3', '--output-format', 'svg'], expect: { output_format: 'svg' } },
    {
      // The API field names work as flags too (hidden plural spellings).
      prompt: '',
      flags: ['-m', 'image.nano_banana_3_segment', '-i', 'https://cdn.example/room.png', '--object', 'sofa', '--objects', 'lamp'],
      expect: { objects: ['sofa', 'lamp'] },
    },
    {
      prompt: '',
      flags: ['-m', 'image.nano_banana_3_layers', '-i', 'https://cdn.example/room.png', '--layers', 'empty room', '--layers', 'sofa', '--layers', 'lamp'],
      expect: { layers: ['empty room', 'sofa', 'lamp'] },
    },
  ];
  for (const { prompt, flags, expect } of cases) {
    const gen = bodyOf(await runCli(['generate', 'image', prompt, ...flags, '--no-wait']), '/images/generations');
    const est = bodyOf(await runCli(['cost', 'image', prompt, ...flags]), '/models/estimate-cost');
    const { prompt: sent, mentions: _mentions, ...genRest } = gen;
    assert.equal(sent, prompt);
    assert.deepEqual(genRest, est, `${flags.join(' ')}: a quote stays spendable`);
    for (const [key, value] of Object.entries(expect)) assert.deepEqual(gen[key], value, `${flags.join(' ')}: ${key}`);
  }
  // None of it rides along on a plain run.
  const plain = await buildImageRequest({ model: 'image.nano_banana_3' }, passthrough);
  for (const key of ['video_url', 'layers', 'num_layers', 'objects', 'placement', 'marked_image_url', 'task', 'target']) {
    assert.equal(key in plain, false, `${key} absent without its flag`);
  }
});

test('Nano Banana 3: over-long layer / object lists are trimmed with a note, not refused; bad spellings fail before any upload', async () => {
  const objects = Array.from({ length: 12 }, (_, i) => `thing ${i + 1}`);
  const cut = await buildImageRequest({ model: 'image.nano_banana_3_segment', image: ['a.png'], object: [...objects, '  '] }, passthrough);
  assert.deepEqual(cut.objects, objects.slice(0, 10));
  const layers = await buildImageRequest({ model: 'image.nano_banana_3_layers', image: ['a.png'], layer: ['bg', 'a', 'b', 'c', 'd', 'e', 'f'] }, passthrough);
  assert.deepEqual(layers.layers, ['bg', 'a', 'b', 'c', 'd', 'e']);
  await assert.rejects(buildImageRequest({ task: 'depthmap' }, passthrough), /--task must be one of/);
  await assert.rejects(buildImageRequest({ placement: 'middle' }, passthrough), /--placement must be one of/);
  await assert.rejects(buildImageRequest({ numLayers: '4.5' }, passthrough), /--num-layers must be an integer/);
  await assert.rejects(buildImageRequest({ outputFormat: 'tiff' }, passthrough), /--output-format must be one of/);
});

test('generate image: the Nano Banana 3 utilities need no prompt; every other model still does', async () => {
  const gen = bodyOf(await runCli(['generate', 'image', '-m', 'image.nano_banana_3_perception', '-i', 'https://cdn.example/room.png', '--no-wait']), '/images/generations');
  assert.equal(gen.prompt, '');
  assert.equal(gen.model, 'image.nano_banana_3_perception');
  await assert.rejects(runCli(['generate', 'image', '-m', 'image.nano_banana_3', '--no-wait']), /Missing the prompt/);
  await assert.rejects(runCli(['generate', 'image', '--no-wait']), /Missing the prompt/);
});

test('generate upscale-image: Topaz stays the default; -m / -r reach the API; -r alone means Nano Banana 3', async () => {
  const topaz = bodyOf(await runCli(['generate', 'upscale-image', '--image', 'https://cdn.example/a.png', '--no-wait']), '/images/upscale');
  assert.deepEqual(topaz, { source_image_url: 'https://cdn.example/a.png', scale_factor: 2 });
  const four = bodyOf(await runCli(['generate', 'upscale-image', '--image', 'https://cdn.example/a.png', '-s', '4', '--no-wait']), '/images/upscale');
  assert.deepEqual(four, { source_image_url: 'https://cdn.example/a.png', scale_factor: 4 });
  const nb3 = bodyOf(await runCli(['generate', 'upscale-image', '--image', 'https://cdn.example/a.png', '-m', 'image.nano_banana_3_upscale', '-r', '8k', '--no-wait']), '/images/upscale');
  assert.deepEqual(nb3, { source_image_url: 'https://cdn.example/a.png', model: 'image.nano_banana_3_upscale', resolution: '8K' });
  const implied = bodyOf(await runCli(['generate', 'upscale-image', '--image', 'https://cdn.example/a.png', '-r', '4K', '--no-wait']), '/images/upscale');
  assert.deepEqual(implied, { source_image_url: 'https://cdn.example/a.png', model: 'image.nano_banana_3_upscale', resolution: '4K' });
  await assert.rejects(runCli(['generate', 'upscale-image', '--image', 'https://cdn.example/a.png', '-r', '1K', '--no-wait']), /--resolution must be one of: 2K, 4K, 8K/);
  await assert.rejects(runCli(['generate', 'upscale-image', '--image', 'https://cdn.example/a.png', '-s', '3', '--no-wait']), /Invalid --scale/);
});

test('parsers', () => {
  assert.deepEqual(parseLoraSpecs(['a', 'b:0.5'], '--lora', 3), [{ id: 'a' }, { id: 'b', scale: 0.5 }]);
  assert.throws(() => parseLoraSpecs(['a', 'b', 'c', 'd'], '--lora', 3), /at most 3/);
  assert.deepEqual(parseMultiPrompt(['12: wide shot']), [{ prompt: 'wide shot', duration: '12' }]);
  assert.throws(() => parseMultiPrompt(['20:too long']), /1-15/);
});

test('speech extras: influencer mention by id or @handle; text XOR dialogue', async () => {
  assert.deepEqual(await buildSpeechExtras('hi', { influencer: '@maya' }), { mention: { handle: 'maya' } });
  assert.deepEqual(await buildSpeechExtras('hi', { influencer: 'inf_1', stability: '0.3' }), { mention: { influencer_id: 'inf_1' }, stability: 0.3 });
  await assert.rejects(buildSpeechExtras(undefined, {}), /--dialogue-file/);
});

test('--draft rides generate AND cost identically, and is absent without the flag', async () => {
  const flags = ['-m', 'video.seedance_2_5', '-d', '10', '--draft'];
  const gen = bodyOf(await runCli(['generate', 'video', 'a lighthouse', ...flags, '--no-wait']), '/videos/generations');
  const est = bodyOf(await runCli(['cost', 'video', 'a lighthouse', ...flags]), '/models/estimate-cost');
  const { prompt: _prompt, ...genRest } = gen;
  assert.deepEqual(genRest, est);
  assert.equal(est.draft, true);
  const plain = bodyOf(await runCli(['cost', 'video', 'x', '-m', 'video.seedance_2_5']), '/models/estimate-cost');
  assert.equal('draft' in plain, false);
});

test('Happy Wan Prime --hdr and -r 4k_hdr ride generate AND cost identically', async () => {
  for (const flags of [
    ['-m', 'video.happy_wan_prime', '-d', '5', '-r', '4k', '--hdr'],
    ['-m', 'video.happy_wan_prime', '-d', '5', '-r', '4k_hdr'],
  ]) {
    const gen = bodyOf(await runCli(['generate', 'video', 'a lighthouse', ...flags, '--no-wait']), '/videos/generations');
    const est = bodyOf(await runCli(['cost', 'video', 'a lighthouse', ...flags]), '/models/estimate-cost');
    const { prompt: _prompt, ...genRest } = gen;
    assert.deepEqual(genRest, est, flags.join(' '));
    assert.equal(est.resolution, flags[flags.indexOf('-r') + 1]);
    assert.equal(est.hdr, flags.includes('--hdr') ? true : undefined);
  }
});

test('draft-final renders and prices the draft by id, keyed, with --project filed', async () => {
  const calls = await runCli(['generate', 'draft-final', 'run_draft1', '--no-wait', '--project', 'proj_1']);
  const final = calls.find((c) => c.method === 'POST' && c.url.endsWith('/videos/generations/run_draft1/final'));
  assert.ok(final, `saw ${calls.map((c) => `${c.method} ${c.url}`).join(', ')}`);
  assert.deepEqual(final!.body, { project_id: 'proj_1' });
  assert.ok(final!.headers?.['Idempotency-Key'], 'the final is a billable submit and must carry an Idempotency-Key');

  const bare = bodyOf(await runCli(['generate', 'draft-final', 'vid_abc', '--no-wait']), '/videos/generations/vid_abc/final');
  assert.deepEqual(bare, {});

  const quoted = await runCli(['cost', 'draft-final', 'run_draft1']);
  assert.ok(quoted.some((c) => c.method === 'POST' && c.url.endsWith('/videos/generations/run_draft1/final/estimate')));
  assert.deepEqual(bodyOf(quoted, '/videos/generations/run_draft1/final/estimate'), {});
});

test('draft-final --resolution 4k renders and prices the 4k final', async () => {
  const uhd = bodyOf(await runCli(['generate', 'draft-final', 'run_draft1', '--resolution', '4k', '--no-wait']), '/videos/generations/run_draft1/final');
  assert.deepEqual(uhd, { resolution: '4k' });
  const quoted = bodyOf(await runCli(['cost', 'draft-final', 'run_draft1', '-r', '4k']), '/videos/generations/run_draft1/final/estimate');
  assert.deepEqual(quoted, { resolution: '4k' });
});

test('--draft on Kling 4.5 rides generate AND cost (no client-side Seedance-only gate), -r 480p alone is no draft', async () => {
  const flags = ['-m', 'video.kling_v4_5', '-d', '10', '--draft'];
  const gen = bodyOf(await runCli(['generate', 'video', 'a lighthouse at dusk', ...flags, '--no-wait']), '/videos/generations');
  const est = bodyOf(await runCli(['cost', 'video', 'a lighthouse at dusk', ...flags]), '/models/estimate-cost');
  const { prompt: _prompt, ...genRest } = gen;
  assert.deepEqual(genRest, est);
  assert.equal(est.model, 'video.kling_v4_5');
  assert.equal(est.draft, true);
  // 480p without --draft is NOT a draft: the CLI never turns it on for you.
  const plain = bodyOf(await runCli(['cost', 'video', 'x', '-m', 'video.kling_v4_5', '-r', '480p']), '/models/estimate-cost');
  assert.equal('draft' in plain, false);
  // A Kling 4.5 draft's final goes to the same /final route, by id.
  const final = bodyOf(await runCli(['generate', 'draft-final', 'run_k45', '--no-wait']), '/videos/generations/run_k45/final');
  assert.deepEqual(final, {});
  const quoted = bodyOf(await runCli(['cost', 'draft-final', 'run_k45']), '/videos/generations/run_k45/final/estimate');
  assert.deepEqual(quoted, {});
});

test('draftFinalPath refuses anything that is not an id', () => {
  assert.equal(draftFinalPath(' run_x1 '), '/videos/generations/run_x1/final');
  assert.equal(draftFinalPath('vid_9', true), '/videos/generations/vid_9/final/estimate');
  assert.throws(() => draftFinalPath(''), /run id/);
  assert.throws(() => draftFinalPath('../runs'), /run id/);
});

// ─── A prompt typed after a variadic --ref-* list ────────────────────────────
// `--ref-image <urlOrPath...>` swallows every following word, so the prompt in
// `generate video -m video.seedance_2_5 --ref-video a.mov --ref-image me.jpg
// "make her dance"` landed in the image list: generate died with "missing
// required argument 'prompt'" and cost tried to upload the prompt as a file.

test('a prompt after --ref-image is recovered, identically on generate and cost', async () => {
  const flags = ['-m', 'video.seedance_2_5', '-d', '6', '--ref-video', 'https://cdn.example/a.mov', '--ref-image', 'https://cdn.example/me.jpg'];
  const genCalls = await runCli(['generate', 'video', ...flags, 'make her dance', '--no-wait']);
  const estCalls = await runCli(['cost', 'video', ...flags, 'make her dance']);
  const gen = bodyOf(genCalls, '/videos/generations');
  const est = bodyOf(estCalls, '/models/estimate-cost');
  assert.equal(gen.prompt, 'make her dance');
  assert.deepEqual(gen.reference_image_urls, ['https://cdn.example/me.jpg']);
  const { prompt: _p, ...genRest } = gen;
  assert.deepEqual(genRest, est, 'quote parity');
  assert.ok(!estCalls.some((c) => c.url.endsWith('/uploads')), 'cost never uploads the prompt');
});

test('--ref-image a.jpg b.jpg still takes both files, and a prompt after them is still recovered', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'genfire-refs-'));
  try {
    const a = join(dir, 'a.JPG');
    const b = join(dir, 'b b.png');
    writeFileSync(a, 'a');
    writeFileSync(b, 'b');
    const calls = await runCli(['generate', 'video', '-m', 'video.seedance_2_5', '--ref-image', a, b, 'make them wave', '--no-wait']);
    const gen = bodyOf(calls, '/videos/generations');
    assert.equal(gen.prompt, 'make them wave');
    assert.deepEqual(gen.reference_image_urls, ['https://cdn.example/uploads/a.JPG', 'https://cdn.example/uploads/b%20b.png']);
    // Typed by extension (any case) — never application/octet-stream.
    const uploads = calls.filter((c) => c.url.endsWith('/uploads')).map((c) => c.body);
    // (Uploads run in parallel, so their order is not fixed — the URL order above is.)
    assert.deepEqual(uploads.map((u) => [u.filename, u.content_type]).sort(), [['a.JPG', 'image/jpeg'], ['b b.png', 'image/png']]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the prompt is recovered from whichever variadic list swallowed it, including trims', async () => {
  const gen = bodyOf(
    await runCli(['generate', 'video', '-m', 'video.seedance_2_5', '-d', '5', '--ref-video', 'https://cdn.example/a.mp4', '--ref-video-trim', '0:1-4', 'relight @Video1 at dusk', '--no-wait']),
    '/videos/generations'
  );
  assert.equal(gen.prompt, 'relight @Video1 at dusk');
  assert.deepEqual(gen.reference_video_trims, [{ index: 0, start: 1, end: 4 }]);
  await assert.rejects(runCli(['generate', 'video', '-m', 'video.veo_3_1', '--no-wait']), /Missing the prompt/);
});

test('speech: text after the variadic --audio-url is recovered', async () => {
  const calls = await runCli(['generate', 'speech', '-m', 'speech.seed_audio_1_0', '--audio-url', 'https://cdn.example/v.mp3', 'Hello @Audio1', '--no-wait']);
  const body = bodyOf(calls, '/audio/speech');
  assert.equal(body.text, 'Hello @Audio1');
  assert.deepEqual(body.audio_urls, ['https://cdn.example/v.mp3']);
});

test('speech: Seed Audio 1.5 takes six reference clips, repeated or listed, and needs no voice id', async () => {
  const clips = Array.from({ length: 8 }, (_, i) => `https://cdn.example/voice-${i + 1}.wav`);
  const calls = await runCli([
    'generate', 'speech', '-m', 'speech.seed_audio_1_5',
    '--audio-url', clips[0], clips[1], '--audio-url', clips[2], '--audio-url', ...clips.slice(3),
    '--pitch', '-2', '--format', 'wav', '--sample-rate', '48000',
    'The first speaker says: "Ready?" [0.0s:2.0s] a door slams', '--no-wait',
  ]);
  const body = bodyOf(calls, '/audio/speech');
  assert.equal(body.model, 'speech.seed_audio_1_5');
  assert.equal(body.text, 'The first speaker says: "Ready?" [0.0s:2.0s] a door slams');
  assert.deepEqual(body.audio_urls, clips.slice(0, 6), 'the model takes six; the rest are left off');
  assert.equal(body.voice_id, undefined);
  assert.equal(body.pitch, -2);
  assert.equal(body.output_format, 'wav');
  assert.equal(body.sample_rate, 48000);

  // Every other model keeps the three-clip trim it always had.
  const older = await runCli(['generate', 'speech', '-m', 'speech.seed_audio_1_0', '--audio-url', ...clips, 'Hello @Audio1', '--no-wait']);
  assert.deepEqual(bodyOf(older, '/audio/speech').audio_urls, clips.slice(0, 3));
});

test('speech: Seed TTS 3.0 takes --voice-instruction and a locale --language, and needs no voice id', async () => {
  const calls = await runCli([
    'generate', 'speech', 'Welcome back to the show.', '-m', 'speech.seed_tts_3',
    '--voice-instruction', 'warm and unhurried', '--language', 'en-GB', '--pitch', '2', '--format', 'opus', '--no-wait',
  ]);
  const body = bodyOf(calls, '/audio/speech');
  assert.equal(body.model, 'speech.seed_tts_3');
  assert.equal(body.text, 'Welcome back to the show.');
  assert.equal(body.voice_instruction, 'warm and unhurried');
  // --language rides as language_code; the API reads it as Seed TTS 3.0's `language`.
  assert.equal(body.language_code, 'en-GB');
  assert.equal(body.pitch, 2);
  assert.equal(body.output_format, 'opus');
  assert.equal(body.voice_id, undefined);
});

test('looksLikePrompt: existing paths, URLs, issued run ids and path-shaped words are media; prose is the prompt', () => {
  const nothing = () => false;
  const everything = () => true;
  assert.equal(looksLikePrompt('make her dance', nothing), true);
  assert.equal(looksLikePrompt('dance', nothing), true);
  assert.equal(looksLikePrompt('', nothing), true, 'Recast\'s "" prompt');
  // One word with an underscore is a prompt unless it is a prefix the API issues.
  assert.equal(looksLikePrompt('slow_motion', nothing), true);
  assert.equal(looksLikePrompt('run_abc123', nothing), false);
  assert.equal(looksLikePrompt('dash_video_abc', nothing), false);
  // An EXISTING path is media however it is spelled — file or directory, spaces or none.
  assert.equal(looksLikePrompt('Screen Recording 1.mov', everything), false);
  assert.equal(looksLikePrompt('My Clips', everything), false);
  assert.equal(looksLikePrompt('slow_motion', everything), false);
  // A value that does not exist and has whitespace is prose.
  assert.equal(looksLikePrompt('My Clips', nothing), true);
  assert.equal(looksLikePrompt('make her dance to song.mp3', nothing), true);
  assert.equal(looksLikePrompt('https://cdn.example/a.png', nothing), false);
  assert.equal(looksLikePrompt('./shots/a', nothing), false);
  assert.equal(looksLikePrompt('photo.heic', nothing), false);
});

test('a one-word underscore prompt after --ref-image is recovered, not resolved as a run', async () => {
  const calls = await runCli(['generate', 'video', '-m', 'video.veo_3_1', '--ref-image', 'https://cdn.example/a.png', 'slow_motion', '--no-wait']);
  const gen = bodyOf(calls, '/videos/generations');
  assert.equal(gen.prompt, 'slow_motion');
  assert.deepEqual(gen.reference_image_urls, ['https://cdn.example/a.png']);
  assert.ok(!calls.some((c) => c.url.includes('/runs/slow_motion')), 'no run lookup for a prompt');
});

test('an existing directory with spaces after --ref-image stays media (and fails as "not a file"), never the prompt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'genfire-dir-'));
  try {
    const clips = join(dir, 'My Clips');
    mkdirSync(clips);
    await assert.rejects(
      runCli(['generate', 'video', 'a fox', '-m', 'video.veo_3_1', '--ref-image', clips, '--no-wait']),
      /Path is not a file/
    );
    await assert.rejects(
      runCli(['generate', 'video', '-m', 'video.veo_3_1', '--ref-image', clips, '--no-wait']),
      /Missing the prompt/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recoverTrailingPrompt leaves an explicit prompt alone and refuses two candidates', () => {
  const opts: Record<string, unknown> = { refImage: ['a.png', 'make her dance'] };
  assert.equal(recoverTrailingPrompt('explicit', opts, VIDEO_VARIADIC_FLAGS, () => false), 'explicit');
  assert.deepEqual(opts.refImage, ['a.png', 'make her dance'], 'untouched when the positional had one');
  assert.equal(recoverTrailingPrompt(undefined, opts, VIDEO_VARIADIC_FLAGS, () => false), 'make her dance');
  assert.deepEqual(opts.refImage, ['a.png']);
  const only: Record<string, unknown> = { refImage: ['make her dance'] };
  recoverTrailingPrompt(undefined, only, VIDEO_VARIADIC_FLAGS, () => false);
  assert.equal(only.refImage, undefined, 'an emptied list is dropped');
  assert.throws(
    () => recoverTrailingPrompt(undefined, { refImage: ['a.png', 'one idea'], refAudio: ['b.mp3', 'another idea'] }, VIDEO_VARIADIC_FLAGS, () => false),
    /read as the prompt/
  );
});

// ─── Genjudo: the clip's own sound + "Match the clip" ────────────────────────
// The web Genjudo keeps the clip's sound by default on Motion and Edit, and its
// "Match the clip" sends the clip's frame and measured length. The CLI sent the
// API defaults (a generated soundtrack, 16:9, 5 s) instead.

test('--task reference with one clip and no -a/-d matches the clip, keeps its sound, and quotes what it charges', async () => {
  inspectSeconds = 7.4;
  const flags = ['-m', 'video.seedance_2_5', '--task', 'reference', '--ref-video', 'https://cdn.example/dance.mp4', '--ref-image', 'https://cdn.example/me.jpg'];
  const gen = bodyOf(await runCli(['generate', 'video', 'Transfer the motion in @Video1 onto @Image1', ...flags, '--no-wait']), '/videos/generations');
  const est = bodyOf(await runCli(['cost', 'video', ...flags]), '/models/estimate-cost');
  const { prompt: _p, ...genRest } = gen;
  assert.deepEqual(genRest, est, 'quote parity');
  assert.equal(est.aspect_ratio, 'auto');
  assert.equal(est.duration, 8, 'rounded UP with the sound kept too: it bills what renders');
  assert.equal(est.follow_source, true);
  assert.equal(est.keep_source_audio, true);
  assert.equal(est.generate_audio, false);
});

test('Match the clip: a trim window is what is measured; every sound choice rounds up; -a / -d opt out', async () => {
  inspectSeconds = 7.4;
  const clip = ['-m', 'video.seedance_2_5', '--task', 'reference', '--ref-video', 'https://cdn.example/dance.mp4'];
  const trimmed = bodyOf(await runCli(['cost', 'video', ...clip, '--ref-video-trim', '0:1-6.5']), '/models/estimate-cost');
  assert.equal(trimmed.duration, 6, 'a 5.5 s window with the clip\'s sound kept renders (and bills) 6 s');
  // 0.2–8.2 is 7.999… s in floats: rounded to the millisecond first, so 8 (what the API bills).
  inspectSeconds = 12;
  const window = bodyOf(await runCli(['cost', 'video', ...clip, '--ref-video-trim', '0:0.2-8.2']), '/models/estimate-cost');
  assert.equal(window.duration, 8);
  inspectSeconds = 7.4;
  const generated = bodyOf(await runCli(['cost', 'video', ...clip, '--no-keep-clip-audio']), '/models/estimate-cost');
  assert.equal(generated.duration, 8);
  // Explicit, or the API's one-clip default would put the clip's sound back on.
  assert.equal(generated.keep_source_audio, false);
  assert.equal('generate_audio' in generated, false);
  const fixed = bodyOf(await runCli(['cost', 'video', ...clip, '-a', '9:16', '-d', '6']), '/models/estimate-cost');
  assert.equal(fixed.aspect_ratio, '9:16');
  assert.equal(fixed.duration, 6);
  assert.equal('follow_source' in fixed, false);
  inspectSeconds = 2.1;
  assert.equal(bodyOf(await runCli(['cost', 'video', ...clip]), '/models/estimate-cost').duration, 4, 'clamped to one pass');
  inspectSeconds = null;
  await assert.rejects(runCli(['cost', 'video', ...clip]), /Could not measure the --ref-video .*Pass -d <seconds>/);
  inspectSeconds = 7.4;
});

test('matchClipSeconds rounds UP whatever the sound, to the millisecond first, clamped to 4-30', () => {
  assert.equal(matchClipSeconds(7.4), 8, 'a kept-sound 7.4 s clip bills 8, never 7');
  assert.equal(matchClipSeconds(4.5), 5, 'live 2026-10-12: a 4.5 s window rendered 5.06 s');
  assert.equal(matchClipSeconds(12.9), 13);
  assert.equal(matchClipSeconds(12.1), 13);
  // Millisecond rounding first, like the backend: float noise never adds a second.
  assert.equal(matchClipSeconds(8.2 - 0.2), 8);
  assert.equal(matchClipSeconds(16.1 - 1.1), 15);
  assert.equal(matchClipSeconds(8.0000001), 8);
  assert.equal(matchClipSeconds(30.0004), 30);
  assert.equal(matchClipSeconds(2.1), 4);
  assert.equal(matchClipSeconds(45), 30);
});

test('editing sends the clip-sound fields and auto frame, but never follow_source or a measured length', async () => {
  const flags = ['-m', 'video.seedance_2_5', '--task', 'editing', '--ref-video', 'https://cdn.example/take.mp4'];
  const gen = bodyOf(await runCli(['generate', 'video', 'relight @Video1', ...flags, '--no-wait']), '/videos/generations');
  const est = bodyOf(await runCli(['cost', 'video', 'relight @Video1', ...flags]), '/models/estimate-cost');
  const { prompt: _p, ...genRest } = gen;
  assert.deepEqual(genRest, est);
  assert.equal(est.keep_source_audio, true);
  assert.equal(est.aspect_ratio, 'auto');
  for (const key of ['follow_source', 'duration']) assert.equal(key in est, false);
  const ext = bodyOf(await runCli(['cost', 'video', ...flags.slice(0, 3), 'extension', ...flags.slice(4), '-d', '5']), '/models/estimate-cost');
  for (const key of ['keep_source_audio', 'follow_source']) assert.equal(key in ext, false);
});

test('the CLI fills the one-clip defaults under exactly the API\'s conditions', async () => {
  inspectSeconds = 7.4;
  inspectHasAudio = true;
  const two = await bothBodies(['-m', 'video.seedance_2_5', '--ref-video', 'https://cdn.example/a.mp4', '--ref-video', 'https://cdn.example/b.mp4', '--ref-image', 'https://cdn.example/me.jpg']);
  for (const key of ['aspect_ratio', 'duration', 'follow_source', 'keep_source_audio', 'generate_audio']) assert.equal(key in two, false, `two clips: no ${key}`);
  const twoKept = await bothBodies(['-m', 'video.seedance_2_5', '--ref-video', 'https://cdn.example/a.mp4', '--ref-video', 'https://cdn.example/b.mp4', '--keep-clip-audio', '-d', '6']);
  assert.equal(twoKept.keep_source_audio, true, 'an explicit flag is still sent');
  // A --ref-audio voice: the clip's sound is not kept; the match rounds UP as always.
  const voiced = await bothBodies([...SD25_CLIP, '--ref-audio', 'https://cdn.example/voice.mp3']);
  assert.equal('keep_source_audio' in voiced, false);
  assert.equal('generate_audio' in voiced, false);
  assert.equal(voiced.duration, 8);
  assert.equal(voiced.follow_source, true);
  // A clip with no soundtrack: nothing to keep, generated sound, still rounded UP.
  inspectHasAudio = false;
  const mute = await bothBodies(SD25_CLIP);
  assert.equal('keep_source_audio' in mute, false);
  assert.equal(mute.duration, 8);
  const muteEdit = await bothBodies(['-m', 'video.seedance_2_5', '--task', 'editing', '--ref-video', 'https://cdn.example/take.mp4'], 'relight @Video1');
  assert.equal('keep_source_audio' in muteEdit, false);
  assert.equal(muteEdit.aspect_ratio, 'auto');
  inspectHasAudio = true;
  // An explicit ratio is the caller's: the CLI fills no length or follow_source for it and leaves the
  // call to the API — which still follows the clip when the ratio IS the clip's own (a 9:16 phone clip
  // with -a 9:16) and renders 5 s for any other. Either way cost and generate send the same body.
  const portrait = await bothBodies([...SD25_CLIP, '-a', '9:16']);
  assert.equal(portrait.aspect_ratio, '9:16');
  for (const key of ['duration', 'follow_source']) assert.equal(key in portrait, false);
  assert.equal(portrait.keep_source_audio, true);
  // `-a auto` still follows.
  const auto = await bothBodies([...SD25_CLIP, '-a', 'auto']);
  assert.equal(auto.duration, 8);
  assert.equal(auto.follow_source, true);
  // An unreadable clip on an edit: the sound is left to the API (same rule, its own probe).
  inspectSeconds = null;
  const unread = await bothBodies(['-m', 'video.seedance_2_5', '--task', 'editing', '--ref-video', 'https://cdn.example/take.mp4'], 'relight @Video1');
  for (const key of ['keep_source_audio', 'generate_audio']) assert.equal(key in unread, false);
  inspectSeconds = 7.4;
});

test('Seedance 2.5: --image beside reference media is sent as given — the API folds it into the references', async () => {
  const m = { model: 'video.seedance_2_5', image: 'a.png' };
  assert.doesNotThrow(() => validateVideoFlags({ ...m, refVideo: ['b.mp4'] }));
  assert.doesNotThrow(() => validateVideoFlags({ ...m, refImage: ['b.png'] }));
  // Audio alone is still refused (never the only reference) — before any upload.
  assert.throws(() => validateVideoFlags({ ...m, refAudio: ['v.mp3'] }), /--ref-audio/);
  // Same body for cost and generate: the start frame AND the pool both ride.
  const body = await bothBodies(['-m', 'video.seedance_2_5', '-i', 'https://cdn.example/frame.jpg', '--ref-image', 'https://cdn.example/me.jpg', '-d', '5'], 'she waves at @Image1');
  assert.equal(body.image_url, 'https://cdn.example/frame.jpg');
  assert.deepEqual(body.reference_image_urls, ['https://cdn.example/me.jpg']);
});

test('Genjudo flag validation fails before anything uploads', () => {
  const g = { model: 'video.seedance_2_5', refVideo: ['a.mp4'] };
  assert.throws(() => validateVideoFlags({ ...g, task: 'editing', refVideo: ['a.mp4', 'b.mp4'] }), /ONE clip at a time/);
  assert.throws(() => validateVideoFlags({ ...g, task: 'extension', refVideo: ['a.mp4', 'b.mp4'] }), /ONE clip at a time/);
  assert.throws(() => validateVideoFlags({ model: 'video.veo_3_1', refVideo: ['a.mp4'], keepClipAudio: true }), /Genjudo option/);
  assert.throws(() => validateVideoFlags({ model: 'video.seedance_2_5', keepClipAudio: true }), /pass the clip with --ref-video/);
  assert.doesNotThrow(() => validateVideoFlags({ ...g, task: 'reference', refVideo: ['a.mp4', 'b.mp4'] }));
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.veo_3_1', keepClipAudio: false }));
});

test('--keep-clip-audio on --task extension has no effect: not refused, and nothing is sent for it', async () => {
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.seedance_2_5', refVideo: ['a.mp4'], task: 'extension', keepClipAudio: true }));
  const body = await bothBodies(['-m', 'video.seedance_2_5', '--task', 'extension', '--ref-video', 'https://cdn.example/take.mp4', '--keep-clip-audio'], 'continue @Video1');
  for (const key of ['keep_source_audio', 'generate_audio']) assert.equal(key in body, false, `${key} is not sent on extension`);
});

test('Seedance 2.5: --bitrate is not refused (and not sent); cost -n > 1 is sent for the API to clamp', async () => {
  for (const bitrate of ['high', 'standard']) {
    assert.doesNotThrow(() => validateVideoFlags({ model: 'video.seedance_2_5', bitrate }));
    const body = await bothBodies(['-m', 'video.seedance_2_5', '--bitrate', bitrate, '-d', '5'], 'a fox runs');
    assert.equal('bitrate_mode' in body, false, `--bitrate ${bitrate} has no effect on 2.5`);
  }
  assert.doesNotThrow(() => validateVideoFlags({ model: 'VIDEO.SEEDANCE_2_5', bitrateMode: 'high' }));
  // Seedance 2.0 Standard/Fast take it as before.
  assert.equal((await bothBodies(['-m', 'video.seedance_2_0', '--bitrate', 'high'], 'a fox runs')).bitrate_mode, 'high');
  // A value that is neither is still a local error.
  assert.throws(() => validateVideoFlags({ model: 'video.seedance_2_0', bitrate: 'ultra' }), /standard or high/);
  // Count: sent as given on every model.
  assert.equal(videoEstimateCount('video.seedance_2_5', '2'), 2);
  assert.equal(videoEstimateCount('video.seedance_2_5', undefined), undefined);
  assert.equal(videoEstimateCount('video.veo_3_1', '3'), 3);
  assert.equal(bodyOf(await runCli(['cost', 'video', 'x', '-m', 'video.seedance_2_5', '-n', '3']), '/models/estimate-cost').count, 3);
  assert.equal(bodyOf(await runCli(['cost', 'video', 'x', '-m', 'video.veo_3_1', '-n', '3']), '/models/estimate-cost').count, 3);
});

// ─── Clip sound in the REQUEST BODY, per task (and with no --task) ───────────
// A video.seedance_2_5 run with a clip and no --task runs as `reference` (the
// API leaves the task to the model's default), so it must carry the same
// clip-sound and Match-the-clip fields as an explicit `--task reference` —
// --keep-clip-audio used to be dropped silently there.

async function bothBodies(flags: string[], prompt = 'Transfer the motion in @Video1 onto @Image1') {
  const gen = bodyOf(await runCli(['generate', 'video', prompt, ...flags, '--no-wait']), '/videos/generations');
  const est = bodyOf(await runCli(['cost', 'video', prompt, ...flags]), '/models/estimate-cost');
  const { prompt: _p, ...genRest } = gen;
  assert.deepEqual(genRest, est, `quote parity for ${flags.join(' ')}`);
  return est;
}

const SD25_CLIP = ['-m', 'video.seedance_2_5', '--ref-video', 'https://cdn.example/dance.mp4', '--ref-image', 'https://cdn.example/me.jpg'];

test('no --task: the clip\'s sound is kept by default and the clip is matched, exactly like --task reference', async () => {
  inspectSeconds = 7.4;
  const none = await bothBodies(SD25_CLIP);
  const reference = await bothBodies([...SD25_CLIP, '--task', 'reference']);
  assert.equal('task' in none, false, 'no task is invented on the wire');
  const { task, ...referenceRest } = reference;
  assert.equal(task, 'reference');
  assert.deepEqual(none, referenceRest);
  assert.equal(none.keep_source_audio, true);
  assert.equal(none.generate_audio, false);
  assert.equal(none.aspect_ratio, 'auto');
  assert.equal(none.duration, 8);
  assert.equal(none.follow_source, true);
});

test('no --task: --keep-clip-audio and --no-keep-clip-audio take effect in the body', async () => {
  inspectSeconds = 7.4;
  const kept = await bothBodies([...SD25_CLIP, '--keep-clip-audio', '-d', '6']);
  assert.equal(kept.keep_source_audio, true);
  assert.equal(kept.generate_audio, false);
  assert.equal(kept.duration, 6);
  assert.equal('follow_source' in kept, false, '-d opts out of Match the clip');
  const generated = await bothBodies([...SD25_CLIP, '--no-keep-clip-audio']);
  assert.equal(generated.keep_source_audio, false, 'the opt-out is explicit: the API defaults a one-clip run to the clip\'s sound');
  assert.equal('generate_audio' in generated, false);
  assert.equal(generated.duration, 8, 'rounded UP, the same as with the clip\'s sound kept');
});

test('--task editing keeps the sound in the body; --task extension never does', async () => {
  const take = ['-m', 'video.seedance_2_5', '--ref-video', 'https://cdn.example/take.mp4'];
  const editing = await bothBodies([...take, '--task', 'editing'], 'relight @Video1');
  assert.equal(editing.keep_source_audio, true);
  assert.equal(editing.generate_audio, false);
  assert.equal(editing.aspect_ratio, 'auto');
  for (const key of ['follow_source', 'duration']) assert.equal(key in editing, false);
  const editingGenerated = await bothBodies([...take, '--task', 'editing', '--no-keep-clip-audio'], 'relight @Video1');
  assert.equal(editingGenerated.keep_source_audio, false);
  assert.equal('generate_audio' in editingGenerated, false);
  const extension = await bothBodies([...take, '--task', 'extension', '-d', '5'], 'continue @Video1');
  // Extension gets none of the one-clip defaults — the API applies none there either.
  for (const key of ['keep_source_audio', 'follow_source', 'generate_audio', 'aspect_ratio']) assert.equal(key in extension, false);
  // keep_source_audio has no effect on extension — the opt-out is not sent there either.
  const extensionOptOut = await bothBodies([...take, '--task', 'extension', '-d', '5', '--no-keep-clip-audio'], 'continue @Video1');
  assert.equal('keep_source_audio' in extensionOptOut, false);
  // --no-audio alone already sets generate_audio, which the API reads as the caller's choice.
  const silent = await bothBodies([...take, '--task', 'editing', '--no-audio'], 'relight @Video1');
  assert.equal(silent.generate_audio, false);
  assert.equal('keep_source_audio' in silent, false);
  // ...nor the opt-in: no effect there, so not refused and nothing is sent.
  const extensionOptIn = await bothBodies([...take, '--task', 'extension', '-d', '5', '--keep-clip-audio'], 'continue @Video1');
  for (const key of ['keep_source_audio', 'generate_audio']) assert.equal(key in extensionOptIn, false);
});

// ─── Seedance 2.5 Flash: Genjudo on the speed tier ───────────────────────────
// video.seedance_2_5_flash takes the same request shape, `task` and one-clip
// defaults as video.seedance_2_5 (the API gates both on the 2.5 engine family).
// Without the CLI applying them too, a Flash Genjudo run would quote 16:9 / 5 s
// with a generated soundtrack while the API rendered and billed the clip's own.

const FLASH_CLIP = ['-m', 'video.seedance_2_5_flash', '--ref-video', 'https://cdn.example/dance.mp4', '--ref-image', 'https://cdn.example/me.jpg'];

test('Flash: a one-clip Genjudo run gets the same defaults 2.5 gets, identically on cost and generate', async () => {
  inspectSeconds = 7.4;
  inspectHasAudio = true;
  const flash = await bothBodies(FLASH_CLIP);
  const { model, ...flashRest } = flash;
  const { model: _sd25, ...sd25Rest } = await bothBodies(SD25_CLIP);
  assert.equal(model, 'video.seedance_2_5_flash');
  assert.deepEqual(flashRest, sd25Rest, 'the same body apart from the model');
  assert.equal(flash.follow_source, true);
  assert.equal(flash.keep_source_audio, true);
  const take = ['-m', 'video.seedance_2_5_flash', '--ref-video', 'https://cdn.example/take.mp4'];
  const editing = await bothBodies([...take, '--task', 'editing'], 'relight @Video1');
  assert.equal(editing.aspect_ratio, 'auto');
  assert.equal(editing.keep_source_audio, true);
  for (const key of ['follow_source', 'duration']) assert.equal(key in editing, false);
});

test('Flash: --keep-clip-audio is a Genjudo option there too; --bitrate is not sent', async () => {
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.seedance_2_5_flash', refVideo: ['a.mp4'], keepClipAudio: true }));
  assert.throws(() => validateVideoFlags({ model: 'video.seedance_2_5_flash', keepClipAudio: true }), /pass the clip with --ref-video/);
  const body = await bothBodies(['-m', 'video.seedance_2_5_flash', '--bitrate', 'high', '-d', '5'], 'a fox runs');
  assert.equal('bitrate_mode' in body, false);
});
