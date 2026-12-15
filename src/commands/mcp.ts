import { Command } from 'commander';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveApiKey } from '../config.js';
import { CliError } from '../errors.js';
import { bold, cyan, dim, green, printResult, yellow } from '../output.js';

const execFileAsync = promisify(execFile);

const MCP_SERVER_URL = 'https://mcp.genfire.ai/mcp';

type McpClient = 'claude-code' | 'claude-desktop' | 'cursor';

function claudeDesktopConfigPath(): string {
  if (platform() === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  }
  if (platform() === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  return join(homedir(), '.config', 'Claude', 'claude_desktop_config.json');
}

function cursorConfigPath(): string {
  return join(homedir(), '.cursor', 'mcp.json');
}

async function setupClaudeCode(apiKey: string): Promise<void> {
  try {
    // --scope user: every project on this machine, not only the folder the
    // command happened to run in (Claude Code's default scope is `local`).
    await execFileAsync('claude', [
      'mcp', 'add',
      '--transport', 'http',
      '--scope', 'user',
      'genfire',
      MCP_SERVER_URL,
      '--header', `Authorization: Bearer ${apiKey}`
    ]);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      throw new CliError(
        'claude CLI not found. Install Claude Code first: https://claude.ai/code',
        'claude_cli_not_found'
      );
    }
    // claude mcp add exits non-zero if the server already exists; treat as success
    if (!(err?.stderr as string | undefined)?.includes('already exists')) {
      throw err;
    }
  }
}

/**
 * The env var that carries the key for Claude Desktop's bridge. In env, not
 * argv, so it is not visible in the process list.
 */
const DESKTOP_AUTH_ENV = 'GENFIRE_AUTH_HEADER';

/**
 * One client's `mcpServers.genfire` entry, in the shape that client reads
 * (the same shapes installer/src/clients.js writes):
 *  - Claude Desktop: claude_desktop_config.json launches stdio servers only, so
 *    the entry runs the `mcp-remote` bridge, which speaks Streamable HTTP to us.
 *  - Cursor: ~/.cursor/mcp.json takes a remote server as { url, headers }.
 * Earlier builds wrote `{ transport: { type, url, headers } }`, which neither
 * client reads; those keys are dropped when the entry is rewritten.
 */
export function buildMcpServerEntry(
  client: 'claude-desktop' | 'cursor',
  existing: unknown,
  apiKey: string
): Record<string, unknown> {
  const base: Record<string, unknown> = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? { ...(existing as Record<string, unknown>) }
    : {};
  for (const stale of ['transport', 'url', 'type', 'headers', 'serverUrl', 'httpUrl', 'command', 'args']) {
    delete base[stale];
  }
  if (client === 'cursor') {
    return { ...base, url: MCP_SERVER_URL, headers: { Authorization: `Bearer ${apiKey}` } };
  }
  const env = { ...((base.env as Record<string, string> | undefined) ?? {}), [DESKTOP_AUTH_ENV]: `Bearer ${apiKey}` };
  return {
    ...base,
    command: 'npx',
    args: ['-y', 'mcp-remote', MCP_SERVER_URL, '--transport', 'http-only', '--header', `Authorization:\${${DESKTOP_AUTH_ENV}}`],
    env,
  };
}

async function setupConfigFile(client: 'claude-desktop' | 'cursor', path: string, apiKey: string): Promise<'created' | 'updated'> {
  let existing: Record<string, unknown> = {};
  try {
    const raw = await readFile(path, 'utf8');
    existing = JSON.parse(raw);
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const mcpServers = (existing.mcpServers as Record<string, unknown> | undefined) ?? {};
  const alreadyPresent = 'genfire' in mcpServers;

  mcpServers['genfire'] = buildMcpServerEntry(client, mcpServers['genfire'], apiKey);

  existing.mcpServers = mcpServers;

  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(existing, null, 2) + '\n', 'utf8');

  return alreadyPresent ? 'updated' : 'created';
}

export function registerMcpCommand(program: Command): void {
  const mcp = program.command('mcp').description('Manage Genfire MCP server configuration');

  mcp
    .command('setup')
    .description('Configure the Genfire MCP server in your AI client using your stored credentials')
    .option('--client <client>', 'Target client: claude-code (default), claude-desktop, or cursor')
    .option('--api-key <key>', 'Use this API key instead of the stored credential')
    .action(async (options: { client?: string; apiKey?: string }) => {
      const client = (options.client ?? 'claude-code') as McpClient;
      if (!['claude-code', 'claude-desktop', 'cursor'].includes(client)) {
        throw new CliError(
          `Unknown client "${client}". Choose: claude-code, claude-desktop, cursor`,
          'invalid_client'
        );
      }

      let apiKey: string;
      if (options.apiKey) {
        apiKey = options.apiKey.trim();
      } else {
        const resolved = await resolveApiKey();
        if (!resolved) {
          throw new CliError(
            'Not authenticated. Run `genfire auth login` first.',
            'not_authenticated'
          );
        }
        apiKey = resolved.apiKey;
      }

      if (client === 'claude-code') {
        await setupClaudeCode(apiKey);
        printResult(
          { ok: true, client, url: MCP_SERVER_URL },
          () => {
            process.stderr.write(
              `${green('Genfire MCP configured for Claude Code.')}\n` +
              `${dim('Server:')} ${cyan(MCP_SERVER_URL)}\n` +
              `${dim('Run')} ${bold('/mcp')} ${dim('in Claude Code to confirm Genfire is connected.')}\n`
            );
          }
        );
        return;
      }

      const configPath = client === 'cursor' ? cursorConfigPath() : claudeDesktopConfigPath();
      const action = await setupConfigFile(client === 'cursor' ? 'cursor' : 'claude-desktop', configPath, apiKey);

      printResult(
        { ok: true, client, config_path: configPath, action, url: MCP_SERVER_URL },
        () => {
          process.stderr.write(
            `${green(`Genfire MCP ${action === 'created' ? 'added to' : 'updated in'} ${client === 'cursor' ? 'Cursor' : 'Claude Desktop'}`)}\n` +
            `${dim('Config:')} ${configPath}\n` +
            `${dim('Server:')} ${cyan(MCP_SERVER_URL)}\n` +
            `${yellow('Restart')} ${client === 'cursor' ? 'Cursor' : 'Claude Desktop'} ${dim('then check MCP tools are available.')}\n` +
            (client === 'cursor' ? '' : `${dim('Claude Desktop starts the server through npx mcp-remote, so Node.js must be installed. Or skip this file: Settings → Connectors → Add custom connector →')} ${cyan(MCP_SERVER_URL)}\n`)
          );
        }
      );
    });
}
