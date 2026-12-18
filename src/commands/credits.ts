import { Command } from 'commander';
import { createClient, publicApiRequest } from '../client.js';
import { CliError } from '../errors.js';
import { cyan, dim, printResult, printTable } from '../output.js';

interface TeamCredits {
  team_id: string;
  team_name?: string | null;
  balance: number;
  currency: string;
  my_usage_this_month?: number;
  my_cap?: number | null;
  my_remaining?: number | null;
  role?: string;
}

/** One row of GET /v1/credits/transactions. `credits` is signed: negative = spent. */
interface CreditTransaction {
  id: string;
  created_at: string;
  type: string;
  credits: number;
  balance_after: number | null;
  description: string;
  run_id: string | null;
  operation: string | null;
}

interface CreditTransactionList {
  object: 'list';
  data: CreditTransaction[];
  has_more: boolean;
  next_cursor: string | null;
}

/** GET /v1/credits/transactions?limit=&cursor=&team_id= — the path, query in a fixed order. Exported for the tests. */
export function transactionsPath(opts: { limit?: string; cursor?: string; team?: string }): string {
  const query = new URLSearchParams();
  if (opts.limit !== undefined) {
    const limit = Number(opts.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new CliError(`--limit must be a whole number from 1 to 100 (got "${opts.limit}").`, 'invalid_arguments');
    }
    // The API caps at 100; sent as typed so the cap stays the server's.
    query.set('limit', String(limit));
  }
  if (opts.cursor) query.set('cursor', opts.cursor);
  if (opts.team) query.set('team_id', opts.team);
  const qs = query.toString();
  return `/credits/transactions${qs ? `?${qs}` : ''}`;
}

export function registerCreditsCommand(program: Command): void {
  const credits = program
    .command('credits')
    .description('Show the current credit balance — yours, or a workspace pool\'s with --team')
    .option('--team <teamId>', 'Show a workspace (team) credit pool instead, plus your own monthly cap on it (ids: genfire workspaces list)')
    .action(async (opts: { team?: string }) => {
      if (opts.team) {
        // GET /v1/account/credits?team_id= — not on the pinned SDK's getCredits.
        const pool = await publicApiRequest<TeamCredits>('GET', `/account/credits?team_id=${encodeURIComponent(opts.team)}`);
        printResult(pool, () => {
          process.stdout.write(`${cyan(String(pool.balance))} ${dim(pool.currency)} ${dim(`in ${pool.team_name || pool.team_id}`)}\n`);
          if (pool.my_cap != null) {
            process.stdout.write(
              `${dim('Your cap:')} ${pool.my_usage_this_month ?? 0}/${pool.my_cap} this month ${dim(`(${pool.my_remaining ?? 0} left)`)}\n`
            );
          }
        });
        return;
      }
      const client = await createClient();
      const credits = await client.getCredits();
      printResult(credits, () => {
        process.stdout.write(`${cyan(String(credits.balance))} ${dim(credits.currency)}\n`);
      });
    });

  credits
    .command('transactions')
    .description('List credit transactions, newest first: charges, refunds, purchases and grants with the balance after each. Free')
    .option('--limit <n>', 'Rows per page, 1–100 (default 20)')
    .option('--cursor <cursor>', 'Continue from a previous page (its next_cursor)')
    .option('--team <teamId>', "A workspace (team) pool's ledger instead of your own")
    .action(async (opts: { limit?: string; cursor?: string; team?: string }, command: Command) => {
      // `credits --team` is parsed by the parent before this subcommand runs,
      // so a --team after `transactions` lands on `credits`; read either.
      const team = opts.team ?? (command.parent?.opts() as { team?: string } | undefined)?.team;
      const page = await publicApiRequest<CreditTransactionList>('GET', transactionsPath({ ...opts, team }));
      printResult(page, () => {
        if (page.data.length === 0) {
          process.stdout.write(`${dim('No transactions.')}\n`);
          return;
        }
        printTable(
          page.data.map((t) => ({
            date: t.created_at ? t.created_at.replace('T', ' ').slice(0, 19) : '',
            type: t.type,
            credits: t.credits > 0 ? `+${t.credits}` : String(t.credits),
            balance: t.balance_after ?? '',
            description: t.description,
            run: t.run_id ?? ''
          })),
          ['date', 'type', 'credits', 'balance', 'description', 'run']
        );
        if (page.has_more && page.next_cursor) {
          const teamFlag = team ? ` --team ${team}` : '';
          process.stdout.write(`\n${dim(`More: genfire credits transactions --cursor ${page.next_cursor}${opts.limit ? ` --limit ${opts.limit}` : ''}${teamFlag}`)}\n`);
        }
      });
    });
}
