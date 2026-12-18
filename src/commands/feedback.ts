import { Command } from 'commander';
import { publicApiRequest } from '../client.js';
import { CliError } from '../errors.js';
import { dim, green, printResult } from '../output.js';

/**
 * `genfire feedback <message>` — POST /v1/feedback. Free. Sends a bug report,
 * feature request or billing question to the Genfire team. Category and
 * subject are sent as typed: the API reads an unknown category as `general`
 * and derives a subject from the message when none is given.
 */

interface FeedbackReceipt {
  id: string;
  object: 'feedback';
  status: string;
  created_at: string;
}

export interface FeedbackFlags {
  category?: string;
  subject?: string;
  run?: string;
}

/** The POST /v1/feedback body. `source: 'cli'` tells the team where it came from. */
export function buildFeedbackBody(words: string[], flags: FeedbackFlags): Record<string, unknown> {
  const message = words.join(' ').trim();
  if (!message) throw new CliError('Write the feedback after the command, e.g. genfire feedback "The export button does nothing".', 'missing_input');
  const category = flags.category?.trim().toLowerCase();
  const subject = flags.subject?.trim();
  const runId = flags.run?.trim();
  return {
    message,
    ...(category ? { category } : {}),
    ...(subject ? { subject } : {}),
    ...(runId ? { run_id: runId } : {}),
    source: 'cli'
  };
}

export function registerFeedbackCommand(program: Command): void {
  program
    .command('feedback <message...>')
    .description('Send feedback, a bug report or a feature request to the Genfire team. Free')
    .option('--category <category>', 'bug | feature | billing | general (default)')
    .option('--subject <text>', 'A one-line subject (default: taken from the message)')
    .option('--run <runId>', 'The run this is about, if any')
    .action(async (words: string[], opts: FeedbackFlags) => {
      const receipt = await publicApiRequest<FeedbackReceipt>('POST', '/feedback', { body: buildFeedbackBody(words, opts) });
      printResult(receipt, () => {
        process.stdout.write(`${green('✓')} Feedback sent ${dim(`(${receipt.id}, ${receipt.status})`)}. Thank you.\n`);
      });
    });
}
