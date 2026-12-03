import { Command } from 'commander';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { publicApiRequest } from '../client.js';
import { CliError } from '../errors.js';
import { dim, green, printResult } from '../output.js';
import { downloadOutputs } from '../runHelpers.js';
import { extOf, printEstimate, resolveAll } from './musicVocals.js';

/**
 * Seed Audio 1.5's two VIDEO modes (its prompt-to-audio mode is
 * `genfire generate speech -m speech.seed_audio_1_5`, its stems mode
 * `genfire stems split -m speech.seed_audio_1_5`):
 *
 *   video-soundtrack    /v1/audio/video-soundtracks    speech, music and effects written to a video → one audio file
 *   video-translation   /v1/audio/video-translations   a video dubbed into another language → video + audio + subtitles
 *
 * Both are billed per second of the SOURCE video (measured server-side) and
 * run INLINE: the response is the finished (or failed) run. The installed
 * @genfire/sdk predates the routes, so calls go through `publicApiRequest`,
 * each submit with a fresh `Idempotency-Key`. Inputs are sent as typed — the
 * API adapts them (cuts a long prompt, drops extra clips, clamps numbers, reads
 * a language name as its code) and lists what it changed in `output.notes`.
 */

function numberFlag(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new CliError(`Invalid ${flag}: ${value}`, 'invalid_arguments');
  return n;
}

export interface VideoSoundtrackFlags {
  prompt?: string;
  speed?: string;
  volume?: string;
  pitch?: string;
  format?: string;
  sampleRate?: string;
  title?: string;
  team?: string;
  project?: string;
  quote?: string;
}

/** The POST /v1/audio/video-soundtracks body. Pure, so the wire shape is testable. */
export function buildVideoSoundtrackBody(videoUrl: string, audioUrls: string[], flags: VideoSoundtrackFlags): Record<string, unknown> {
  const speed = numberFlag(flags.speed, '--speed');
  const volume = numberFlag(flags.volume, '--volume');
  const pitch = numberFlag(flags.pitch, '--pitch');
  const sampleRate = numberFlag(flags.sampleRate, '--sample-rate');
  return {
    video_url: videoUrl,
    ...(flags.prompt ? { prompt: flags.prompt } : {}),
    ...(audioUrls.length > 0 ? { audio_urls: audioUrls } : {}),
    ...(speed !== undefined ? { speed } : {}),
    ...(volume !== undefined ? { volume } : {}),
    ...(pitch !== undefined ? { pitch } : {}),
    ...(flags.format ? { output_format: flags.format } : {}),
    ...(sampleRate !== undefined ? { sample_rate: sampleRate } : {}),
    ...(flags.title ? { title: flags.title } : {}),
    ...(flags.team ? { team_id: flags.team } : {}),
    ...(flags.project ? { project_id: flags.project } : {}),
    ...(flags.quote ? { quote_token: flags.quote } : {})
  };
}

/** `--term "source=target"` → a glossary pair. The first `=` splits, so a target may contain one. */
export function parseGlossaryTerm(term: string): { source: string; target: string } {
  const at = term.indexOf('=');
  const source = at < 0 ? '' : term.slice(0, at).trim();
  const target = at < 0 ? '' : term.slice(at + 1).trim();
  if (!source || !target) {
    throw new CliError(`Invalid --term: ${term}. Use "source=target", e.g. --term "Genfire=Genfire".`, 'invalid_arguments');
  }
  return { source, target };
}

export interface VideoTranslationFlags {
  to?: string;
  term?: string[];
  enhance?: string;
  format?: string;
  sampleRate?: string;
  title?: string;
  team?: string;
  quote?: string;
}

/** The POST /v1/audio/video-translations body. Pure, so the wire shape is testable. */
export function buildVideoTranslationBody(
  videoUrl: string,
  flags: VideoTranslationFlags,
  extra: { subtitleUrl?: string; glossaries?: Array<{ source: string; target: string }> } = {}
): Record<string, unknown> {
  const glossaries = [...(extra.glossaries ?? []), ...(flags.term ?? []).map(parseGlossaryTerm)];
  const sampleRate = numberFlag(flags.sampleRate, '--sample-rate');
  return {
    video_url: videoUrl,
    ...(flags.to ? { target_language: flags.to } : {}),
    ...(glossaries.length > 0 ? { glossaries } : {}),
    ...(extra.subtitleUrl ? { subtitle_url: extra.subtitleUrl } : {}),
    ...(flags.enhance ? { dialogue_enhancement: flags.enhance } : {}),
    ...(flags.format ? { output_format: flags.format } : {}),
    ...(sampleRate !== undefined ? { sample_rate: sampleRate } : {}),
    ...(flags.title ? { title: flags.title } : {}),
    ...(flags.team ? { team_id: flags.team } : {}),
    ...(flags.quote ? { quote_token: flags.quote } : {})
  };
}

/** A glossary file: a JSON array of `{ source, target }`, or an object of `source: target` pairs. */
export function parseGlossaryFile(text: string): Array<{ source: string; target: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliError('--glossary-file is not valid JSON. Use [{ "source": "…", "target": "…" }] or { "source": "target" }.', 'invalid_arguments');
  }
  if (Array.isArray(parsed)) {
    return parsed
      .filter((row): row is { source: unknown; target: unknown } => Boolean(row) && typeof row === 'object')
      .map((row) => ({ source: String(row.source ?? '').trim(), target: String(row.target ?? '').trim() }))
      .filter((row) => row.source && row.target);
  }
  if (parsed && typeof parsed === 'object') {
    return Object.entries(parsed as Record<string, unknown>)
      .map(([source, target]) => ({ source: source.trim(), target: String(target ?? '').trim() }))
      .filter((row) => row.source && row.target);
  }
  throw new CliError('--glossary-file must hold an array of { source, target } or an object of source: target pairs.', 'invalid_arguments');
}

/** The files a finished run returned, named for download. */
export function videoAudioOutputs(run: any): Array<{ url: string; suggestedName: string }> {
  const output = (run?.output ?? {}) as Record<string, unknown>;
  const id = String(run?.id ?? 'run');
  const files: Array<{ url: string; suggestedName: string }> = [];
  const add = (url: unknown, suffix: string, fallbackExt: string) => {
    if (typeof url !== 'string' || !url) return;
    const ext = /\.[a-z0-9]{2,5}$/i.test(safePathname(url)) ? extOf(url) : fallbackExt;
    files.push({ url, suggestedName: `${id}${suffix}${ext}` });
  };
  add(output.video_url, '', '.mp4');
  add(output.audio_url, output.video_url ? '-audio' : '', '.mp3');
  add(output.subtitles_url, `-${String(output.target_language ?? 'subtitles')}`, '.srt');
  add(output.source_subtitles_url, '-source', '.srt');
  return files;
}

function safePathname(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}

async function estimate(path: string, opts: { duration?: string; video?: string }): Promise<void> {
  if (!opts.duration && !opts.video) throw new CliError('Pass --duration or --video.', 'missing_duration');
  let body: Record<string, unknown>;
  if (opts.duration) {
    const seconds = Number(opts.duration);
    if (!Number.isFinite(seconds) || seconds <= 0) throw new CliError(`Invalid --duration: ${opts.duration}`, 'invalid_duration');
    body = { duration_seconds: seconds };
  } else {
    body = { video_url: (await resolveAll([opts.video as string]))[0] };
  }
  printEstimate(await publicApiRequest('POST', path, { body }));
}

async function finish(run: any, opts: { output?: string; download: boolean }): Promise<void> {
  const files = videoAudioOutputs(run);
  const written = opts.download && files.length > 0
    // The audio alone can go to a file path; several files need a directory.
    ? await downloadOutputs(files, opts.output ?? process.cwd())
    : [];
  printResult(run, () => {
    process.stdout.write(`${dim('Run')} ${run?.id ?? ''} ${dim(`(${run?.status ?? 'unknown'})`)}\n`);
    for (const file of files) process.stdout.write(`${dim('  →')} ${file.url}\n`);
    for (const note of Array.isArray(run?.output?.notes) ? run.output.notes : []) process.stdout.write(`${dim('  note:')} ${String(note)}\n`);
    for (const path of written) process.stdout.write(`${green('✓')} ${path}\n`);
  });
}

export function registerVideoAudioCommands(program: Command): void {
  const soundtrack = program
    .command('video-soundtrack')
    .description('Write the sound for a video — speech, music and effects timed to it (Seed Audio 1.5)');

  soundtrack
    .command('estimate')
    .description('Quote sound for a video, per second of the source. Free — returns a quote_token for `create --quote`')
    .option('-d, --duration <seconds>', 'Source video length in seconds')
    .option('--video <urlOrPath>', 'The video (measured server-side) instead of --duration')
    .action(async (opts: { duration?: string; video?: string }) => estimate('/audio/video-soundtracks/estimate-cost', opts));

  soundtrack
    .command('create <video> [prompt]')
    .description('Write sound for a video (URL, local file or run id; mp4/mov, 4–360 s) and save it as one audio file. BILLED per second of the source')
    .option('--prompt <text>', 'Required: every word spoken in the video, exactly as it is said (same as the [prompt] argument)')
    .option('--audio-url <urlOrPath>', 'A voice/sound reference clip (wav/mp3, 2–30 s); repeat for up to 6 and say in the prompt which speaker uses which, in order', collectFlag, [] as string[])
    .option('--speed <speed>', 'Speech speed 0.5–2')
    .option('--volume <volume>', 'Volume 0.5–2')
    .option('--pitch <semitones>', 'Pitch shift in semitones -12..12')
    .option('--format <format>', 'mp3 (default) | wav | pcm | ogg_opus')
    .option('--sample-rate <hz>', 'Output sample rate in Hz: 8000|16000|24000|32000|44100|48000')
    .option('--title <title>', 'Title for the audio in your library')
    .option('-o, --output <path>', 'File or directory to save the audio in; defaults to cwd')
    .option('--no-download', "Don't download the audio; only print the URL")
    .option('--team <teamId>', 'Bill this run to a workspace credit pool instead of your own balance')
    .option('--project <projectId>', 'File the audio into this project')
    .option('--quote <token>', 'A quote_token from `genfire video-soundtrack estimate`')
    .action(async (video: string, promptArg: string | undefined, opts: VideoSoundtrackFlags & {
      audioUrl: string[]; output?: string; download: boolean;
    }) => {
      const flags = { ...opts, prompt: opts.prompt ?? promptArg };
      // Flags are checked before anything uploads.
      buildVideoSoundtrackBody('', [], flags);
      const [videoUrl, ...audioUrls] = await resolveAll([video, ...opts.audioUrl]);
      const run = await publicApiRequest<any>('POST', '/audio/video-soundtracks', {
        body: buildVideoSoundtrackBody(videoUrl, audioUrls, flags),
        idempotencyKey: randomUUID()
      });
      await finish(run, opts);
    });

  const translation = program
    .command('video-translation')
    .description('Dub a video with Chinese or English speech into another language (Seed Audio 1.5)');

  translation
    .command('estimate')
    .description('Quote a video translation, per second of the source. Free — returns a quote_token for `create --quote`')
    .option('-d, --duration <seconds>', 'Source video length in seconds')
    .option('--video <urlOrPath>', 'The video (measured server-side) instead of --duration')
    .action(async (opts: { duration?: string; video?: string }) => estimate('/audio/video-translations/estimate-cost', opts));

  translation
    .command('create <video>')
    .description('Dub a video (URL, local file or run id; mp4/mov, 4–360 s) and save the dubbed video, its audio and both subtitle files. BILLED per second of the source')
    .option('--to <language>', 'Target language: zh en ja ko de fr pt-BR pt-PT es-ES es-MX it ru nl pl tr sv ar hi th id vi ms fil fi da no cs hu el ro (a name like Japanese works; default en)')
    .option('--term <source=target>', 'Pin how a name or term is translated; repeatable (up to 100)', collectFlag, [] as string[])
    .option('--glossary-file <path>', 'JSON glossary: [{ "source", "target" }] or { "source": "target" }')
    .option('--subtitles <urlOrPath>', 'A target-language SRT to dub from instead of translating (glossary terms are then ignored)')
    .option('--enhance <level>', 'Dialogue clean-up against the background: off (default) | low | medium | high')
    .option('--format <format>', 'Format of the dubbed audio track: mp3 (default) | wav | pcm | ogg_opus')
    .option('--sample-rate <hz>', 'Sample rate of the dubbed audio track in Hz')
    .option('--title <title>', 'Title for the dubbed video in your library')
    .option('-o, --output <dir>', 'Directory to save the files in; defaults to cwd')
    .option('--no-download', "Don't download the files; only print the URLs")
    .option('--team <teamId>', 'Bill this run to a workspace credit pool instead of your own balance')
    .option('--quote <token>', 'A quote_token from `genfire video-translation estimate`')
    .action(async (video: string, opts: VideoTranslationFlags & {
      term: string[]; glossaryFile?: string; subtitles?: string; output?: string; download: boolean;
    }) => {
      const glossaries = opts.glossaryFile ? parseGlossaryFile(await readFile(opts.glossaryFile, 'utf8')) : [];
      // Flags are checked before anything uploads.
      buildVideoTranslationBody('', opts, { glossaries });
      const [videoUrl, subtitleUrl] = await resolveAll(opts.subtitles ? [video, opts.subtitles] : [video]);
      const run = await publicApiRequest<any>('POST', '/audio/video-translations', {
        body: buildVideoTranslationBody(videoUrl, opts, { glossaries, subtitleUrl }),
        idempotencyKey: randomUUID()
      });
      await finish(run, opts);
    });
}

function collectFlag(value: string, previous: string[]): string[] {
  return [...previous, value];
}
