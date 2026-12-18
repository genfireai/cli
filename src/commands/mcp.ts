import { Command } from 'commander';
import { resolveApiKey } from '../config.js';
import { isNonInteractive } from '../agentContract.js';
import { getGlobalFlags, printJson } from '../output.js';
import { runHostSetup, type SetupOptions } from '../hostSetup.js';
import { HOST_IDS, MCP_SERVER_URL, buildJsonEntry } from '../mcpHosts.js';

/**
 * One host's `mcpServers.genfire` entry, in the shape that host reads:
 *  - Claude Desktop: claude_desktop_config.json launches stdio servers only, so
 *    the entry runs the `mcp-remote` bridge, which speaks Streamable HTTP to us.
 *  - Cursor: ~/.cursor/mcp.json takes a remote server as { url, headers }.
 * Earlier builds wrote `{ transport: { type, url, headers } }`, which neither
 * host reads; those keys are dropped when the entry is rewritten. Every host's
 * shape lives in mcpHosts.ts; this stays as the stable entry point.
 */
export function buildMcpServerEntry(
  client: 'claude-desktop' | 'cursor',
  existing: unknown,
  apiKey: string
): Record<string, unknown> {
  return buildJsonEntry(client, existing, MCP_SERVER_URL, apiKey);
}

interface SetupFlags {
  client?: string[];
  apiKey?: string;
  oauth?: boolean;
  url?: string;
  endpoint?: string;
  dryRun?: boolean;
  yes?: boolean;
  skills?: boolean;
  mcp?: boolean;
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

/** The flags `genfire mcp setup` and `genfire agent setup` share. */
export function addHostSetupOptions(command: Command): Command {
  return command
    .option('--client <ids>', `Only these hosts (comma-separated or repeated): ${HOST_IDS.join(', ')}, or all. Set up even when not detected. Default: every host found on this machine`, collect)
    .option('--oauth', 'Write no API key: each host signs in to Genfire with OAuth on first use (and a key written earlier is removed)')
    .option('--api-key <key>', 'Write this API key instead of your stored login (default: the key from `genfire auth login` or GENFIRE_API_KEY; none = OAuth)')
    .option('--endpoint <name>', 'mcp (full tool set, default) | claude (no-generation edition) | lite (compact tool set)', 'mcp')
    .option('--url <url>', 'A different server URL (https, or http on 127.0.0.1/localhost)')
    .option('--dry-run', 'Show what would change; write nothing')
    .option('-y, --yes', 'Do not ask for confirmation (never asked when an agent or script runs it)');
}

/** Run a setup and exit with its contract code (0 ok, 1 failed, 2 usage, 7 no host found). */
export async function runSetupCommand(mode: SetupOptions['mode'], flags: SetupFlags, extra: { uninstall?: boolean } = {}): Promise<void> {
  const json = Boolean(getGlobalFlags().json);
  const stored = flags.oauth || flags.apiKey || extra.uninstall ? null : await resolveApiKey();
  const report = await runHostSetup(
    {
      mode,
      clients: flags.client ?? [],
      apiKey: flags.apiKey ?? null,
      oauth: Boolean(flags.oauth),
      url: flags.url ?? null,
      endpoint: flags.endpoint ?? null,
      dryRun: Boolean(flags.dryRun),
      uninstall: Boolean(extra.uninstall),
      yes: Boolean(flags.yes),
      json,
      mcp: flags.mcp !== false,
      skills: flags.skills !== false,
    },
    { storedKey: stored?.apiKey ?? null, interactive: !isNonInteractive() }
  );
  if (json) printJson(report);
  if (report.exit_code !== 0) process.exitCode = report.exit_code;
}

export function registerMcpCommand(program: Command): void {
  const mcp = program.command('mcp').description('Add the Genfire MCP server to your AI hosts (Claude Code, Claude Desktop, Cursor, VS Code, Codex, Gemini CLI, Windsurf)');

  addHostSetupOptions(
    mcp
      .command('setup')
      .description('Add the Genfire MCP server to every AI host found on this machine (or --client), in each host\'s own config format. Safe to re-run. For MCP plus the Genfire skills: genfire agent setup')
  ).action(async (flags: SetupFlags) => {
    await runSetupCommand('mcp_setup', flags);
  });

  mcp
    .command('remove')
    .description('Remove the Genfire MCP entry from every host found (or --client)')
    .option('--client <ids>', `Only these hosts: ${HOST_IDS.join(', ')}, or all`, collect)
    .option('--dry-run', 'Show what would change; write nothing')
    .option('-y, --yes', 'Do not ask for confirmation')
    .action(async (flags: SetupFlags) => {
      await runSetupCommand('mcp_setup', flags, { uninstall: true });
    });

  mcp
    .command('url')
    .description('Print the Genfire MCP server URL and the one-click claude.ai connector link')
    .action(() => {
      const claudeLink = `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Genfire&connectorUrl=${encodeURIComponent(MCP_SERVER_URL)}`;
      if (getGlobalFlags().json) {
        printJson({ url: MCP_SERVER_URL, transport: 'streamable-http', auth: 'oauth (or Authorization: Bearer <GENFIRE_API_KEY>)', claude_connector_link: claudeLink });
        return;
      }
      process.stdout.write(`${MCP_SERVER_URL}\n`);
      process.stderr.write(`claude.ai one-click: ${claudeLink}\n`);
    });
}
