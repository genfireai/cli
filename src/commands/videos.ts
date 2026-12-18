import { Command } from 'commander';
import type { Run } from '@genfire/sdk';
import { bold, cyan, dim, green, printResult, red, yellow } from '../output.js';
import { resolveAll } from './musicVocals.js';
import {
  addBillableOptions,
  addWaitOptions,
  settleRun,
  submitBillable,
  throwIfNotCompleted,
  type BillableFlags,
  type WaitFlags
} from './billableRoute.js';

/**
 * Video tools over their own /v1 routes (billed per call, each with a free
 * `…/estimate-cost` twin; see billableRoute.ts for the shared flags):
 *
 *   videos virality   /v1/videos/virality   how likely a short is to travel, and what to fix first (async run)
 */

const YOUTUBE_HOST = /^https?:\/\/([a-z0-9-]+\.)?(youtube\.com|youtu\.be)\//i;

export interface ViralityFlags {
  platform?: string;
  goal?: string;
  mode?: string;
}

/**
 * The POST /v1/videos/virality body. A YouTube link goes as `youtube_url`
 * (one of the route's aliases for `video_url`); everything else as `video_url`.
 * Platform and mode are sent as typed: the API reads an unknown one as its
 * default (`general`, `glance`) and says so in `output.notes`.
 */
export function buildViralityBody(videoUrl: string, flags: ViralityFlags): Record<string, unknown> {
  const platform = flags.platform?.trim().toLowerCase();
  const mode = flags.mode?.trim().toLowerCase();
  const goal = flags.goal?.trim();
  return {
    ...(YOUTUBE_HOST.test(videoUrl) ? { youtube_url: videoUrl } : { video_url: videoUrl }),
    ...(platform ? { platform } : {}),
    ...(goal ? { goal } : {}),
    ...(mode ? { mode } : {})
  };
}

interface ViralityOutput {
  score?: number;
  verdict?: string;
  hook?: { strength?: number; read?: string; spoken?: string | null; on_screen_text?: string | null; fix?: string };
  retention_risks?: Array<{ at_seconds?: number; risk?: string; severity?: string; fix?: string }>;
  strengths?: string[];
  suggestions?: string[];
  rubric?: Record<string, number>;
  platform?: string;
  duration_seconds?: number | null;
  notes?: string[];
}

function clock(seconds: number | undefined): string {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** A verdict reads high = good; a risk's severity reads high = bad. */
function toneOf(level: string | undefined): (text: string) => string {
  if (level === 'high') return green;
  if (level === 'low') return red;
  return yellow;
}

function severityTone(severity: string | undefined): (text: string) => string {
  if (severity === 'high') return red;
  if (severity === 'low') return dim;
  return yellow;
}

/** The pretty report of a finished virality run. Exported for the tests. */
export function formatVirality(output: ViralityOutput): string[] {
  const lines: string[] = [];
  const meta = [output.platform, output.duration_seconds ? `${Math.round(output.duration_seconds)} s` : null].filter(Boolean).join(' · ');
  lines.push(`${bold('Score')} ${toneOf(output.verdict)(`${output.score ?? '?'}/100`)}${output.verdict ? ` (${output.verdict})` : ''}${meta ? dim(`  ${meta}`) : ''}`);
  if (output.hook) {
    lines.push(`${bold('Hook')} ${output.hook.strength ?? '?'}/10${output.hook.read ? ` — ${output.hook.read}` : ''}`);
    if (output.hook.spoken) lines.push(`${dim('  spoken:')} ${output.hook.spoken}`);
    if (output.hook.on_screen_text) lines.push(`${dim('  on screen:')} ${output.hook.on_screen_text}`);
    if (output.hook.fix) lines.push(`${dim('  fix:')} ${output.hook.fix}`);
  }
  const risks = output.retention_risks ?? [];
  if (risks.length > 0) {
    lines.push(bold('Retention risks'));
    for (const risk of risks) {
      lines.push(`  ${cyan(clock(risk.at_seconds))} ${severityTone(risk.severity)(`[${risk.severity ?? '?'}]`)} ${risk.risk ?? ''}${risk.fix ? dim(` → ${risk.fix}`) : ''}`);
    }
  }
  for (const [title, list] of [['Strengths', output.strengths], ['Suggestions', output.suggestions]] as const) {
    if (!list || list.length === 0) continue;
    lines.push(bold(title));
    for (const item of list) lines.push(`  • ${item}`);
  }
  if (output.rubric && Object.keys(output.rubric).length > 0) {
    lines.push(`${bold('Rubric')} ${Object.entries(output.rubric).map(([k, v]) => `${k} ${v}`).join(dim(' · '))}`);
  }
  for (const note of output.notes ?? []) lines.push(`${dim('note:')} ${note}`);
  return lines;
}

export function registerVideosCommand(program: Command): void {
  const videos = program
    .command('videos')
    .description('Video tools: predict how a short will perform (virality)');

  addWaitOptions(addBillableOptions(
    videos
      .command('virality <video>')
      .description('Predict how likely a short video is to travel: a 0–100 score, the hook, where viewers drop off and what to fix first. URL, local file, run id or a YouTube link. BILLED')
      .option('--platform <platform>', 'tiktok | reels | shorts | youtube | general (default)')
      .option('--goal <text>', 'What the video is for, e.g. "drive app installs" (optional)')
      .option('--mode <mode>', 'glance (default, quick) | deep (the full read, costs more)'),
    'videos virality'
  )).action(async (video: string, opts: ViralityFlags & BillableFlags & WaitFlags) => {
    const [videoUrl] = YOUTUBE_HOST.test(video) ? [video] : await resolveAll([video]);
    const queued = await submitBillable<Run>('/videos/virality', buildViralityBody(videoUrl, opts), opts);
    if (!queued) return;
    const run = await settleRun(queued, opts);
    if (!run) return;
    throwIfNotCompleted(run);
    printResult(run, () => {
      for (const line of formatVirality((run.output ?? {}) as ViralityOutput)) process.stdout.write(`${line}\n`);
    });
  });
}
