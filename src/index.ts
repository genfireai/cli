#!/usr/bin/env node

import { registerRuntimeCommands } from './commands/runtime.js';
import { registerBladeCommand } from './commands/blade.js';
import { registerVideoLayersCommand } from './commands/videoLayers.js';
import { registerDramaCommand } from './commands/drama.js';
import { registerMusicVideoStudioCommand } from './commands/musicVideoStudio.js';
import { registerShopifyCommand } from './commands/shopify.js';
import { Command } from 'commander';
import { errorEnvelope, formatError } from './errors.js';
import { envFlag, getCommandPath, getGlobalFlags, setCommandPath, setGlobalFlags } from './output.js';
import { registerSchemaCommand } from './commands/schema.js';
import { registerAuthCommands } from './commands/auth.js';
import { registerAccountCommand } from './commands/account.js';
import { registerModelsCommand } from './commands/models.js';
import { registerCreditsCommand } from './commands/credits.js';
import { registerGenerateCommands } from './commands/generate.js';
import { registerBatchCommands } from './commands/batch.js';
import { registerRunsCommand } from './commands/runs.js';
import { registerCostCommand } from './commands/cost.js';
import { registerMediaCommands } from './commands/media.js';
import { registerWorkflowCommands } from './commands/workflow.js';
import { registerTimelineCommands } from './commands/timeline.js';
import { registerPresetCommands } from './commands/presets.js';
import { registerGediCommand } from './commands/gedi.js';
import { registerFacelessReelsCommand } from './commands/faceless-reels.js';
import { registerExplainersCommand } from './commands/explainers.js';
import { registerInfluencersCommand } from './commands/influencers.js';
import { registerElementsCommand } from './commands/elements.js';
import { registerBrandsCommand } from './commands/brands.js';
import { registerGamesCommand } from './commands/games.js';
import { registerClipsCommand } from './commands/clips.js';
import { registerVoicesCommand } from './commands/voices.js';
import { registerImagesCommand } from './commands/images.js';
import { registerVideosCommand } from './commands/videos.js';
import { registerFeedbackCommand } from './commands/feedback.js';
import { registerMusicVocalsCommands } from './commands/musicVocals.js';
import { registerVideoAudioCommands } from './commands/videoAudio.js';
import { registerMusicVideosCommand } from './commands/music-videos.js';
import { registerBooksCommand } from './commands/books.js';
import { registerColoringCommand } from './commands/coloring.js';
import { registerWebhooksCommand } from './commands/webhooks.js';
import { registerDocumentsCommand } from './commands/documents.js';
import { registerSkillsCommand } from './commands/skills.js';
import { registerAppsCommand } from './commands/apps.js';
import { registerSocialCommand } from './commands/social.js';
import { registerAdsCommand } from './commands/ads.js';
import { registerUsageCommand } from './commands/usage.js';
import { registerMcpCommand } from './commands/mcp.js';
import { registerProjectsCommand } from './commands/projects.js';
import { registerWorkspacesCommand } from './commands/workspaces.js';
import { registerMoodboardsCommand } from './commands/moodboards.js';
import { registerTrainingCommands } from './commands/training.js';
import { registerComposeCommand } from './commands/compose.js';
import { registerMarketingCommand } from './commands/marketing.js';
import { registerTasksCommand } from './commands/tasks.js';
import { registerEmployeesCommand, registerMemoryCommand } from './commands/employees.js';
import { registerAgentCommand } from './commands/agent.js';
import { registerRunLifecycleCommands } from './commands/exports.js';
import { isInteractiveTty, launchTui } from './tui/launch.js';

import { VERSION } from './versionCheck.js';

let program: Command | null = null;

async function main(): Promise<void> {
  program = new Command();

  // Parse errors (unknown flag, missing argument) throw instead of exiting 1,
  // so they leave with the usage exit code (2) and, under --json, a typed
  // error. Set BEFORE the commands are registered: subcommands copy it.
  program.exitOverride();
  program.configureOutput({
    // Under --json the typed error on stderr replaces commander's own line.
    outputError: (text, write) => {
      if (!wantsJson()) write(text);
    },
  });

  program
    .name('genfire')
    .description('Genfire generative media CLI')
    .version(VERSION)
    .option('--json', 'Emit machine-readable JSON to stdout instead of pretty output (errors: one JSON line on stderr). GENFIRE_JSON=1 sets it by default.')
    .option('--no-color', "Disable ANSI color in pretty output")
    .addHelpText('after', [
      '',
      'Agents and scripts:',
      '  Exit codes: 0 ok, 1 failed, 2 usage, 3 auth, 4 insufficient credits, 5 blocked, 6 timeout, 7 not found.',
      '  --json errors: {"error":{"code","message","suggestion","exit_code"}} on stderr; `suggestion` is the recovery command.',
      '  genfire schema [command]   machine-readable commands and flags',
      '  genfire agent setup        add Genfire (MCP + skills) to Claude Code, Codex, Cursor, VS Code, Gemini CLI, Windsurf',
    ].join('\n'))
    .hook('preAction', (thisCommand, actionCommand) => {
      const opts = thisCommand.opts();
      setGlobalFlags({ json: Boolean(opts.json) || envFlag('GENFIRE_JSON'), noColor: Boolean(opts.noColor) });
      setCommandPath(commandPathOf(actionCommand));
    });

  registerAuthCommands(program);
  registerAccountCommand(program);
  registerCreditsCommand(program);
  registerModelsCommand(program);
  registerGenerateCommands(program);
  registerBatchCommands(program);
  registerRunsCommand(program);
  registerCostCommand(program);
  registerMediaCommands(program);
  registerRuntimeCommands(program);
  registerBladeCommand(program);
  registerVideoLayersCommand(program);
  registerWorkflowCommands(program);
  registerTimelineCommands(program);
  registerRunLifecycleCommands(program); // runs cancel/delete, timeline export, export (after runs + timeline)
  registerPresetCommands(program);
  registerGediCommand(program);
  registerFacelessReelsCommand(program);
  registerExplainersCommand(program);
  registerInfluencersCommand(program);
  registerElementsCommand(program);
  registerBrandsCommand(program);
  registerGamesCommand(program);
  registerClipsCommand(program); // hidden while clipStudioV1 is admins-only
  registerVoicesCommand(program);
  registerImagesCommand(program); // images expand / character-sheet / camera-angles
  registerVideosCommand(program); // videos virality
  registerFeedbackCommand(program);
  registerMusicVocalsCommands(program);
  registerVideoAudioCommands(program); // Seed Audio 1.5: video-soundtrack, video-translation
  registerMusicVideosCommand(program);
  registerBooksCommand(program);
  registerDramaCommand(program); // hidden while dramaV1 is off
  registerMusicVideoStudioCommand(program); // hidden while musicVideoStudioV1 is admins-only
  registerShopifyCommand(program); // hidden while shopifyV1 is admins-only
  registerColoringCommand(program);
  registerWebhooksCommand(program);
  registerDocumentsCommand(program);
  registerSkillsCommand(program);
  registerAppsCommand(program);
  registerSocialCommand(program);
  registerAdsCommand(program);
  registerUsageCommand(program);
  registerMcpCommand(program);
  registerProjectsCommand(program);
  registerWorkspacesCommand(program);
  registerMoodboardsCommand(program);
  registerTrainingCommands(program);
  registerComposeCommand(program);
  registerMarketingCommand(program);
  registerTasksCommand(program);
  registerEmployeesCommand(program);
  registerMemoryCommand(program);
  registerAgentCommand(program);
  // Last: it describes every command registered above.
  registerSchemaCommand(program);

  // No subcommand + interactive terminal? Drop into the TUI shell.
  // No subcommand + piped/CI? Print help and exit (preserves scriptability).
  const argv = process.argv.slice(2);
  // Only the display flags open the shell / print help; an unknown flag falls
  // through to the parser so it fails as a usage error (exit 2), not exit 0.
  const displayFlagsOnly = argv.every((arg) => arg === '--json' || arg === '--no-color');

  if (argv.length === 0 || displayFlagsOnly) {
    if (isInteractiveTty()) {
      await launchTui();
      return;
    }
    program.outputHelp();
    return;
  }

  await program.parseAsync(process.argv);
}

/** `--json` anywhere on the command line, or GENFIRE_JSON=1 — known even when parsing failed. */
function wantsJson(): boolean {
  return Boolean(getGlobalFlags().json) || process.argv.slice(2).includes('--json') || envFlag('GENFIRE_JSON');
}

/**
 * The command path a parse error belongs to, read off argv (preAction never
 * ran): the longest run of leading words that name nested subcommands.
 */
function commandPathFromArgv(root: Command | null, argv: string[]): string {
  const names: string[] = [];
  let current = root;
  for (const word of argv) {
    if (!current || word.startsWith('-')) break;
    const next: Command | undefined = current.commands.find((c) => c.name() === word || c.aliases().includes(word));
    if (!next) break;
    names.push(next.name());
    current = next;
  }
  return names.join(' ');
}

/** `generate video`, `runs wait`, …: the command's path below the program. */
function commandPathOf(command: Command): string {
  const names: string[] = [];
  for (let current: Command | null = command; current && current.parent; current = current.parent) {
    names.unshift(current.name());
  }
  return names.join(' ');
}

function reportError(err: unknown): void {
  const commandPath = getCommandPath() || commandPathFromArgv(program, process.argv.slice(2));
  const { lines, exitCode } = formatError(err, commandPath);
  if (wantsJson() && exitCode !== 0) {
    // One line, so an agent can parse it even when stderr also carries progress.
    process.stderr.write(`${JSON.stringify(errorEnvelope(err, commandPath))}\n`);
  } else {
    for (const line of lines) process.stderr.write(`${line}\n`);
  }
  process.exit(exitCode);
}

main().catch(reportError);
