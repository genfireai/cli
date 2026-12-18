import { Argument, Command, Option } from 'commander';
import { AGENT_ENV_VARS, EXIT_CODE_MEANINGS } from '../agentContract.js';
import { CliError } from '../errors.js';
import { printJson } from '../output.js';
import { VERSION } from '../versionCheck.js';

/**
 * `genfire schema [command...]` — the CLI described as data, so an agent can
 * learn a command's arguments and flags without scraping `--help`. Always
 * prints JSON. Hidden commands (flag-gated features) are left out unless
 * `--all` is passed.
 */

export interface SchemaArgument {
  name: string;
  required: boolean;
  variadic: boolean;
  description: string;
  default?: unknown;
  choices?: readonly string[];
}

export interface SchemaOption {
  name: string;
  flags: string;
  long?: string;
  short?: string;
  description: string;
  takes_value: boolean;
  value_required: boolean;
  variadic: boolean;
  negatable: boolean;
  mandatory: boolean;
  default?: unknown;
  choices?: readonly string[];
  env?: string;
}

export interface SchemaCommand {
  name: string;
  path: string;
  aliases: string[];
  description: string;
  usage: string;
  hidden?: true;
  arguments: SchemaArgument[];
  options: SchemaOption[];
  subcommands: SchemaCommand[];
}

function isHidden(command: Command): boolean {
  return Boolean((command as unknown as { _hidden?: boolean })._hidden);
}

function describeArgument(arg: Argument): SchemaArgument {
  return {
    name: arg.name(),
    required: arg.required,
    variadic: arg.variadic,
    description: arg.description || '',
    ...(arg.defaultValue !== undefined ? { default: arg.defaultValue } : {}),
    ...(arg.argChoices ? { choices: arg.argChoices } : {}),
  };
}

function describeOption(option: Option): SchemaOption {
  const takesValue = option.required || option.optional;
  return {
    name: option.attributeName(),
    flags: option.flags,
    ...(option.long ? { long: option.long } : {}),
    ...(option.short ? { short: option.short } : {}),
    description: option.description || '',
    takes_value: takesValue,
    value_required: option.required,
    variadic: option.variadic,
    negatable: option.negate,
    mandatory: option.mandatory,
    // `--no-x` options carry an implicit `true` default that says nothing.
    ...(option.defaultValue !== undefined && !option.negate ? { default: option.defaultValue } : {}),
    ...(option.argChoices ? { choices: option.argChoices } : {}),
    ...(option.envVar ? { env: option.envVar } : {}),
  };
}

function pathOf(command: Command): string {
  const names: string[] = [];
  for (let current: Command | null = command; current && current.parent; current = current.parent) {
    names.unshift(current.name());
  }
  return names.join(' ');
}

/** One command and (unless hidden and not asked for) everything below it. */
export function describeCommand(command: Command, opts: { includeHidden?: boolean } = {}): SchemaCommand {
  return {
    name: command.name(),
    path: pathOf(command),
    aliases: [...command.aliases()],
    description: command.description() || '',
    usage: `genfire ${pathOf(command)} ${command.usage()}`.replace(/\s+/g, ' ').trim(),
    ...(isHidden(command) ? { hidden: true as const } : {}),
    arguments: command.registeredArguments.map(describeArgument),
    options: command.options.filter((o) => !o.hidden).map(describeOption),
    subcommands: command.commands
      .filter((c) => opts.includeHidden || !isHidden(c))
      .map((c) => describeCommand(c, opts)),
  };
}

/** The command a path of words names, or null. */
export function findCommand(root: Command, words: string[]): Command | null {
  let current: Command = root;
  for (const word of words) {
    const next = current.commands.find((c) => c.name() === word || c.aliases().includes(word));
    if (!next) return null;
    current = next;
  }
  return current;
}

/** The parts of the schema that are the same for every command. */
export function contractSchema(root: Command): Record<string, unknown> {
  return {
    object: 'cli_schema',
    cli: 'genfire',
    version: VERSION,
    install: 'npm install -g @genfire/cli   (or: npx -y @genfire/cli@latest <command>)',
    exit_codes: EXIT_CODE_MEANINGS,
    error_shape: {
      where: 'stderr, one line, when --json is set (or GENFIRE_JSON=1)',
      example: {
        error: {
          code: 'insufficient_credits',
          message: 'This run needs 120 credits; the balance is 40.',
          suggestion: 'genfire credits  (check the balance), then add credits at https://www.genfire.ai/pricing or pick a cheaper option (genfire cost … to compare)',
          exit_code: 4,
          status: 402,
        },
      },
    },
    global_options: root.options.filter((o) => !o.hidden).map(describeOption),
    env: [
      { name: 'GENFIRE_API_KEY', description: 'API key (gfa_…); overrides the stored login. Create one at https://www.genfire.ai/dashboard/console/keys' },
      { name: 'GENFIRE_API_BASE_URL', description: 'API base URL (default https://api.genfire.ai/v1)' },
      { name: 'GENFIRE_JSON', description: '1 = --json on every command' },
      { name: 'GENFIRE_NO_TUI', description: '1 = never open the interactive shell' },
      { name: 'NO_COLOR', description: 'Disable ANSI color' },
    ],
    non_interactive: {
      when: 'stdin or stdout is not a TTY, CI is set, or a coding agent is detected',
      agent_env_vars: AGENT_ENV_VARS.map(([name, label]) => ({ name, agent: label })),
      effect: 'no interactive shell, no prompts, progress throttled to one stderr line per 30 s',
    },
    spending: [
      'Price first: genfire cost … returns credits and a quote token; pass --quote <token> to be charged at most that.',
      'Retry after a timeout with the same --idempotency-key: the same key never bills twice.',
      'Never resubmit a run that timed out while waiting: genfire runs wait <run_id>.',
    ],
  };
}

export function registerSchemaCommand(program: Command): void {
  program
    .command('schema [command...]')
    .description('Print commands, arguments, flags, exit codes and the error shape as JSON (for agents and scripts)')
    .option('--all', 'Include hidden (not yet generally available) commands')
    .action((words: string[] | undefined, opts: { all?: boolean }) => {
      const path = (words ?? []).filter(Boolean);
      const includeHidden = Boolean(opts.all);
      const base = contractSchema(program);
      if (path.length === 0) {
        printJson({
          ...base,
          commands: program.commands
            .filter((c) => c.name() !== 'help' && (includeHidden || !isHidden(c)))
            .map((c) => describeCommand(c, { includeHidden })),
        });
        return;
      }
      const command = findCommand(program, path);
      if (!command || (!includeHidden && isHidden(command))) {
        throw new CliError(`No command "genfire ${path.join(' ')}". List them with: genfire schema`, 'unknown_command');
      }
      printJson({ ...base, command: describeCommand(command, { includeHidden: true }) });
    });
}
