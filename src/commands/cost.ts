import { readFile } from 'node:fs/promises';
import { publicApiRequest } from '../client.js';
import { Command } from 'commander';
import { createClient } from '../client.js';
import { bold, cyan, dim, printJson, printResult, yellow } from '../output.js';
import type { EstimateCostRequest, GenFireClient } from '@genfire/sdk';
import { CliError } from '../errors.js';
import { inspectMediaUrl, resolveMediaInput } from '../runHelpers.js';
import {
  addImageRequestOptions,
  addVideoRequestOptions,
  buildImageRequest,
  buildVideoRequest,
  type ImageFlags,
  type VideoFlags,
  buildSpeechExtras,
  draftFinalBody,
  draftFinalPath,
  recoverTrailingPrompt,
  VIDEO_VARIADIC_FLAGS,
  videoEstimateCount
} from '../generationRequests.js';

/** Local paths upload and run ids resolve, exactly as on `generate`. */
function mediaResolver(client: GenFireClient) {
  return async (input: string) => (await resolveMediaInput(client, input)).url;
}

/**
 * The estimate endpoint needs a model; `generate` falls back to the API
 * default. Price the default the same way — but the quote fingerprint hashes
 * the RAW `model` field, so the default is named explicitly in the output and
 * the user is told to pass it to `generate` alongside `--quote`. A marketing
 * template supplies its own model server-side, so it is left alone.
 */
async function withDefaultModel(
  client: GenFireClient,
  body: Record<string, unknown>,
  capability: 'image_generation' | 'video_generation'
): Promise<Record<string, unknown>> {
  if (body.model || body.marketing_template_id) return body;
  const models = await client.listModels();
  const fallback = models.data.find((m) => m.capability === capability && m.is_default);
  if (!fallback) {
    throw new CliError(`No default ${capability} model — pass -m <model>.`, 'missing_model');
  }
  process.stderr.write(
    `${dim(`No -m given — pricing the default model ${fallback.id}. Pass \`-m ${fallback.id}\` to generate too if you use --quote.`)}\n`
  );
  return { ...body, model: fallback.id };
}

export function registerCostCommand(program: Command): void {
  const cost = program.command('cost').description('Estimate the EXACT credit cost of a generation before running it');

  cost.command('request <file>').description('Estimate a complete generation request, including references, templates and task routing')
    .action(async(file:string)=>printJson(await publicApiRequest('POST','/models/estimate-cost',{body:JSON.parse(await readFile(file,'utf8'))})));

  // image / video take EXACTLY the flags `genfire generate image|video` take
  // (generationRequests.ts builds both bodies) so the price quoted here — and
  // its quote_token — is the price the real call is charged.
  addImageRequestOptions(
    cost
      .command('image [prompt]')
      .description('Estimate the credit cost of an image generation — accepts every `generate image` flag')
  )
    .action(async (_prompt: string | undefined, opts: ImageFlags) => {
      const client = await createClient();
      const body = await buildImageRequest(opts, mediaResolver(client));
      await runEstimate(await withDefaultModel(client, body, 'image_generation'));
    });

  addVideoRequestOptions(
    cost
      .command('video [prompt]')
      .description('Estimate the credit cost of a video generation — accepts every `generate video` flag, so references, source clips, Genjudo tasks and LoRAs route (and price) like the real call')
  )
    .option('-n, --count <n>', 'Number of clips to price (estimate only — each `generate video` run makes one). video.seedance_2_5 and Kling 4.0 (video.kling_v4*) render one video per request: a count above 1 is clamped to 1 and quoted as one clip')
    .option('--image-url <url>', 'Deprecated alias of --image')
    .option('--reference-image-urls <urls>', 'Deprecated: comma-separated form of --ref-image')
    .action(async (prompt: string | undefined, opts: VideoFlags & { count?: string; imageUrl?: string; referenceImageUrls?: string }) => {
      // Same recovery as `generate video`: a prompt typed after a --ref-* list
      // is taken back out of it, never uploaded as a file. The prompt itself is
      // not a price input, so it is dropped once recovered.
      recoverTrailingPrompt(prompt, opts, VIDEO_VARIADIC_FLAGS);
      const merged: VideoFlags = {
        ...opts,
        image: opts.image ?? opts.imageUrl,
        refImage: [
          ...(opts.refImage ?? []),
          ...(opts.referenceImageUrls ? opts.referenceImageUrls.split(',').map((s) => s.trim()).filter(Boolean) : [])
        ]
      };
      if (merged.refImage!.length === 0) delete merged.refImage;
      // Parsed before anything uploads. Sent as given: the API clamps a
      // Seedance 2.5 count above 1 to one video.
      const count = videoEstimateCount(merged.model, opts.count);
      const client = await createClient();
      const body = await buildVideoRequest(merged, mediaResolver(client), { inspectMedia: inspectMediaUrl });
      if (count !== undefined) body.count = count;
      await runEstimate(await withDefaultModel(client, body, 'video_generation'));
    });

  // The 1080p / 4k final of a Seedance 2.5 (or 1080p of a Kling 4.5) draft is priced from the DRAFT's
  // own request, so it takes the draft's id rather than generation flags.
  cost
    .command('draft-final <draftId>')
    .description('Price the 1080p (or --resolution 4k) final of a Seedance 2.5 or Kling 4.5 Preview draft (a `generate video --draft` run id) and show until when it can be made (Seedance 2.5: 7 days; Kling 4.5: 14 days, 1080p only)')
    .option('-r, --resolution <resolution>', 'Final resolution to price: 1080p (default) or 4k (Seedance 2.5 only — a Kling 4.5 final is always 1080p)')
    .action(async (draftId: string, opts: { resolution?: string }) => {
      const path = draftFinalPath(draftId, true);
      const client = await createClient();
      const [estimate, credits] = await Promise.all([
        publicApiRequest<{ model: string; credits: number; resolution?: string; expires_at?: string; draft_run_id?: string | null; draft_video_id?: string }>('POST', path, { body: draftFinalBody({ resolution: opts.resolution }) }),
        client.getCredits().catch(() => null)
      ]);
      printResult(
        { ...estimate, balance: credits ? { balance: credits.balance, currency: credits.currency } : undefined },
        () => {
          process.stdout.write(`${bold(estimate.model)}  ${dim(`${estimate.resolution === '4k' ? '4K' : '1080p'} final of a draft`)}\n`);
          process.stdout.write(`${dim('Cost:')}     ${cyan(String(estimate.credits))} credits\n`);
          if (estimate.expires_at) process.stdout.write(`${dim('Until:')}    ${estimate.expires_at}\n`);
          if (credits) {
            const remaining = credits.balance - estimate.credits;
            const tag = remaining < 0 ? yellow(`(would go negative by ${-remaining})`) : `(${remaining} remaining)`;
            process.stdout.write(`${dim('Balance:')}  ${credits.balance} ${tag}\n`);
          }
          process.stdout.write(`${dim(`Render it with: genfire generate draft-final ${draftId.trim()}${estimate.resolution === '4k' ? ' --resolution 4k' : ''}`)}\n`);
        }
      );
    });

  cost
    .command('speech [text]')
    .description('Estimate the credit cost of a speech generation (or a --dialogue-file dialogue)')
    .option('-m, --model <model>', 'Public speech model alias (required unless --dialogue-file, which implies speech.elevenlabs_dialogue_v4; v3 dialogue: speech.elevenlabs_dialogue_v3)')
    .option('--voice-id <id>', 'Voice id (affects the billing rate)')
    .option('--dialogue-file <path>', 'JSON array of { text, voice_id } lines — priced on the characters across all lines')
    .action(async (text: string | undefined, opts: { model?: string; voiceId?: string; dialogueFile?: string }) => {
      const extra = await buildSpeechExtras(text, { dialogueFile: opts.dialogueFile });
      const model = opts.model ?? (extra.dialogue ? 'speech.elevenlabs_dialogue_v4' : undefined);
      if (!model) throw new CliError('-m, --model is required.', 'missing_model');
      await runEstimate({ model, text, voice_id: opts.voiceId, ...(extra.dialogue ? { dialogue: extra.dialogue } : {}) });
    });

  cost
    .command('music [prompt]')
    .description('Estimate the credit cost of a music generation')
    .requiredOption('-m, --model <model>', 'Public music model alias')
    .option('-d, --duration <seconds>', 'Duration in seconds')
    .option('--plan-file <path>', 'ElevenLabs composition plan JSON — its own total length is priced when -d is omitted')
    .option('--details', 'Include detailed metadata')
    .option('--timestamps', 'Include timestamps (implies --details)')
    .option('--reference-audio <urlOrPath>', 'Price an ElevenLabs audio reference (its 30s cap bills on top) — pass the same value as on `generate music`')
    .option('--with-lyrics', 'Price the song as one with lyrics (some models charge less for lyrics than for a prompt alone)')
    .option('--instrumental', 'Price an instrumental (models with a separate instrumental price)')
    .option('--melody-audio <urlOrPath>', 'Price a melody reference (models that take one)')
    .action(async (_prompt: string | undefined, opts: { model: string; duration?: string; planFile?: string; details?: boolean; timestamps?: boolean; referenceAudio?: string; withLyrics?: boolean; instrumental?: boolean; melodyAudio?: string }) => {
      let compositionPlan: unknown;
      if (opts.planFile) {
        try {
          compositionPlan = JSON.parse(await readFile(opts.planFile, 'utf8'));
        } catch (err) {
          throw new CliError(`Could not read --plan-file ${opts.planFile}: ${(err as Error).message}`, 'invalid_plan_file');
        }
      }
      await runEstimate({
        model: opts.model,
        duration_seconds: opts.duration ? Number(opts.duration) : undefined,
        composition_plan: compositionPlan,
        // Same spelling `generate music` sends (undefined unless set).
        include_details: opts.details || opts.timestamps || undefined,
        with_timestamps: opts.timestamps || undefined,
        // Presence-only for the price (the 30-second cap is what is quoted), so
        // nothing is uploaded here; the quote stays spendable on the generate.
        reference_audio_url: opts.referenceAudio || undefined,
        // Presence-only, like the reference: which price applies, not the words.
        lyrics: opts.withLyrics ? '(lyrics)' : undefined,
        force_instrumental: opts.instrumental || undefined,
        melody_audio_url: opts.melodyAudio || undefined
      });
    });

  cost
    .command('transcribe')
    .description('Estimate the credit cost of a transcription (the run measures the audio itself; pass its length here)')
    .option('-m, --model <model>', 'Transcription model alias', 'transcription.whisper_v1')
    .requiredOption('-d, --duration <seconds>', 'Audio length in seconds')
    .action(async (opts: { model: string; duration: string }) => {
      await runEstimate({ model: opts.model, duration_seconds: Number(opts.duration) });
    });

  cost
    .command('upscale-video')
    .description('Estimate the credit cost of a video upscale (Topaz, Flux or LTX 2.5)')
    .option('-s, --scale <factor>', 'Scale factor: 2 or 4 (Topaz), 1.5–3 (Flux); ignored by LTX', '2')
    .option('-e, --engine <engine>', 'Engine: topaz, flux or ltx', 'topaz')
    .option('--mode <mode>', 'Flux only: precise or creative', 'creative')
    .option('-r, --resolution <tier>', 'LTX only: 1080p, 4k or 8k', '4k')
    .option('-d, --duration <seconds>', 'Source clip length in seconds')
    .option('--width <px>', 'Source width in pixels')
    .option('--height <px>', 'Source height in pixels')
    .action(async (opts: { scale: string; engine: string; mode: string; resolution: string; duration?: string; width?: string; height?: string }) => {
      const engine = String(opts.engine || 'topaz').toLowerCase();
      if (engine !== 'topaz' && engine !== 'flux' && engine !== 'ltx') {
        throw new CliError(`Invalid --engine: ${opts.engine}. Use topaz, flux or ltx.`, 'invalid_engine');
      }
      await runEstimate({
        model: engine === 'flux' ? 'video_upscale.flux_video_upscale' : engine === 'ltx' ? 'video_upscale.ltx_2_5' : 'video_upscale.topaz',
        ...(engine === 'ltx' ? { resolution: String(opts.resolution || '4k').toLowerCase() } : { scale_factor: Number(opts.scale) }),
        ...(engine === 'flux' ? { mode: opts.mode } : {}),
        duration: opts.duration ? Number(opts.duration) : undefined,
        source_width: opts.width ? Number(opts.width) : undefined,
        source_height: opts.height ? Number(opts.height) : undefined
      });
    });

  cost
    .command('sfx <prompt>')
    .description('Estimate the credit cost of a sound effect generation')
    .option('-m, --model <model>', 'SFX model: sfx.elevenlabs_v3 (Text to Sound v3) | sfx.elevenlabs_v1 (v2)', 'sfx.elevenlabs_v3')
    .option('-d, --duration <seconds>', 'Duration in seconds')
    .action(async (_prompt: string, opts: { model: string; duration?: string }) => {
      await runEstimate({ model: opts.model, duration_seconds: opts.duration ? Number(opts.duration) : undefined });
    });

  cost
    .command('3d')
    .description('Estimate the credit cost of a 3D model generation')
    .requiredOption('-m, --model <model>', 'Public 3D model alias, e.g. 3d.meshy_v7')
    .option('--no-texture', 'Mesh only (no textures)')
    .option('--pbr', 'Enable PBR maps')
    .option('--rigging', 'Enable auto-rigging')
    .action(async (opts: { model: string; texture?: boolean; pbr?: boolean; rigging?: boolean }) => {
      await runEstimate({
        model: opts.model,
        should_texture: opts.texture,
        enable_pbr: opts.pbr,
        enable_rigging: opts.rigging
      });
    });

  cost
    .command('lipsync')
    .description('Estimate the credit cost of a lipsync generation')
    .requiredOption('-m, --model <model>', 'Public lipsync model alias')
    .option('-d, --duration <seconds>', 'Audio duration in seconds')
    .option('--audio <urlOrPath>', 'The audio track, as on `generate lipsync` (URL, local path or run id) — its length is priced when -d is omitted')
    .option('--audio-url <url>', 'Deprecated alias of --audio')
    .option('--resolution <resolution>', 'lipsync.h3_max_lipsync only: 480P, 768P, 1080P or 2K')
    .action(async (opts: { model: string; duration?: string; audio?: string; audioUrl?: string; resolution?: string }) => {
      const audio = opts.audio ?? opts.audioUrl;
      const client = await createClient();
      await runEstimate({
        model: opts.model,
        duration: opts.duration ? Number(opts.duration) : undefined,
        // `generate lipsync` always sends audio_url, and the quote keys its
        // presence — so pass --audio here for a spendable quote.
        audio_url: audio ? (await resolveMediaInput(client, audio)).url : undefined,
        // Uppercased like `generate lipsync` does.
        resolution: opts.resolution?.toUpperCase()
      });
    });
}

async function runEstimate(input: EstimateCostRequest | Record<string, unknown>): Promise<void> {
  const client = await createClient();
  const [estimate, credits] = await Promise.all([
    client.estimateCost(input as EstimateCostRequest),
    client.getCredits().catch(() => null)
  ]);

  printResult(
    {
      ...estimate,
      balance: credits ? { balance: credits.balance, currency: credits.currency } : undefined
    },
    () => {
      process.stdout.write(`${bold(estimate.model)}  ${dim(estimate.capability)}\n`);
      process.stdout.write(`${dim('Cost:')}     ${cyan(String(estimate.credits))} credits\n`);
      const bd = estimate.breakdown as Record<string, unknown>;
      for (const [key, value] of Object.entries(bd)) {
        process.stdout.write(`${dim(`  ${key}:`)} ${String(value)}\n`);
      }
      if (credits) {
        const remaining = credits.balance - estimate.credits;
        const tag = remaining < 0 ? yellow(`(would go negative by ${-remaining})`) : `(${remaining} remaining)`;
        process.stdout.write(`${dim('Balance:')}  ${credits.balance} ${tag}\n`);
      }
      // The RECEIPT. Without it the price above is a number the user was shown
      // and the charge is whatever the submit recomputes; with it, `--quote`
      // binds the two. Not on the pinned SDK's CostEstimate type yet (the SDK
      // source carries it) — see the scopeFields note in commands/generate.ts.
      const quote = estimate as unknown as { quote_token?: string; expires_at?: string };
      if (quote.quote_token) {
        process.stdout.write(
          `${dim('Quote:')}    ${quote.quote_token}\n` +
          `${dim(`          pass it as --quote to be charged this price${quote.expires_at ? ` (expires ${quote.expires_at})` : ''}\n`)}`
        );
      }
    }
  );
}
