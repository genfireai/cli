import { Command } from 'commander';
import type { Run } from '@genfire/sdk';
import { createClient } from '../client.js';
import { CliError } from '../errors.js';
import { bold, dim, printResult, printTable } from '../output.js';
import { EXIT_CODES } from '../agentContract.js';
import { resolveAll } from './musicVocals.js';
import { addBillableOptions, printNotes, settleRun, submitBillable, throwIfNotCompleted, type BillableFlags } from './billableRoute.js';

export interface VoiceCreateFlags {
  name?: string;
  referenceText?: string;
  /** --rights: your own voice, or the speaker's permission. */
  rights?: boolean;
}

/** The POST /v1/audio/voices body. Name and transcript are optional; the API cuts long ones (100 / 2000 chars). */
export function buildVoiceCreateBody(audioUrl: string, flags: VoiceCreateFlags): Record<string, unknown> {
  const name = flags.name?.trim();
  const referenceText = flags.referenceText?.trim();
  return {
    audio_url: audioUrl,
    ...(name ? { name } : {}),
    ...(referenceText ? { reference_text: referenceText } : {}),
    ...(flags.rights ? { rights_confirmed: true } : {})
  };
}

/** The API's 200 `confirmation_required` answer is a question, not a run: nothing started, nothing was charged. */
export function throwIfRightsUnconfirmed(answer: unknown): void {
  const a = answer as { status?: unknown; ask_user?: unknown } | null;
  if (a?.status !== 'confirmation_required') return;
  const question = typeof a.ask_user === 'string' && a.ask_user ? a.ask_user : "Is this your own voice, or do you have the speaker's permission to clone it?";
  throw new CliError(`Not started: ${question} If so, re-run with --rights.`, 'confirmation_required', EXIT_CODES.blocked);
}

export function registerVoicesCommand(program: Command): void {
  const voices = program.command('voices').description('List or clone the voices you can use with `generate speech`');

  voices
    .command('list')
    .description('List your cloned voices (pass --stock to also include built-in ElevenLabs voices)')
    .option('--stock', 'Also include built-in ElevenLabs stock voices')
    .action(async (opts: { stock?: boolean }) => {
      const client = await createClient();
      const response = await client.listVoices({ includeStock: Boolean(opts.stock) });
      printResult(response, () => {
        if (response.data.length === 0) {
          process.stdout.write(`${dim('No cloned voices.')}\n`);
          process.stdout.write(
            `${dim('Clone one from a 10–60 s recording: genfire voices create <audio> --rights --name "My voice"')}\n`
          );
          return;
        }
        printTable(
          response.data.map((v) => ({
            id: v.id,
            name: v.name,
            type: v.type,
            created: v.created_at ? v.created_at.replace('T', ' ').slice(0, 19) : ''
          })),
          // No `provider` column: `type` (cloned / stock) is what tells voices apart.
          ['id', 'name', 'type', 'created']
        );
        process.stdout.write(
          `\n${dim('Use one: genfire generate speech "Hello" --voice-id <id>')}\n`
        );
      });
    });

  // ---- create (billed, flat) ----
  addBillableOptions(
    voices
      .command('create <audio>')
      .description('Clone a voice from a recording (a clean 10–60 s sample of one speaker is best). URL, local file or run id. The voice_id works with `generate speech --voice-id` and `media convert-voice`. BILLED')
      .option('--name <name>', 'What to call the voice (default "Voice <date>")')
      .option('--reference-text <text>', 'What the sample says, word for word (optional; helps the clone)')
      .option('--rights', "Confirm this is your own voice, or that you have the speaker's permission to clone it (required)"),
    'voices create'
  ).action(async (audio: string, opts: VoiceCreateFlags & BillableFlags) => {
    const [audioUrl] = await resolveAll([audio]);
    const submitted = await submitBillable<Run>('/audio/voices', buildVoiceCreateBody(audioUrl, opts), opts);
    if (!submitted) return;
    throwIfRightsUnconfirmed(submitted);
    // The route answers with the finished run; a queued one is polled.
    const run = await settleRun(submitted);
    if (!run) return;
    throwIfNotCompleted(run);
    printNotes(run.output);
    printResult(run, () => {
      const output = (run.output ?? {}) as { voice_id?: string; name?: string };
      process.stdout.write(`${output.voice_id ?? ''}\n`);
      if (output.name) process.stderr.write(`${dim('Cloned')} ${bold(output.name)}\n`);
      process.stderr.write(`${dim(`Use it: genfire generate speech "Hello" --voice-id ${output.voice_id ?? '<id>'}`)}\n`);
    });
  });
}
