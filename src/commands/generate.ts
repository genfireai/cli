import { Command } from 'commander';
import { GenFireClient } from '@genfire/sdk';
import { randomUUID } from 'node:crypto';
import { createClient, publicApiRequest } from '../client.js';
import { CliError } from '../errors.js';
import { dim, printResult, yellow } from '../output.js';
import {
  downloadOutputs,
  extractOutputUrls,
  inspectMediaUrl,
  lastFrameTargetPath,
  lastFrameUrlOf,
  reportRunCompletion,
  resolveMediaInput,
  waitForRun
} from '../runHelpers.js';
import { uploadLocalFile } from '../upload.js';
import { resolveMentionFromPrompt } from './influencers.js';
import { readExplainerScriptFile } from './explainers.js';
import {
  addImageRequestOptions,
  addVideoRequestOptions,
  buildImageRequest,
  buildUpscaleImageRequest,
  buildVectorizeRequest,
  buildVideoRequest,
  nanoBanana3PromptOptional,
  NANO_BANANA_3_UPSCALE_ALIAS,
  NANO_BANANA_3_UPSCALE_RESOLUTIONS,
  validateImageFlags,
  validateVideoFlags,
  type ImageFlags,
  type UpscaleImageFlags,
  type VideoFlags,
  buildSpeechExtras,
  draftFinalBody,
  draftFinalPath,
  isKling45Alias,
  recoverTrailingPrompt,
  speechReferenceAudioUrls,
  VIDEO_VARIADIC_FLAGS,
  type SpeechExtraFlags,
  buildMusicExtraFields,
  MUSIC_CONDITION_STRENGTHS,
  MUSIC_GENERATION_MODES,
  MUSIC_VOCAL_GENDERS,
  type MusicExtraFlags
} from '../generationRequests.js';

interface CommonGenerateOptions {
  output?: string;
  download: boolean;
  wait: boolean;
  waitTimeout: string;
  waitInterval: string;
  /** --team: which credit pool pays. */
  team?: string;
  /** --project: where the output is filed. Only on commands whose capability files. */
  project?: string;
  /** --quote: spend a price `genfire cost estimate` already showed. */
  quote?: string;
  /** --save-last-frame (video only): also download the still of the final frame. */
  saveLastFrame?: boolean;
  /** --idempotency-key: reuse on a retry so the same request never bills twice. */
  idempotencyKey?: string;
}

/**
 * The Idempotency-Key for a generate call: the caller's own (--idempotency-key)
 * so a retry after a timeout or a dropped connection gets the run already
 * started instead of a second, billed one; otherwise a fresh key per call.
 */
function idempotencyKeyOf(opts: { idempotencyKey?: string }): string {
  const key = typeof opts.idempotencyKey === 'string' ? opts.idempotencyKey.trim() : '';
  return key || randomUUID();
}

/**
 * `--save-last-frame` on the video commands. Not `--last-frame`: that flag
 * already names the INPUT last frame of a first/last-frame clip.
 */
const SAVE_LAST_FRAME_HELP = 'Also download the still of the video\'s final frame (output.last_frame_url, when available) next to it — e.g. shot.mp4 + shot.last-frame.jpg — to pass as --image on the next shot. Without it the URL is printed';

/**
 * `--team` / `--project` / `--quote`, as the wire fields the API takes.
 *
 * Spread into the request and cast at the call site rather than typed on the
 * SDK request objects: the CLI pins @genfire/sdk 0.23.0, whose request types
 * predate run scoping and price quotes. The SDK SOURCE in this repo carries
 * them now (TeamBillable / ProjectFileable / Quotable), so these casts come out
 * on the next SDK cut — same arrangement as `publicApiRequest` in client.ts.
 * The API accepts all three today.
 */
function scopeFields(opts: CommonGenerateOptions): Record<string, string> {
  return {
    ...(opts.team ? { team_id: opts.team } : {}),
    ...(opts.project ? { project_id: opts.project } : {}),
    ...(opts.quote ? { quote_token: opts.quote } : {})
  };
}

/**
 * Read + parse an ElevenLabs music composition plan from a JSON file (the
 * `--plan-file` flag on `generate music`). The file must contain the plan
 * object itself: { sections: [...] } (music_v1) or { chunks: [...] } (music_v2 / music_v2_5).
 */
async function readLyricsFile(path: string): Promise<string> {
  const { readFile } = await import('node:fs/promises');
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    throw new CliError(`Could not read --lyrics-file ${path}: ${(err as Error).message}`, 'invalid_lyrics_file');
  }
}

async function readMusicPlanFile(path: string): Promise<Record<string, unknown>> {
  const { readFile } = await import('node:fs/promises');
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    throw new CliError(`Could not read --plan-file ${path}: ${(err as Error).message}`, 'invalid_plan_file');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CliError(`--plan-file ${path} is not valid JSON: ${(err as Error).message}`, 'invalid_plan_file');
  }
  const plan = parsed as Record<string, unknown> | null;
  if (!plan || typeof plan !== 'object' || Array.isArray(plan) || (!Array.isArray(plan.sections) && !Array.isArray(plan.chunks))) {
    throw new CliError(
      `--plan-file ${path} must contain a composition plan object with a sections (music_v1) or chunks (music_v2 / music_v2_5) array`,
      'invalid_plan_file'
    );
  }
  return plan;
}

/** "a, b" → ["a","b"]; "all" stays a bare string (ElevenLabs takes either). */
function listish(value: string | undefined): string | string[] | undefined {
  if (!value) return undefined;
  const parts = value.split(',').map((p) => p.trim()).filter(Boolean);
  return parts.length === 1 ? parts[0] : parts;
}

function parseDurationSeconds(value: string, flag: string): number {
  const trimmed = value.trim();
  const match = trimmed.match(/^(\d+(?:\.\d+)?)(ms|s|m)?$/i);
  if (!match) {
    throw new CliError(`Invalid duration for ${flag}: ${value}`, 'invalid_duration');
  }
  const amount = Number(match[1]);
  const unit = (match[2] || 's').toLowerCase();
  if (unit === 'ms') return Math.max(1, Math.round(amount));
  if (unit === 'm') return Math.round(amount * 60 * 1000);
  return Math.round(amount * 1000);
}

/**
 * `fileable` is not cosmetic. `project_id` is a 400
 * (`project_filing_unsupported`) on any capability whose output is not an
 * image, video or audio a project can hold — upscales, 3D models and faceless
 * reels among them — so the flag is offered only where the API will take it,
 * rather than accepted here and rejected at the far end.
 */
function commonOptions(cmd: Command, opts: { fileable?: boolean } = {}): Command {
  const withCommon = cmd
    .option('-o, --output <path>', 'Where to save the output. Single file path or directory; defaults to cwd')
    .option('--no-download', "Don't download outputs locally; only print the URLs")
    .option('--no-wait', "Don't wait for the run to finish; print the queued run and exit")
    .option('--wait-timeout <duration>', 'Maximum time to wait, e.g. 15m, 600s', '15m')
    .option('--wait-interval <duration>', 'Polling interval while waiting', '2s')
    .option('--team <teamId>', 'Bill this run to a workspace credit pool instead of your own balance')
    .option('--quote <token>', 'A quote_token from `genfire cost <kind>` (same flags) — charges the price you were quoted')
    .option('--idempotency-key <key>', 'Reuse on a retry: the same key with the same flags returns the run already started instead of billing again');
  return opts.fileable
    ? withCommon.option('--project <projectId>', 'File the result into this project when it completes')
    : withCommon;
}

async function maybeFinish(
  client: GenFireClient,
  runId: string,
  fallbackBase: string,
  options: CommonGenerateOptions
): Promise<void> {
  if (!options.wait) {
    const run = await client.getRun(runId);
    printResult(run, () => {
      process.stderr.write(`${dim('Run queued:')} ${run.id} ${dim(`(${run.status})`)}\n`);
      process.stderr.write(`${dim('Re-check with:')} genfire runs get ${run.id}\n`);
    });
    return;
  }

  const intervalMs = parseDurationSeconds(options.waitInterval, '--wait-interval');
  const timeoutMs = parseDurationSeconds(options.waitTimeout, '--wait-timeout');

  process.stderr.write(`${dim(`Polling run ${runId}...`)}\n`);
  const run = await waitForRun(client, runId, {
    intervalMs,
    timeoutMs,
    onTick: (current, elapsed) => {
      if (current.status !== 'completed' && current.status !== 'failed') {
        process.stderr.write(`${dim(`  status=${current.status} elapsed=${Math.round(elapsed / 1000)}s\r`)}`);
      }
    }
  });
  process.stderr.write('\n');

  if (run.status !== 'completed' || !options.download) {
    reportRunCompletion(run, []);
    return;
  }

  const outputs = extractOutputUrls(run, fallbackBase);
  if (outputs.length === 0) {
    reportRunCompletion(run, []);
    return;
  }
  const written = await downloadOutputs(outputs, options.output);
  // The video alone by default; the final-frame still only when asked for.
  const lastFrame = options.saveLastFrame ? lastFrameUrlOf(run) : null;
  if (lastFrame) {
    const target = lastFrameTargetPath(lastFrame, written, options.output, fallbackBase);
    written.push(...await downloadOutputs([{ url: lastFrame, suggestedName: target }], target));
  }
  reportRunCompletion(run, written, { lastFrameSaved: !!lastFrame });
}

export function registerGenerateCommands(program: Command): void {
  const generate = program.command('generate').description('Generate media (image, video, lipsync, speech, music, sfx, faceless-reel, explainer)');

  // ---- image ----
  // Flags and body come from generationRequests.ts, shared with `genfire cost
  // image` so a quote minted there is spendable here (see that module).
  // `[prompt]`: Nano Banana 3's layers / segment / perception / upscale ids
  // work on the -i picture and take the prompt as optional steering; every
  // other model still needs one (checked below).
  addImageRequestOptions(commonOptions(
    generate
      .command('image [prompt]')
      .usage('<prompt> [options]')
      .description('Generate one or more images from a prompt. Use @<handle> for a trained influencer or a saved element (genfire elements list). GPT Image 2.6 (-m image.gpt_image_26_flare = fast, image.gpt_image_26_sunburst = precision) adds --output-format gif | svg, --reasoning-effort and --markup. Nano Banana 3 (-m image.nano_banana_3) adds 8K, --output-format svg (a layered SVG) and --video; its utilities split (-m image.nano_banana_3_layers --layer …), cut out (image.nano_banana_3_segment --object …), map (image.nano_banana_3_perception --task …) or upscale (image.nano_banana_3_upscale) the -i picture, prompt optional.')
  , { fileable: true }))
    .option('--influencer <id>', 'Explicit influencer id (alternative to @handle in the prompt)')
    .action(async (promptArg: string | undefined, opts: CommonGenerateOptions & ImageFlags & { influencer?: string }) => {
      const prompt = promptArg ?? (nanoBanana3PromptOptional(opts.model) ? '' : undefined);
      if (prompt === undefined) {
        throw new CliError(
          'Missing the prompt, e.g. genfire generate image "a fox in the snow" (pass "" for none).',
          'missing_prompt'
        );
      }
      // Shape checks before anything is uploaded or resolved.
      validateImageFlags(opts);
      const client = await createClient();

      // Influencer: explicit --influencer wins; otherwise the first @handle in
      // the prompt that names one of your influencers. @element handles are
      // left in the prompt — the API resolves those itself.
      let mentions: Array<{ handle: string; influencer_id: string }> | undefined;
      if (opts.influencer) {
        const explicit = await client.getInfluencer(opts.influencer);
        mentions = [{ handle: explicit.handle, influencer_id: explicit.id }];
      } else {
        const fromPrompt = await resolveMentionFromPrompt(prompt, client);
        if (fromPrompt) mentions = [fromPrompt];
      }

      const body = await buildImageRequest(opts, async (input) => (await resolveMediaInput(client, input)).url);
      const run = await client.createImageGeneration(
        { prompt, ...body, mentions, ...scopeFields(opts) } as any,
        { idempotencyKey: idempotencyKeyOf(opts) }
      );
      await maybeFinish(client, run.id, 'image', opts);
    });

  // ---- video ----
  // Same arrangement as image: flags + body shared with `genfire cost video`.
  // `[prompt]`, not `<prompt>`: a prompt typed after a variadic --ref-* list
  // lands IN that list, and commander would refuse the command before the
  // action could take it back (recoverTrailingPrompt). Still required below.
  addVideoRequestOptions(commonOptions(
    generate
      .command('video [prompt]')
      .usage('<prompt> [options]')
      .description('Generate a video from a prompt — text, start/end frame, first/last frame, references, source clip, keyframes or Kling O3 / Kling 4.0 elements. @<handle> binds an influencer or element on reference-capable models.')
  , { fileable: true }))
    .option('--save-last-frame', SAVE_LAST_FRAME_HELP)
    .action(async (promptArg: string | undefined, opts: CommonGenerateOptions & VideoFlags) => {
      const prompt = recoverTrailingPrompt(promptArg, opts, VIDEO_VARIADIC_FLAGS);
      if (prompt === undefined) {
        throw new CliError(
          'Missing the prompt, e.g. genfire generate video "a fox runs through snow" (pass "" for none).',
          'missing_prompt'
        );
      }
      // Shape checks (style, task, trims, frames…) before anything is uploaded.
      validateVideoFlags(opts);
      const client = await createClient();
      const body = await buildVideoRequest(opts, async (input) => (await resolveMediaInput(client, input)).url, {
        inspectMedia: inspectMediaUrl
      });
      const run = await client.createVideoGeneration(
        { prompt, ...body, ...scopeFields(opts) } as any,
        { idempotencyKey: idempotencyKeyOf(opts) }
      );
      if (opts.draft) {
        process.stderr.write(`${dim(isKling45Alias(opts.model) ? 'Draft (480p). For the 1080p final of this shot (within 1 hour of it finishing):' : 'Draft (480p). For the 1080p (or --resolution 4k) final of this shot:')} genfire generate draft-final ${run.id}\n`);
      }
      await maybeFinish(client, run.id, 'video', opts);
    });

  // ---- Seedance 2.5 / Kling 4.5 draft → 1080p (Seedance also 4k) final ----
  // Not commonOptions: the final bills whoever paid for the draft, so --team
  // would only 400, and it has no quote token to spend.
  generate
    .command('draft-final <draftId>')
    .description('Render the native 1080p (or --resolution 4k) FINAL of a Seedance 2.5 or Kling 4.5 Preview draft (a `generate video --draft` run): the same shot — prompt, frames / references, duration, ratio, seed, audio — as a new run. Bills what a direct render at that resolution costs; price it first with `genfire cost draft-final <draftId>`. Within 7 days of the draft (Kling 4.5: 1 hour, 1080p only)')
    .option('-r, --resolution <resolution>', 'Final resolution: 1080p (default) or 4k (Seedance 2.5 only — a Kling 4.5 final is always 1080p)')
    .option('-o, --output <path>', 'Where to save the output. Single file path or directory; defaults to cwd')
    .option('--no-download', "Don't download outputs locally; only print the URLs")
    .option('--no-wait', "Don't wait for the run to finish; print the queued run and exit")
    .option('--wait-timeout <duration>', 'Maximum time to wait, e.g. 15m, 600s', '15m')
    .option('--wait-interval <duration>', 'Polling interval while waiting', '2s')
    .option('--project <projectId>', 'File the result into this project when it completes')
    .option('--save-last-frame', SAVE_LAST_FRAME_HELP)
    .action(async (draftId: string, opts: CommonGenerateOptions & { resolution?: string }) => {
      const path = draftFinalPath(draftId);
      const client = await createClient();
      // Brand-new endpoint: not on the pinned SDK yet (see publicApiRequest).
      const run = await publicApiRequest<{ id: string }>('POST', path, {
        body: draftFinalBody(opts),
        idempotencyKey: idempotencyKeyOf(opts)
      });
      await maybeFinish(client, run.id, 'video', opts);
    });

  // ---- speech ----
  commonOptions(
    generate
      .command('speech [text]')
      .description('Synthesize speech from text — or a multi-voice dialogue with --dialogue-file (speech.elevenlabs_dialogue_v4, or _v3 via -m)')
  , { fileable: true })
    .option('--voice-id <id>', 'Voice id to use (required for ElevenLabs models; for speech.seed_audio_1_0 pass a Seed preset name or omit; speech.seed_audio_1_5 has no preset voices — describe the voice in the text or pass --audio-url clips; for speech.gemini_3_8_flash_tts / _lite_tts pass a prebuilt voice name like Kore, Puck or Charon, or omit; for speech.seed_tts_3 pass one of its 520 preset names like stokie_en or kenta_ja, or omit)')
    .option('-m, --model <model>', 'Speech model alias (default speech.elevenlabs_v4_turbo, or speech.elevenlabs_flash_v2_5 past 10,000 characters, with --speed, or for an account-cloned voice; speech.elevenlabs_v4 = most expressive)')
    .option('--voice-name <name>', 'Optional friendly voice name for logs')
    .option('--format <format>', 'Output format, e.g. mp3_44100_128 (Seed Audio: wav|mp3|pcm|ogg_opus; Seed TTS 3.0: mp3|opus)')
    .option('--audio-url <url...>', 'Reference audio URL(s): speech.seed_audio_1_5 up to 6 (wav/mp3, 2–30 s each; say in the text which speaker uses which, in order), speech.seed_audio_1_0 up to 3 (@Audio1–@Audio3 in the text)')
    .option('--image-url <url>', 'Reference image URL (Seed Audio 1.0 and 1.5; --audio-url wins on 1.5 when both are given)')
    .option('--sample-rate <hz>', 'Output sample rate in Hz: 8000|16000|24000|32000|44100|48000 (Seed Audio and Seed TTS 3.0 only)')
    .option('--speed <speed>', 'Speaking rate: ElevenLabs 0.7–1.2 (without -m, Flash is used automatically; an explicit v4 model ignores it), Seed Audio and Seed TTS 3.0 0.5–2')
    .option('--volume <volume>', 'Volume 0.5–2 (Seed Audio and Seed TTS 3.0 only)')
    .option('--pitch <semitones>', 'Pitch shift in semitones -12..12 (Seed Audio and Seed TTS 3.0 only)')
    .option('--language <code>', 'Spoken language to enforce: ISO 639-1, e.g. es (ElevenLabs Flash/Turbo/v3/v4), or a locale like en-GB / es-MX (speech.seed_tts_3; omit to auto-detect)')
    .option('--seed <n>', 'Seed for best-effort reproducibility (ElevenLabs only)')
    .option('--previous-text <text>', 'Text spoken right BEFORE this chunk — stitching context (ElevenLabs only)')
    .option('--next-text <text>', 'Text spoken right AFTER this chunk — stitching context (ElevenLabs only)')
    .option('--normalize <mode>', 'Text normalization: auto | on | off (ElevenLabs only)')
    .option('--timestamps', 'Include per-word timings in the run output (ElevenLabs only)')
    .option('--influencer <idOrHandle>', "Speak in an influencer's cloned voice — influencer id or @handle (instead of --voice-id)")
    .option('--dialogue-file <path>', 'JSON array of { text, voice_id } lines for a multi-voice dialogue (implies -m speech.elevenlabs_dialogue_v4; pass -m speech.elevenlabs_dialogue_v3 for v3; 2000 characters, 10 voices max)')
    .option('--stability <0-1>', 'Voice stability (ElevenLabs; also read by dialogue)')
    .option('--voice-settings <json>', 'Raw ElevenLabs voice_settings object, e.g. \'{"similarity_boost":0.8,"style":0.3}\'')
    .option('--style <text>', 'Delivery direction — tone, pace, accent — not spoken or billed (Gemini TTS only)')
    .option('--voice-instruction <text>', 'Delivery direction — tone, emotion, pace — not spoken or billed (speech.seed_tts_3 only)')
    .option('--title <title>', 'Optional title for the run')
    .action(async (textArg: string | undefined, opts: CommonGenerateOptions & SpeechExtraFlags & {
      model?: string; voiceId?: string; voiceName?: string; format?: string; style?: string; voiceInstruction?: string;
      audioUrl?: string[]; imageUrl?: string; sampleRate?: string; speed?: string; volume?: string; pitch?: string;
      language?: string; seed?: string; previousText?: string; nextText?: string; normalize?: string; timestamps?: boolean;
      title?: string;
    }) => {
      // `--audio-url <url...>` is variadic, so text typed after it lands in it.
      const text = recoverTrailingPrompt(textArg, opts, ['audioUrl']);
      if (opts.normalize && !['auto', 'on', 'off'].includes(opts.normalize)) {
        throw new CliError('--normalize must be auto, on or off', 'invalid_option');
      }
      const extra = await buildSpeechExtras(text, opts);
      const client = await createClient();
      const run = await client.createSpeech(
        {
          text,
          ...extra,
          title: opts.title,
          voice_id: opts.voiceId,
          voice_name: opts.voiceName,
          model: opts.model ?? (extra.dialogue ? 'speech.elevenlabs_dialogue_v4' : undefined),
          output_format: opts.format,
          language_code: opts.language,
          seed: opts.seed ? Number(opts.seed) : undefined,
          previous_text: opts.previousText,
          next_text: opts.nextText,
          apply_text_normalization: opts.normalize as 'auto' | 'on' | 'off' | undefined,
          with_timestamps: opts.timestamps || undefined,
          audio_urls: speechReferenceAudioUrls(opts.model, opts.audioUrl),
          image_url: opts.imageUrl,
          sample_rate: opts.sampleRate ? Number(opts.sampleRate) : undefined,
          speed: opts.speed ? Number(opts.speed) : undefined,
          volume: opts.volume ? Number(opts.volume) : undefined,
          pitch: opts.pitch ? Number(opts.pitch) : undefined,
          style_instructions: opts.style,
          voice_instruction: opts.voiceInstruction,
          ...scopeFields(opts)
        } as any,
        { idempotencyKey: idempotencyKeyOf(opts) }
      );
      await maybeFinish(client, run.id, 'speech', opts);
    });

  // ---- transcribe ----
  generate
    .command('transcribe <url>')
    .description('Transcribe audio/video to text (Whisper by default, or ElevenLabs Scribe v2 with -m transcription.elevenlabs_scribe_v2 for speaker labels, keyterms and 90+ languages). Accepts a direct audio/video URL or a YouTube URL.')
    .option('-m, --model <model>', 'Transcription model alias: transcription.whisper_v1 (default) | transcription.elevenlabs_scribe_v2')
    .option('--video', 'Treat the URL as a video source (extract audio before transcribing)')
    .option('--youtube', 'Treat the URL as a YouTube link')
    .option('--language <code>', 'Spoken language, ISO 639-1 (Scribe only; omit to auto-detect)')
    .option('--speakers <n>', 'Expected speaker count 1–32 (Scribe only)')
    .option('--no-diarize', 'Skip speaker labelling (Scribe only)')
    .option('--keyterm <term...>', 'Vocabulary to bias recognition towards (Scribe only)')
    .option('--clean', 'Drop fillers and disfluencies (Scribe only)')
    .option('--audio-events', 'Tag non-speech audio events like (laughter) (Scribe only)')
    .option('--speaker-roles', 'Label speakers by role, e.g. interviewer/guest (Scribe only)')
    .option('--detect-entities <types>', 'Comma-separated entity types to detect, or "all" (Scribe only)')
    .option('--redact-entities <types>', 'Comma-separated entity types to redact from the transcript (Scribe only)')
    .option('--team <teamId>', 'Bill this run to a workspace credit pool instead of your own balance')
    .option('--project <projectId>', 'File the transcript against its source audio in this project')
    .option('--quote <token>', 'A quote_token from `genfire cost <kind>` (same flags) — charges the price you were quoted')
    .option('--wait-timeout <duration>', 'Maximum time to wait, e.g. 15m, 600s', '15m')
    .option('--wait-interval <duration>', 'Polling interval while waiting', '3s')
    .action(async (url: string, opts: {
      model?: string; video?: boolean; youtube?: boolean;
      language?: string; speakers?: string; diarize?: boolean; keyterm?: string[]; clean?: boolean;
      audioEvents?: boolean; speakerRoles?: boolean; detectEntities?: string; redactEntities?: string;
      team?: string; project?: string; quote?: string;
      waitTimeout: string; waitInterval: string;
    }) => {
      const client = await createClient();
      const scribe = {
        language: opts.language,
        num_speakers: opts.speakers ? Number(opts.speakers) : undefined,
        diarize: opts.diarize === false ? false : undefined,
        keyterms: opts.keyterm && opts.keyterm.length > 0 ? opts.keyterm : undefined,
        no_verbatim: opts.clean || undefined,
        tag_audio_events: opts.audioEvents || undefined,
        detect_speaker_roles: opts.speakerRoles || undefined,
        entity_detection: listish(opts.detectEntities),
        entity_redaction: listish(opts.redactEntities)
      };
      const scope = scopeFields(opts as CommonGenerateOptions);
      const body = opts.youtube
        ? { youtube_url: url, model: opts.model, ...scribe, ...scope }
        : opts.video
          ? { video_url: url, model: opts.model, ...scribe, ...scope }
          : { audio_url: url, model: opts.model, ...scribe, ...scope };

      const run = await client.createTranscription(body as any, { idempotencyKey: randomUUID() });

      process.stderr.write(`${dim(`Polling run ${run.id}...`)}\n`);
      const finished = await waitForRun(client, run.id, {
        intervalMs: parseDurationSeconds(opts.waitInterval, '--wait-interval'),
        timeoutMs: parseDurationSeconds(opts.waitTimeout, '--wait-timeout'),
        onTick: (current, elapsed) => {
          if (current.status !== 'completed' && current.status !== 'failed') {
            process.stderr.write(`${dim(`  status=${current.status} elapsed=${Math.round(elapsed / 1000)}s\r`)}`);
          }
        }
      });
      process.stderr.write('\n');

      if (finished.status !== 'completed') {
        throw new CliError(
          `Transcription run ${finished.id} ${finished.status}${finished.error ? `: ${finished.error.message}` : ''}`,
          'transcription_failed'
        );
      }

      const output = (finished.output || {}) as { text?: string };
      // Default: print the transcript text to stdout (pipe-friendly).
      // With the global --json flag, printResult emits the full run JSON
      // (text + words + segments + language).
      printResult(finished, () => {
        process.stdout.write(`${output.text || ''}\n`);
      });
    });

  // ---- music ----
  commonOptions(
    generate
      .command('music [prompt]')
      .description('Generate music from a prompt, or from a composition plan via --plan-file')
  , { fileable: true })
    .option('-m, --model <model>', 'Music model alias (default music.elevenlabs_music_v2_5 — newest ElevenLabs | music.elevenlabs_music_v2 | music.elevenlabs_music_v1 (deprecated upstream) | music.lyria_3_5 | music.lyria3_pro | music.minimax_music_3)')
    .option('-d, --duration <seconds>', 'Duration in seconds. ElevenLabs prompt mode: 3-600. MiniMax Music 3: an upper bound of 1-300 (default 60) that billing is charged on. Lyria (3.5 / 3 Pro) ignores it — steer length in the prompt')
    .option('--plan-file <path>', 'JSON file with an ElevenLabs composition plan instead of a prompt: { sections: [...] } for music_v1 or { chunks: [...] } for music_v2 / music_v2_5 (a chunks plan with no --model runs on the default music_v2_5)')
    .option('--seed <n>', 'Random seed for more consistent results (with --plan-file only)')
    .option('--flex-sections', 'Let music_v1 flex section durations of a --plan-file for quality (durations are strict by default)')
    .option('--format <format>', 'Output format')
    .option('--instrumental', 'Force an instrumental (no vocals; ElevenLabs prompt mode only)')
    .option('--image-url <url>', 'Image URL used as inspiration (Lyria 3.5 / 3 Pro only)')
    .option('--negative-prompt <text>', 'Deprecated — no music model supports negative prompting; ignored')
    .option('--lyrics <text>', 'Lyrics to sing — REQUIRED for music.minimax_music_3; ElevenLabs sings them as written (prompt mode, up to 4000 chars). Each structure tag ([verse], [chorus], ...) on its own line')
    .option('--lyrics-file <path>', 'Read the lyrics from a text file instead of --lyrics')
    .option('--steps <n>', 'Flow-matching steps per 8s chunk, 1-100 (MiniMax Music 3 only)')
    .option('--guidance <n>', 'Classifier-free guidance scale, 0-20 (MiniMax Music 3 only)')
    .option('--video <urlOrPath>', 'Score a video: video-to-music (ElevenLabs music models only; not with --plan-file)')
    .option('--tag <tag>', 'Style tag to steer the track, e.g. --tag lofi --tag "female vocals" (up to 10; ElevenLabs)', (v: string, p: string[]) => p.concat([v]), [] as string[])
    .option('--details', 'Return detailed metadata (composition plan + song metadata) with the track (ElevenLabs; priced — see `genfire cost music --details`)')
    .option('--timestamps', 'Include word timestamps (implies --details)')
    .option('--store-for-inpainting', 'Keep the song editable for later inpainting (ElevenLabs, with --details)')
    .option('--vocal <id>', 'Sing with a VOCAL or STYLE (ElevenLabs finetune id from `genfire vocals list`); with no -m the song runs on the vocal\'s base model')
    .option('--vocal-strength <n>', 'With --vocal: how strongly to apply it, 0-2 (default 1)')
    .option('--generation-mode <mode>', `ElevenLabs: ${MUSIC_GENERATION_MODES.join(' | ')} (default track)`)
    .option('--phonetic-names', 'ElevenLabs: sing proper names phonetically')
    .option('--waveform', 'ElevenLabs, with --details: also return output.waveform')
    .option('--reference-audio <urlOrPath>', 'ElevenLabs audio reference that steers genre and groove (URL, local file or run id; up to 30s used, billed on top — price it with `genfire cost music --reference-audio`)')
    .option('--reference-start-ms <ms>', 'Where the 30s reference window starts, in ms')
    .option('--condition-strength <level>', `How closely to follow the reference: ${MUSIC_CONDITION_STRENGTHS.join(' | ')}`)
    .option('--add-sfx', 'With --video: add sound effects cued to the footage')
    .option('--separate-tracks', 'With --video --add-sfx: deliver music and SFX as separate files (output.sfx_url)')
    .option('--use-audio-as-reference', 'With --video: follow the video\'s own soundtrack as a reference')
    .option('--melody-audio <urlOrPath>', 'A melody for the song to follow, on models that take one (URL, local file or run id; see `genfire models get <model>`)')
    .option('--vocal-gender <gender>', `Singer gender on models that take it, with lyrics: ${MUSIC_VOCAL_GENDERS.join(' | ')}`)
    .action(async (prompt: string | undefined, opts: CommonGenerateOptions & MusicExtraFlags & {
      model?: string; duration?: string; planFile?: string; seed?: string; flexSections?: boolean;
      format?: string; instrumental?: boolean; imageUrl?: string; negativePrompt?: string;
      lyrics?: string; lyricsFile?: string; steps?: string; guidance?: string;
      video?: string; tag?: string[]; details?: boolean; timestamps?: boolean; storeForInpainting?: boolean;
    }) => {
      const compositionPlan = opts.planFile ? await readMusicPlanFile(opts.planFile) : undefined;
      // Lyrics alone are a complete request on the models that sing supplied
      // words with no description (the API says so when a model needs a prompt).
      if (!prompt && !compositionPlan && !opts.lyrics && !opts.lyricsFile) {
        throw new CliError('Provide a prompt or --plan-file.', 'missing_prompt');
      }
      if (prompt && compositionPlan) {
        throw new CliError('A prompt and --plan-file cannot be used together.', 'invalid_arguments');
      }
      if (opts.lyrics && opts.lyricsFile) {
        throw new CliError('--lyrics and --lyrics-file cannot be used together.', 'invalid_arguments');
      }
      const lyrics = opts.lyricsFile
        ? await readLyricsFile(opts.lyricsFile)
        : opts.lyrics;
      // MiniMax Music 3 sings supplied lyrics and writes none of its own —
      // fail here rather than after a round-trip to the API.
      if (opts.model === 'music.minimax_music_3' && !lyrics?.trim()) {
        throw new CliError(
          'music.minimax_music_3 requires lyrics — pass --lyrics or --lyrics-file. Use music.lyria_3_5 to have the model write the words.',
          'missing_lyrics'
        );
      }
      if (opts.video && compositionPlan) {
        throw new CliError('--video (video-to-music) and --plan-file cannot be used together.', 'invalid_arguments');
      }
      // Validate the 2026-11 flags locally BEFORE any upload.
      const extras = buildMusicExtraFields(opts, { hasVideo: Boolean(opts.video) });
      const client = await createClient();
      const videoUrl = opts.video ? (await resolveMediaInput(client, opts.video)).url : undefined;
      const referenceAudioUrl = opts.referenceAudio ? (await resolveMediaInput(client, opts.referenceAudio)).url : undefined;
      const melodyAudioUrl = opts.melodyAudio ? (await resolveMediaInput(client, opts.melodyAudio)).url : undefined;
      const run = await client.createMusic(
        {
          prompt,
          composition_plan: compositionPlan,
          video_url: videoUrl,
          tags: opts.tag && opts.tag.length > 0 ? opts.tag.slice(0, 10) : undefined,
          // Same spelling `genfire cost music` sends, so its quote is spendable here.
          include_details: opts.details || opts.timestamps || undefined,
          with_timestamps: opts.timestamps || undefined,
          store_for_inpainting: opts.storeForInpainting || undefined,
          model: opts.model,
          duration_seconds: opts.duration ? Number(opts.duration) : undefined,
          seed: opts.seed ? Number(opts.seed) : undefined,
          respect_sections_durations: opts.flexSections ? false : undefined,
          output_format: opts.format,
          force_instrumental: opts.instrumental,
          image_url: opts.imageUrl,
          negative_prompt: opts.negativePrompt,
          lyrics: lyrics?.trim() || undefined,
          num_inference_steps: opts.steps ? Number(opts.steps) : undefined,
          guidance_scale: opts.guidance ? Number(opts.guidance) : undefined,
          ...extras,
          ...(referenceAudioUrl ? { reference_audio_url: referenceAudioUrl } : {}),
          ...(melodyAudioUrl ? { melody_audio_url: melodyAudioUrl } : {}),
          ...scopeFields(opts)
        } as any,
        { idempotencyKey: idempotencyKeyOf(opts) }
      );
      await maybeFinish(client, run.id, 'music', opts);
    });

  // ---- sfx ----
  commonOptions(
    generate
      .command('sfx <prompt>')
      .description('Generate a sound effect from a prompt')
  , { fileable: true })
    .option('-m, --model <model>', 'SFX model: sfx.elevenlabs_v3 (default, Text to Sound v3) | sfx.elevenlabs_v1 (Text to Sound v2, removed 2027-03-01)')
    .option('--sfx-model <model>', 'Same as -m')
    .option('-d, --duration <seconds>', 'Duration in seconds')
    .option('--format <format>', 'Output format')
    .option('--prompt-influence <weight>', 'Prompt influence (0..1)')
    .option('--loop', 'Loop the generated sound')
    .action(async (prompt: string, opts: CommonGenerateOptions & {
      model?: string; sfxModel?: string; duration?: string; format?: string; promptInfluence?: string; loop?: boolean;
    }) => {
      if (opts.model && opts.sfxModel && opts.model !== opts.sfxModel) {
        throw new CliError('-m and --sfx-model name different models; pass one.', 'invalid_arguments');
      }
      const client = await createClient();
      const run = await client.createSoundEffect(
        {
          prompt,
          model: opts.model || opts.sfxModel,
          duration_seconds: opts.duration ? Number(opts.duration) : undefined,
          output_format: opts.format,
          prompt_influence: opts.promptInfluence ? Number(opts.promptInfluence) : undefined,
          loop: opts.loop,
          ...scopeFields(opts)
        } as any,
        { idempotencyKey: idempotencyKeyOf(opts) }
      );
      await maybeFinish(client, run.id, 'sfx', opts);
    });

  // ---- lipsync ----
  commonOptions(
    generate
      .command('lipsync')
      .description('Lip-sync a video — or animate a photo (--image) — to an audio track')
  , { fileable: true })
    .option('--video <urlOrPath>', 'Source video URL or local path (auto-uploaded)')
    .option('--image <urlOrPath>', 'Photo to animate instead of a video (uses lipsync.h3_max_lipsync; audio must be 5–14.8s)')
    .option('--resolution <resolution>', 'With --image: 480P, 768P (default), 1080P or 2K')
    .option('--transcription', 'With --image: transcribe the audio to guide the mouth shapes')
    .requiredOption('--audio <urlOrPath>', 'Source audio URL or local path (auto-uploaded)')
    .option('-m, --model <model>', 'Lipsync model alias')
    .option('--sync-mode <mode>', 'Sync mode: cut_off, loop, bounce, silence, remap')
    .option('--title <title>', 'Optional title')
    .option('--description <description>', 'Optional description')
    .option('-d, --duration <seconds>', 'Duration override')
    .action(async (opts: CommonGenerateOptions & {
      video?: string; image?: string; resolution?: string; transcription?: boolean;
      audio: string; model?: string;
      syncMode?: string; title?: string; description?: string; duration?: string;
    }) => {
      if (Boolean(opts.video) === Boolean(opts.image)) {
        throw new CliError('Pass exactly one of --video or --image.', 'invalid_lipsync_source');
      }
      const validResolutions = new Set(['480P', '768P', '1080P', '2K']);
      const resolution = opts.resolution?.toUpperCase();
      if (resolution && (!opts.image || !validResolutions.has(resolution))) {
        throw new CliError(
          opts.image ? `Invalid --resolution: ${opts.resolution}` : '--resolution only applies with --image.',
          'invalid_resolution'
        );
      }
      const client = await createClient();
      const videoUrl = opts.video ? (await resolveMediaInput(client, opts.video)).url : undefined;
      const imageUrl = opts.image ? (await resolveMediaInput(client, opts.image)).url : undefined;
      const audioUrl = (await resolveMediaInput(client, opts.audio)).url;
      const validSyncModes = new Set(['cut_off', 'loop', 'bounce', 'silence', 'remap']);
      if (opts.syncMode && !validSyncModes.has(opts.syncMode)) {
        throw new CliError(`Invalid --sync-mode: ${opts.syncMode}`, 'invalid_sync_mode');
      }
      const run = await client.createLipsyncGeneration(
        {
          video_url: videoUrl,
          image_url: imageUrl,
          resolution,
          enable_transcription: opts.transcription || undefined,
          audio_url: audioUrl,
          // A photo only has one engine; a video keeps the API default.
          model: opts.model ?? (imageUrl ? 'lipsync.h3_max_lipsync' : undefined),
          sync_mode: opts.syncMode as ('cut_off' | 'loop' | 'bounce' | 'silence' | 'remap') | undefined,
          title: opts.title,
          description: opts.description,
          duration: opts.duration ? Number(opts.duration) : undefined,
          ...scopeFields(opts)
        } as any,
        { idempotencyKey: idempotencyKeyOf(opts) }
      );
      await maybeFinish(client, run.id, 'lipsync', opts);
    });

  // ---- 3D model ----
  commonOptions(
    generate
      .command('3d')
      .description('Generate a 3D mesh (GLB) from one image, or 1–4 images of the same object from different angles')
  )
    .requiredOption('--image <urlOrPath...>', 'Source image(s), 1–4 of the SAME object. URL or local path (auto-uploaded)')
    .option('-m, --model <model>', 'model_3d_generation alias (see: genfire models list)')
    .option('--no-texture', 'Skip texture generation')
    .option('--pbr', 'Generate physically-based rendering maps')
    .option('--rigging', 'Produce a rigged skeleton')
    .option('--animation', 'Animate the rigged mesh (requires --rigging)')
    .option('--animation-action-id <id>', 'Animation library action, 0–696 (requires --animation)')
    .option('--rigging-height <meters>', 'Real-world height in metres for a rigged mesh')
    .option('--topology <type>', 'quad | triangle')
    .option('--target-polycount <count>', 'Target poly count, 100–300000')
    .option('--model-type <type>', 'standard | lowpoly')
    .option('--ultra', 'Higher-fidelity geometry with finer surface detail (Meshy v7, single image only)')
    .option('--remesh', 'Remesh the generated geometry')
    .option('--pose-mode <mode>', 'a-pose | t-pose')
    .option('--symmetry <mode>', 'off | auto | on')
    .option('--texture-prompt <text>', 'Steer texturing (with textures enabled)')
    .action(async (opts: CommonGenerateOptions & {
      image: string[]; model?: string; texture: boolean; pbr?: boolean; rigging?: boolean;
      animation?: boolean; animationActionId?: string; riggingHeight?: string; topology?: string;
      targetPolycount?: string; modelType?: string; ultra?: boolean; remesh?: boolean; poseMode?: string;
      symmetry?: string; texturePrompt?: string;
    }) => {
      if (opts.image.length > 4) {
        throw new CliError('--image accepts at most 4 images (multi-image-to-3D).', 'too_many_images');
      }
      if (opts.animation && !opts.rigging) {
        throw new CliError('--animation requires --rigging.', 'animation_requires_rigging');
      }
      if (opts.topology && opts.topology !== 'quad' && opts.topology !== 'triangle') {
        throw new CliError(`Invalid --topology: ${opts.topology}. Use quad or triangle.`, 'invalid_topology');
      }
      if (opts.modelType && opts.modelType !== 'standard' && opts.modelType !== 'lowpoly') {
        throw new CliError(`Invalid --model-type: ${opts.modelType}. Use standard or lowpoly.`, 'invalid_model_type');
      }
      if (opts.poseMode && opts.poseMode !== 'a-pose' && opts.poseMode !== 't-pose') {
        throw new CliError(`Invalid --pose-mode: ${opts.poseMode}. Use a-pose or t-pose.`, 'invalid_pose_mode');
      }
      if (opts.symmetry && !['off', 'auto', 'on'].includes(opts.symmetry)) {
        throw new CliError(`Invalid --symmetry: ${opts.symmetry}. Use off, auto, or on.`, 'invalid_symmetry');
      }

      const polycount = opts.targetPolycount === undefined ? undefined : Number(opts.targetPolycount);
      if (polycount !== undefined && (!Number.isInteger(polycount) || polycount < 100 || polycount > 300000)) {
        throw new CliError('--target-polycount must be an integer between 100 and 300000.', 'invalid_target_polycount');
      }
      const actionId = opts.animationActionId === undefined ? undefined : Number(opts.animationActionId);
      if (actionId !== undefined && (!Number.isInteger(actionId) || actionId < 0 || actionId > 696)) {
        throw new CliError('--animation-action-id must be an integer between 0 and 696.', 'invalid_animation_action_id');
      }
      const riggingHeight = opts.riggingHeight === undefined ? undefined : Number(opts.riggingHeight);
      if (riggingHeight !== undefined && (!Number.isFinite(riggingHeight) || riggingHeight <= 0)) {
        throw new CliError('--rigging-height must be a positive number.', 'invalid_rigging_height');
      }

      const client = await createClient();
      const imageUrls: string[] = [];
      for (const image of opts.image) {
        imageUrls.push((await resolveMediaInput(client, image)).url);
      }

      const run = await client.create3dModelGeneration(
        {
          image_url: imageUrls.length === 1 ? imageUrls[0] : undefined,
          image_urls: imageUrls.length > 1 ? imageUrls : undefined,
          model: opts.model,
          should_texture: opts.texture,
          enable_pbr: opts.pbr,
          enable_rigging: opts.rigging,
          enable_animation: opts.animation,
          animation_action_id: actionId,
          rigging_height_meters: riggingHeight,
          topology: opts.topology as ('quad' | 'triangle') | undefined,
          target_polycount: polycount,
          model_type: opts.modelType as ('standard' | 'lowpoly') | undefined,
          ultra_mode: opts.ultra,
          should_remesh: opts.remesh,
          pose_mode: opts.poseMode as ('a-pose' | 't-pose') | undefined,
          symmetry_mode: opts.symmetry as ('off' | 'auto' | 'on') | undefined,
          texture_prompt: opts.texturePrompt,
          ...scopeFields(opts)
        } as any,
        { idempotencyKey: idempotencyKeyOf(opts) }
      );
      await maybeFinish(client, run.id, '3d-model', opts);
    });

  // ---- upscale image ----
  commonOptions(
    generate
      .command('upscale-image')
      .description('Upscale an image 2× or 4× (Topaz, the default), or to 2K, 4K or 8K with Nano Banana 3 (-m image.nano_banana_3_upscale -r 4K; priced per tier — see the price with `genfire cost image "" -m image.nano_banana_3_upscale -i <image> -r 4K`)')
  )
    .requiredOption('--image <urlOrPath>', 'Source image URL or local path (auto-uploaded)')
    // No commander default: Topaz gets 2 in the builder, Nano Banana 3 none.
    .option('-s, --scale <factor>', 'Topaz scale factor: 2 or 4 (default 2)')
    .option('-m, --model <model>', `Omit for Topaz; ${NANO_BANANA_3_UPSCALE_ALIAS} = Nano Banana 3 to a target --resolution`)
    .option('-r, --resolution <tier>', `${NANO_BANANA_3_UPSCALE_ALIAS}: ${NANO_BANANA_3_UPSCALE_RESOLUTIONS.join(', ')} (default 2K; 8K wants a source of 2K or more). Given without -m, Nano Banana 3 runs`)
    .action(async (opts: CommonGenerateOptions & UpscaleImageFlags) => {
      // Flag checks (scale, tier) before anything uploads: the builder
      // validates first, and resolves the image last.
      const client = await createClient();
      const body = await buildUpscaleImageRequest(opts, async (input) => (await resolveMediaInput(client, input)).url);
      const run = await client.upscaleImage(
        { ...body, ...scopeFields(opts) } as any,
        { idempotencyKey: idempotencyKeyOf(opts) }
      );
      await maybeFinish(client, run.id, 'upscaled', opts);
    });

  // ---- upscale video ----
  commonOptions(
    generate
      .command('upscale-video')
      .description('Upscale a video — Topaz 2×/4× (default), Flux 1.5×–3×, or LTX 2.5 to 1080p/4K/8K')
  )
    .requiredOption('--video <urlOrPath>', 'Source video URL or local path (auto-uploaded)')
    .option('-s, --scale <factor>', 'Scale factor: 2 or 4 (Topaz), 1.5–3 (Flux); ignored by LTX', '2')
    .option('-e, --engine <engine>', 'Engine: topaz, flux or ltx', 'topaz')
    .option('--mode <mode>', 'Flux only: precise or creative', 'creative')
    .option('--prompt <text>', 'Flux only: guides the creative pass')
    .option('-r, --resolution <tier>', 'LTX only: 1080p, 4k or 8k', '4k')
    .action(async (opts: CommonGenerateOptions & { video: string; scale: string; engine: string; mode: string; prompt?: string; resolution: string }) => {
      const engine = String(opts.engine || 'topaz').toLowerCase();
      if (engine !== 'topaz' && engine !== 'flux' && engine !== 'ltx') {
        throw new CliError(`Invalid --engine: ${opts.engine}. Use topaz, flux or ltx.`, 'invalid_engine');
      }
      const scale = Number(opts.scale);
      const resolution = String(opts.resolution || '4k').toLowerCase();
      // Each engine validates only its own knob — Flux takes a float, Topaz
      // the integer pair the command has always accepted, LTX a target tier.
      if (engine === 'ltx') {
        if (resolution !== '1080p' && resolution !== '4k' && resolution !== '8k') {
          throw new CliError(`Invalid --resolution: ${opts.resolution}. Use 1080p, 4k or 8k.`, 'invalid_resolution');
        }
      } else if (engine === 'flux') {
        if (!Number.isFinite(scale) || scale < 1.5 || scale > 3) {
          throw new CliError(`Invalid --scale: ${opts.scale}. Flux accepts 1.5–3.`, 'invalid_scale_factor');
        }
        if (opts.mode !== 'precise' && opts.mode !== 'creative') {
          throw new CliError(`Invalid --mode: ${opts.mode}. Use precise or creative.`, 'invalid_mode');
        }
      } else if (scale !== 2 && scale !== 4) {
        throw new CliError(`Invalid --scale: ${opts.scale}. Use 2 or 4.`, 'invalid_scale_factor');
      }
      const client = await createClient();
      const sourceVideoUrl = (await resolveMediaInput(client, opts.video)).url;
      const run = await client.upscaleVideo(
        {
          source_video_url: sourceVideoUrl,
          ...(engine === 'ltx'
            ? { model: 'video_upscale.ltx_2_5', resolution }
            : { scale_factor: scale }),
          ...(engine === 'flux'
            ? {
                model: 'video_upscale.flux_video_upscale' as const,
                mode: opts.mode as 'precise' | 'creative',
                ...(opts.prompt ? { prompt: opts.prompt } : {}),
              }
            : {}),
          ...scopeFields(opts)
        } as any,
        { idempotencyKey: idempotencyKeyOf(opts) }
      );
      await maybeFinish(client, run.id, 'upscaled', opts);
    });

  // ---- remove background ----
  commonOptions(
    generate
      .command('remove-bg')
      .description('Cut the background out of an image (BRIA)')
  , { fileable: true })
    .requiredOption('--image <urlOrPath>', 'Source image URL or local path (auto-uploaded)')
    .action(async (opts: CommonGenerateOptions & { image: string }) => {
      const client = await createClient();
      const imageUrl = (await resolveMediaInput(client, opts.image)).url;
      const run = await client.removeBackground(
        { image_url: imageUrl, ...scopeFields(opts) } as any,
        { idempotencyKey: idempotencyKeyOf(opts) }
      );
      await maybeFinish(client, run.id, 'cutout', opts);
    });

  // ---- vectorize (Ideogram image-to-vector) ----
  // remove-bg's twin: a fixed model, one image in, an SVG out. To generate a
  // NEW vector from a prompt: `generate image -m image.ideogram_vector`.
  commonOptions(
    generate
      .command('vectorize')
      .description('Trace an image into a true SVG (Ideogram Vectorize)')
  , { fileable: true })
    .requiredOption('--image <urlOrPath>', 'Source image (JPEG, PNG or WebP): URL, local path (auto-uploaded) or a completed run id')
    .option('--mode <mode>', 'default (finer detail) or simple (fewer, cleaner shapes). Same price')
    .action(async (opts: CommonGenerateOptions & { image: string; mode?: string }) => {
      const client = await createClient();
      const body = await buildVectorizeRequest(opts, async (input) => (await resolveMediaInput(client, input)).url);
      // Brand-new endpoint: not on the pinned SDK yet (see publicApiRequest).
      const run = await publicApiRequest<{ id: string }>('POST', '/images/vectorize', {
        body: { ...body, ...scopeFields(opts) },
        idempotencyKey: idempotencyKeyOf(opts)
      });
      await maybeFinish(client, run.id, 'vector', opts);
    });

  // ---- faceless reel ----
  // Reels are a multi-minute pipeline, so default the wait window higher than
  // the shared 15m (commonOptions sets it; we override the default below).
  {
    const reel = commonOptions(
      generate
        .command('faceless-reel <topic>')
        .description('Generate a vertical (9:16) faceless reel: script → voiceover → style-locked images → music → captioned video')
    )
      .option('-p, --preset <id>', 'Niche preset id (see: genfire faceless-reels presets)')
      .option('-s, --style <id>', 'Visual style id (see: genfire faceless-reels styles)')
      .option('-d, --duration <seconds>', 'Target length in seconds (10–600, up to 10 minutes)')
      .option('-c, --caption-preset <id>', 'Caption preset id (see: genfire faceless-reels caption-presets)')
      .option('--caption-animation <name>', 'highlight | pop | typewriter | classic | background')
      .option('--voice-id <id>', 'TTS voice id')
      .option('--vibe <mode>', 'Camera-motion feel: auto | calm | dynamic | energetic', 'auto')
      .option('--animated-hook', 'Premium: animate the first scene with a real video clip')
      .option('--video-model <m>', 'i2v model for the animated hook: grok | seedance-mini', 'grok')
      .option('--direction <text>', 'Extra creative direction for the script')
      .option('--music-source <source>', 'none | preset | ai | library', 'none')
      .option('--music-preset <id>', 'Music preset id (with --music-source preset)')
      .option('--music-prompt <text>', 'Prompt for an AI-generated track (with --music-source ai)');
    // Reels render in minutes — bump the default wait window.
    const wt = reel.options.find((o) => o.long === '--wait-timeout');
    if (wt) wt.defaultValue = '20m';
    reel.action(async (topic: string, opts: CommonGenerateOptions & {
      preset?: string; style?: string; duration?: string; captionPreset?: string; captionAnimation?: string;
      voiceId?: string; vibe?: string; animatedHook?: boolean; videoModel?: string; direction?: string; musicSource?: string; musicPreset?: string; musicPrompt?: string;
    }) => {
      const client = await createClient();
      const music = opts.musicSource && opts.musicSource !== 'none'
        ? {
            source: opts.musicSource as 'none' | 'preset' | 'ai' | 'library',
            preset_id: opts.musicPreset,
            prompt: opts.musicPrompt
          }
        : undefined;
      const run = await client.createFacelessReel(
        {
          topic,
          preset_id: opts.preset,
          style_id: opts.style,
          target_duration_sec: opts.duration ? Number(opts.duration) : undefined,
          caption_preset_id: opts.captionPreset,
          caption_animation: opts.captionAnimation,
          voice_id: opts.voiceId,
          motion_vibe: opts.vibe as ('auto' | 'calm' | 'dynamic' | 'energetic') | undefined,
          animated_hook: opts.animatedHook,
          video_model: opts.videoModel as ('grok' | 'seedance-mini') | undefined,
          direction: opts.direction,
          music,
          ...scopeFields(opts)
        } as any,
        { idempotencyKey: idempotencyKeyOf(opts) }
      );
      await maybeFinish(client, run.id, 'faceless-reel', opts);
    });
  }

  // ---- explainer ----
  // Explainer films run 20s–10min with per-scene video clips, so renders can
  // take up to ~30 minutes — default the wait window to 45m (same pattern as
  // the faceless-reel override above).
  {
    const explainer = commonOptions(
      generate
        .command('explainer <topic>')
        .description('Generate an explainer film (20s–10min, 16:9 or 9:16): script → voiceover → style-locked frames → per-scene video clips → composed film')
    , { fileable: true })
      .option('-s, --style <id>', 'Visual style id (see: genfire explainers styles)')
      .option('-a, --aspect-ratio <ar>', 'Aspect ratio: 16:9 (default) or 9:16')
      .option('-d, --duration <seconds>', 'Target length in seconds (20–600); ignored with --script-file')
      .option('--voice-id <id>', 'TTS voice id')
      .option('--motion-level <level>', 'How many scenes get real video clips: full | mixed | stills')
      .option('--continuity <mode>', 'How animated scenes join: seamless (default, continuous footage) | cuts (scene by scene)')
      .option('--allow-duplicate', 'Render an authored script even if it re-tells an episode you already made')
      .option('--music-source <source>', 'none | preset | ai | library', 'none')
      .option('--music-preset <id>', 'Music preset id (with --music-source preset)')
      .option('--music-prompt <text>', 'Prompt for an AI-generated track (with --music-source ai)')
      .option('--caption-preset <id>', 'Caption preset id — captions are opt-in for explainers (see: genfire faceless-reels caption-presets)')
      .option('--caption-position <pos>', 'Caption placement: top | middle | bottom')
      .option('--caption-mode <mode>', 'full (every word) | keywords (emphasis pops only)')
      .option(
        '--ref <url[|label]>',
        'Reference image URL with an optional |label, e.g. --ref "https://…/logo.png|brand logo" (repeat for up to 8; beats cite them 1-based via refs)',
        (value: string, previous: string[]) => previous.concat([value]),
        [] as string[]
      )
      .option('--script-file <path>', 'JSON file with a structured script ({ cast?, beats: [...] }) — authors every beat yourself; Genfire makes zero LLM calls')
      .option('--custom-script-file <path>', 'Plain-text file narrated verbatim (Genfire still storyboards the visuals)');
    // Explainers render in tens of minutes — bump the default wait window.
    const ewt = explainer.options.find((o) => o.long === '--wait-timeout');
    if (ewt) ewt.defaultValue = '45m';
    explainer.action(async (topic: string, opts: CommonGenerateOptions & {
      style?: string; aspectRatio?: string; duration?: string; voiceId?: string; motionLevel?: string;
      continuity?: string; allowDuplicate?: boolean;
      musicSource?: string; musicPreset?: string; musicPrompt?: string;
      captionPreset?: string; captionPosition?: string; captionMode?: string;
      ref?: string[]; scriptFile?: string; customScriptFile?: string;
    }) => {
      const client = await createClient();

      const script = opts.scriptFile ? await readExplainerScriptFile(opts.scriptFile) : undefined;

      let customScript: string | undefined;
      if (opts.customScriptFile) {
        const { readFile } = await import('node:fs/promises');
        try {
          customScript = await readFile(opts.customScriptFile, 'utf8');
        } catch (err) {
          throw new CliError(
            `Could not read --custom-script-file ${opts.customScriptFile}: ${(err as Error).message}`,
            'invalid_custom_script_file'
          );
        }
      }

      const refs = opts.ref ?? [];
      if (refs.length > 8) {
        throw new CliError('At most 8 --ref reference images are allowed', 'too_many_refs');
      }
      const referenceImages = refs.length > 0
        ? refs.map((entry) => {
            const pipe = entry.indexOf('|');
            if (pipe === -1) return { url: entry.trim() };
            const label = entry.slice(pipe + 1).trim();
            return { url: entry.slice(0, pipe).trim(), ...(label ? { label } : {}) };
          })
        : undefined;

      const music = opts.musicSource && opts.musicSource !== 'none'
        ? {
            source: opts.musicSource as 'none' | 'preset' | 'ai' | 'library',
            preset_id: opts.musicPreset,
            prompt: opts.musicPrompt
          }
        : undefined;

      const run = await client.createExplainer(
        {
          topic,
          script,
          custom_script: customScript,
          style_id: opts.style,
          aspect_ratio: opts.aspectRatio as ('16:9' | '9:16') | undefined,
          target_duration_sec: opts.duration ? Number(opts.duration) : undefined,
          voice_id: opts.voiceId,
          motion_level: opts.motionLevel as ('full' | 'mixed' | 'stills') | undefined,
          continuity: opts.continuity as ('seamless' | 'cuts') | undefined,
          ...(opts.allowDuplicate ? { allow_duplicate: true } : {}),
          music,
          caption_preset_id: opts.captionPreset,
          caption_position: opts.captionPosition as ('top' | 'middle' | 'bottom') | undefined,
          caption_mode: opts.captionMode as ('full' | 'keywords') | undefined,
          reference_images: referenceImages,
          ...scopeFields(opts)
        } as any,
        { idempotencyKey: idempotencyKeyOf(opts) }
      );
      await maybeFinish(client, run.id, 'explainer', opts);
    });
  }

  // ---- upload (raw, no generation) ----
  generate
    .command('upload <path>')
    .description('Upload a local file and print its asset URL (useful for chaining with other tools)')
    .action(async (path: string) => {
      const client = await createClient();
      const upload = await uploadLocalFile(client, path);
      printResult(upload, () => {
        process.stdout.write(`${upload.asset_url}\n`);
        process.stderr.write(
          `${dim('asset_id:')}    ${upload.asset_id}\n` +
          `${dim('content_type:')} ${upload.content_type}\n` +
          `${dim('expires_at:')}  ${upload.expires_at}\n`
        );
        if (new Date(upload.expires_at).getTime() - Date.now() < 24 * 60 * 60 * 1000) {
          process.stderr.write(`${yellow('Warning:')} asset_url expires in less than 24h.\n`);
        }
      });
    });
}
