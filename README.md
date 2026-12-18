# Genfire CLI

Command-line interface for [Genfire](https://genfire.ai) — generate images, videos, speech, music, and sound effects, and run multi-step workflows from your terminal.

## Install

Pick whichever you prefer:

```bash
# npm (requires Node 20+) — always the latest release
npm install -g @genfire/cli

# Install script (auto-installs Node if needed)
curl -fsSL https://raw.githubusercontent.com/genfireai/cli/main/install.sh | sh

# Homebrew (macOS / Linux)
brew install genfireai/tap/genfire
```

Pin to a specific version:

```bash
curl -fsSL https://raw.githubusercontent.com/genfireai/cli/main/install.sh | sh -s -- --version 0.3.5
npm install -g @genfire/cli@0.3.5
```

Requires Node.js 20 or newer for the npm and script paths. Homebrew installs Node automatically as a dependency.

## Quick start

```bash
genfire auth login          # opens your browser to authorize the CLI
genfire account             # confirms you're signed in, shows your credit balance
genfire models list         # see available models
genfire generate image "a neon-lit alley at dusk" -o alley.png
```

## Use with coding agents (Claude Code, Codex, Cursor, VS Code, Gemini CLI, Windsurf)

One command sets Genfire up in every coding agent on this machine — the Genfire MCP server in each host's own config, plus the Genfire skills:

```bash
genfire auth login        # once; the agent setup reuses this key (skip it to sign in per host with OAuth)
genfire agent setup       # MCP server + skills in every host found; safe to re-run
genfire agent setup --dry-run              # show what would change, write nothing
genfire agent setup --client codex,cursor  # only these hosts (set up even if not detected)
```

Claude Code gets the [genfireai/skills](https://github.com/genfireai/skills) plugin (`claude plugin install`); Codex, Cursor, VS Code (Copilot), Gemini CLI and Windsurf get the same skills through `npx skills add genfireai/skills`. In claude.ai or Claude Desktop, add the connector instead: Settings → Connectors → Add custom connector → `https://mcp.genfire.ai/mcp` (`genfire mcp url` prints a one-click link).

Then ask in plain English — *"generate a hero image of a neon-lit alley"*, *"run the hook_pack workflow with these inputs"*, *"what's my credit balance?"* Agents read [INSTALL_FOR_AGENTS.md](https://github.com/genfireai/skills/blob/main/INSTALL_FOR_AGENTS.md) to do this themselves.

## Interactive shell

Run `genfire` with no arguments to drop into an interactive TUI with slash commands, autocomplete, command history, and a live job tracker:

```bash
genfire
```

Inside the shell:

```
› /login
› /generate image "a neon-lit alley at dusk" -o alley.png
› /workflow run hook_pack --inputs '{"prompt":"sci-fi rooftop chase"}'
› /runs list
› /usage
› /quit
```

`/help` lists every slash command. Alongside the generation commands there are quick read commands for
`/account`, `/credits`, `/models`, `/pricing`, `/cost`, `/jobs`, `/usage`, `/brands`, `/elements`,
`/voices`, `/documents`, `/skills`, `/social`, `/webhooks`, `/batches`, `/music-videos`, `/reels`,
and `/ads <brand>`.

Tab completes slash commands, ↑/↓ navigate history, Ctrl+C clears the input (twice to exit). The TUI auto-detects whether stdout is a terminal — when piped (e.g., `genfire | jq`), the CLI prints help instead of dropping into the TUI, so scripting still works.

## Authentication

`genfire auth login` opens a browser to `https://genfire.ai/cli-auth?session=...`, where you click **Approve**. The CLI exchanges a PKCE-protected code for an API key bound to your account, then stores it in your OS keychain (or `~/.config/genfire/credentials.json` with `chmod 600` if no keychain is available).

For headless / CI use, two alternatives:

```bash
# Either pass the API key once (still stored in keychain)
genfire auth login --api-key gfa_live_...

# Or set the env var (takes precedence over stored credentials)
export GENFIRE_API_KEY=gfa_live_...
```

Sign out and clear stored credentials:

```bash
genfire auth logout
```

### MCP setup

One command adds the Genfire MCP server to every AI host it finds — Claude Code, Claude Desktop, Cursor, VS Code, Codex, Gemini CLI and Windsurf — each in its own config format:

```bash
genfire mcp setup                          # every host found; uses your stored key, or OAuth if you are not logged in
genfire mcp setup --client cursor,codex    # only these (also when not detected)
genfire mcp setup --oauth                  # write no key: each host signs in with OAuth on first use
genfire mcp setup --endpoint lite          # mcp (default) | claude | lite
genfire mcp setup --dry-run                # print the plan, write nothing
genfire mcp remove                         # take the Genfire entry out again
```

It is idempotent (a second run changes nothing), keeps every other server and setting in each file, backs the original up once to `<file>.bak-genfire`, and leaves a file it cannot edit safely (JSON with comments, an inline Codex table) untouched while printing the entry to paste. Keys are masked in everything it prints. Restart the host afterwards; `genfire credits --json` (or asking the agent for your Genfire credit balance) is a free check that it works.

## Commands

### Generate

```bash
genfire generate image   <prompt> [-m model] [-a 16:9] [-n 4] [-i ref.png] [--quality high] [--resolution 2K] [-o out.png]
genfire generate video   <prompt> [-m model] [-d 8] [-r 1080p] [-i first-frame.png] [-o out.mp4]
genfire generate speech  <text>   --voice-id <id> [--format mp3_44100_128] [-o speech.mp3]
genfire generate music   <prompt> [-d 30] [--instrumental] [-o track.mp3]
genfire generate sfx     <prompt> [-d 5] [--loop] [-o sfx.mp3]
genfire generate lipsync --video clip.mp4 --audio voice.mp3 [-o synced.mp4]
genfire generate transcribe <urlOrPath> [--with-timestamps]
genfire generate 3d      --image ref.png [--rigging] [--pbr] [-o model.glb]
genfire generate upscale-image --image in.png [-s 4] [-o out.png]      # Topaz; -m image.nano_banana_3_upscale -r 8K for Nano Banana 3
genfire generate upscale-video --video in.mp4 [-s 2] [-o out.mp4]
genfire generate remove-bg     --image in.png [-o cutout.png]
genfire generate vectorize     --image logo.png [--mode simple] [-o logo.svg]
genfire generate upload  <path>   # raw upload, prints the asset URL
```

`generate 3d` accepts `--image` up to four times — several angles of the *same* object route through the multi-image-to-3D path. Rigging, animation, and PBR each add cost; price the exact configuration with `genfire cost 3d` first.

By default every generate command waits for the run and downloads the result. Pass `--no-wait` to submit and exit, or `--no-download` to print URLs without saving files.

**Retrying safely.** Pass `--idempotency-key <key>` and reuse it when you retry a command that timed out or lost its connection: the same key with the same flags returns the run already started instead of billing a second one. With `--json`, a run that ends `failed` still prints its JSON and exits non-zero (5 for a policy refusal, 4 for credits, 7 if it was deleted, else 1 — see [For agents and scripts](#for-agents-and-scripts)).

**Chaining shots.** A completed video carries `last_frame_url` (when available): a still of its final frame at the video's resolution. `generate video` prints it (`Last frame: …`) and downloads only the video; add `--save-last-frame` to save the still beside it (`shot.mp4` → `shot.last-frame.jpg`). Pass it as `--image` on the next `generate video` to continue from exactly where the clip ends. `genfire runs get <id>` shows it too.

Every media flag (`--image`, `--video`, `--audio`, `--ref-*`) accepts an `https://` URL, a local file path, or the id of a completed run (its output is used). Local files are uploaded automatically before the generation runs — typed by their extension, up to 5 GB, with an `Uploading <file> (<size>)…` line on stderr. A path whose extension is hidden (`IMG_1234` for `IMG_1234.MOV`) is named back to you rather than guessed at.

The `--ref-image`, `--ref-video`, `--ref-audio` and `--ref-video-trim` flags take several values each (`--ref-image a.jpg b.jpg`), so a prompt typed after them is picked back out of the list. Putting the prompt first (`genfire generate video "make her dance" --ref-image me.jpg`) always works.

**Genjudo** (`-m video.seedance_2_5 --task reference|editing|extension` with a `--ref-video`) follows the web Genjudo:

- `--task reference` (motion transfer) with one clip and no `-a`/`-d` matches the clip — its frame and its measured length, rounded up to a whole second, 4–30 s (measured for free first).
- `--task editing` and `--task extension` take exactly one clip; an edit needs at least 4 s of it, and its output follows the source, so leave `-a` and `-d` off.
- Clips are 2–30 s each and 30 s across the whole `--ref-video` pool.
- `reference` and `editing` keep the clip's own sound by default: the clip goes in silent and its original audio is laid back on the result. Pass `--no-keep-clip-audio` for a generated soundtrack (add `--no-audio` for none). `extension` always generates sound for the new seconds (`--keep-clip-audio` has no effect there).
- `--image` together with `--ref-image` / `--ref-video` / `--ref-audio` is not animated as a start frame: it joins the reference images after your `--ref-image` list, as the next `@ImageN`. `--bitrate` has no effect on `video.seedance_2_5`, and `genfire cost video -n` above 1 is quoted as one video (one per request).
- `-m video.seedance_2_5_flash` (Seedance 2.5 Flash) takes every flag above and applies the same defaults, at about twice the speed and a lower per-second price (`genfire cost video` quotes both). It renders 480p or 720p only, takes up to 10 `--ref-image`, 5 `--ref-video` and 5 `--ref-audio`, and has no `--draft`.
- Recipes with the prompts written for you: `genfire genjudo presets`.

Model-specific image flags:

| Flag | Values | Applies to |
|---|---|---|
| `--quality` | `very_low` `low` `medium` `high` `auto` | `image.gpt_image_2`. Defaults to `high`. Cost multiplier: low=1×, medium=6×, high=22×. `image.ideogram_v4_5` and `image.ideogram_vector` take `low` `medium` `high` (default `medium`), each tier priced on its own. `image.ideogram_v4_6` takes `very_low` `low` `medium` `high` (default `medium`), each priced on its own; `very_low` is its alone (the cheapest drafts, rendered at 2K at most). |
| `--resolution` | `1K` `2K` `4K` | `image.nano_banana_2`, `image.nano_banana_2_1`, `image.nano_banana_pro` (generation and edit); `image.grok_imagine_pro` / `image.grok_imagine_2` take 1K or 2K. Cost multiplier: 1K=1×, 2K=1.5×, 4K=3×. `image.ideogram_v4_5` takes 1K or 2K (default 2K) at the same price. `image.ideogram_v4_6` takes 1K, 2K or 4K (default 2K; 1K and 2K cost the same, 4K costs more); edits and `very_low` run at 2K. |
| `--edit-precision` | `regular` `high` | `image.ideogram_v4_5` and `image.ideogram_v4_6` edits only (needs `-i`). `high` is Ideogram's Precise Edit: it changes only what the prompt names and keeps every other pixel intact, at the same price. Default `regular`. |

Ideogram 4.5 (`image.ideogram_v4_5`) is built for posters, logos and designs where the lettering has to come out exactly right: put the exact on-image text in quotes, early in the prompt. For an edit, the first `-i` is the source and up to 4 more are references (3 when you also pass `--mask`).

Ideogram 4.6 (`image.ideogram_v4_6`) is the newer version and what a bare "ideogram" now means. It works the same way, and adds `--quality very_low` for cheap drafts, `--resolution 4K` for text-to-image, and `--background transparent` for a PNG with an alpha channel (regular edits too, not Precise Edits). Quote any of it first with `genfire cost image`.

Ideogram Vector (`image.ideogram_vector`) generates a true SVG — logos, icons, illustrations. It has no `--resolution` (a vector has none) and no `--mask`. Up to 5 `-i` images ride along as references (the first is the primary); with references, `--quality high` costs more, `low` and `medium` do not. To turn an EXISTING image into an SVG, use `genfire generate vectorize --image <file>` instead: `--mode default` keeps finer detail, `--mode simple` traces fewer, cleaner shapes, at the same flat price.

### Cost preview

Estimate the credit cost of a generation before running it:

```bash
genfire cost image   "..." -m image.nano_banana_2 -n 4
genfire cost video   "..." -m video.veo_3_1 -d 8
genfire cost speech  "..." --voice-id <id>
genfire cost music   "..." -d 30
genfire cost sfx     "..." -d 5
genfire cost 3d      [--rigging] [--pbr]
genfire cost lipsync --video clip.mp4 --audio voice.mp3
```

### Runs

```bash
genfire runs list            [-s completed] [-c image_generation] [-l 50]
genfire runs get    <runId>
genfire runs output <runId>  [-o downloads/]
```

### Batches

Run up to 50 generations (or workflow executions) as one job, processed in parallel. Each item becomes its own run; one item failing doesn't stop the rest.

```bash
genfire batch create --mode operation --target images.generations.create --items items.json -c 3 -o out/
genfire batch list           [-s completed] [-m operation] [-l 50]
genfire batch get   <batchId>
genfire batch items <batchId> [-o out/]
```

`--items` accepts a path to a JSON file or a literal JSON array. Each entry is either `{ "input": { ... } }` or a bare input object (auto-wrapped). For image batches, set `quality` per item (`low` | `medium` | `high` | `auto`) — `image.gpt_image_2` defaults to `high`, which costs 22× a `low` image, and that multiplies across every item:

```json
[
  { "input": { "prompt": "a red fox in snow", "model": "image.gpt_image_2", "quality": "low" } },
  { "input": { "prompt": "a blue jay on a branch", "model": "image.gpt_image_2", "quality": "low" } }
]
```

`batch create` waits and polls by default (use `--no-wait` to submit and exit); completed item outputs download into `out/item-<index>/`.

### Workflows

Genfire's workflow system lets you chain multiple generations into one pipeline. Use `genfire workflow` to run published workflows from the CLI:

```bash
genfire workflow list
genfire workflow get  hook_pack
genfire workflow run  hook_pack --inputs vars.json -o results/
```

`--inputs` accepts either a path to a JSON file or a literal JSON string.

### Influencers

Train influencer characters in the [Genfire dashboard](https://genfire.ai/dashboard/influencers), then reference them in CLI prompts with `@<handle>` to inject identity-preserving conditioning. The CLI auto-switches to the model's edit variant and adds the influencer's reference photos behind the scenes.

```bash
genfire influencers list                    # show your ready influencers
genfire influencers get <influencerId>      # full details

# Reference an influencer in any image generation:
genfire generate image "@sarah at a coffee shop" -o sarah.png
genfire generate image "..." --influencer <id> -o out.png   # explicit alternative
```

In the interactive shell (`genfire`), typing `@` opens a live picker — arrow keys navigate, Enter or Tab inserts the handle, Esc cancels.

Notes:
- Only influencers in `ready` status can be referenced. Train and finalize them in the dashboard first.
- Currently one mention per request.
- Mention support requires a model with an internal edit variant (most do — see `genfire models list`). Pass `--model` to override the default.

### Models

```bash
genfire models list      [-c image_generation]
genfire models get       <id>
genfire models pricing   [-c video_generation]
```

### Music videos

Turn a song into a styled, scene-cut video. Bring your own track, or have one generated inline.

```bash
genfire music-videos styles
genfire music-videos estimate-cost -d 180 --scene-density high --lyric-captions
genfire music-videos create "<concept>" --style <id> --song track.mp3 [--lyric-captions] [-o video.mp4]

# Generate the song inline instead of supplying one:
genfire music-videos create "<concept>" --style <id> --song-prompt "dreamy synthwave" --song-duration 120000
```

`estimate-cost` prices the video stage only — an inline `--song-prompt` track is billed separately when generated. Use `--influencer-id` to keep the same character across every scene, and `--reference-image` (up to 8) to pin products or looks.

### Faceless reels

```bash
genfire faceless-reels presets            # niche presets
genfire faceless-reels styles             # visual styles
genfire faceless-reels music-presets
genfire faceless-reels caption-presets
genfire faceless-reels estimate-cost [-d 60]

genfire generate faceless-reel "<topic>" [-p preset] [-s style] [-d 60] [-o reel.mp4]
```

Recurring "Stories" that auto-generate on a schedule:

```bash
genfire faceless-reels subscriptions list
genfire faceless-reels subscriptions create [options]   # starts paused; add --enabled to post right away
genfire faceless-reels subscriptions update  <id> [options]
genfire faceless-reels subscriptions run-now <id>
genfire faceless-reels subscriptions delete  <id>
```

### Explainers

```bash
genfire explainers styles
genfire explainers estimate [options]
genfire generate explainer "<topic>" [-s style] [-o explainer.mp4]
```

### Brands

Build a brand profile from a URL (logo, colors, fonts, voice, products), then use it to ground generations.

```bash
genfire brands ingest <url>              # free; ~30–90s
genfire brands list
genfire brands get    <brandId>
genfire brands update <brandId> [options]
genfire brands delete <brandId>
genfire brands add-product    <brandId> [options]
genfire brands delete-product <brandId> <productId>
```

### Elements

Reusable image elements (a product, a prop, a logo) you can name in any prompt.

```bash
genfire elements create <name> [options]
genfire elements list
genfire elements get    <elementId>
genfire elements delete <elementId>
```

### Voices

```bash
genfire voices list [--stock]      # --stock also lists built-in ElevenLabs voices
genfire voices create sample.mp3 --rights --name "Narrator"   # BILLED. --rights: it is your voice, or you have the speaker's permission
```

### Apps and games

Single-file apps and websites, either generated from a prompt or deployed from HTML you already have.

```bash
genfire apps create "<prompt>" [--kind website] [--high-quality] [--asset logo.png]
genfire apps create "<prompt>" --app-id <id>        # iterate on an existing app
genfire apps deploy -f index.html [-t "Title"] [--brief "..."]
genfire apps publish   <appId>
genfire apps unpublish <appId>

genfire games create "<prompt>"
genfire games publish   <gameId>
genfire games unpublish <gameId>
```

`apps deploy` smoke-boots the page before it goes live: a document that throws on load is rejected with `boot_failed` rather than deployed. Fix the code and deploy again. The HTML must be one complete document (`<!DOCTYPE html>` … `</html>`) under 1.5MB — load large libraries from a CDN instead of inlining them.

### Documents

Shareable HTML deliverables (reports, pages, decks) in your Drive, each with a permanent URL. Free.

```bash
genfire documents list
genfire documents create --html-file report.html [-t "Q3 Report"] [--kind deck]
genfire documents append <documentId> --html-file next-section.html
genfire documents edit   <documentId> --find "old text" --replace "new text"
```

Long documents compose iteratively: `create` with the opening sections, then `append` each chunk.

### Skills

```bash
genfire skills list
genfire skills market                              # browse published skills
genfire skills create "<title>" -f SKILL.md [--category ops] [--publish]
genfire skills show      <skillId>
genfire skills publish   <skillId>
genfire skills unpublish <skillId>
genfire skills install   <publishedId>
```

`--attach <path...>` bundles extra files alongside the SKILL.md body.

### Social publishing

```bash
genfire social accounts                            # lists the target refs to post to
genfire social post -t tiktok:<accountId> --video clip.mp4 -c "caption"
genfire social post -t youtube:<accountId> --reel-id <reelId> --title "Title"
genfire social post -t linkedin:<accountId> -c "text-only post"
genfire social post -t instagram:<accountId> --image a.png --schedule 2026-09-01T14:00:00Z

genfire social lookup /v1/tiktok/profile -p handle=someone
```

`social accounts` prints a `target` for each connected account — pass those to `--target`. Provide exactly one source per post (`--reel-id`, `--video`, or `--image`); a bare `--caption` publishes a text post on the platforms that support it. `social lookup` is free read-only access to public platform data (profiles, posts, transcripts, trends).

### Ad research

```bash
genfire ads search -q "<brand>"                    # or --mode niche for a category
genfire ads search -q "<brand>" --platform meta --cursor <next_cursor>
genfire ads analyze --page-id <id> --ad-id <id>
genfire ads get <researchId>
```

`days_running` is the performance proxy — 45+ days (marked ✓) means the ad is proven. `analyze` extracts the reusable *format* and returns a `research_id` you can pass as `reference_ad_research_id` to the `ugc_ad_video` workflow; wording and assets are never copied.

### Usage

```bash
genfire usage                                      # last 30 days, grouped by model
genfire usage -g capability
genfire usage -g day -s 2026-08-01 -e 2026-08-11
genfire usage -c video_generation
```

### Webhooks

Receive `run.completed`, `run.failed`, `batch.completed`, and `batch.failed` events.

```bash
genfire webhooks list
genfire webhooks create <url> [-e run.completed,run.failed] [-d "prod handler"]
genfire webhooks update <endpointId> [--status disabled] [--events ...] [--url ...]
genfire webhooks delete <endpointId>
genfire webhooks deliveries [-e <endpointId>] [-n 50]
genfire webhooks replay <deliveryId>
```

`webhooks create` returns the signing secret exactly once — save it when you see it. Afterwards only a preview is available.

## Global flags

These work on every command:

| Flag | Effect |
|---|---|
| `--json` | Print machine-readable JSON to stdout instead of pretty output; errors go to stderr as one JSON line (also: `GENFIRE_JSON=1`) |
| `--no-color` | Disable ANSI color in pretty output |
| `--no-wait` | (generation/workflow commands) Submit the run and exit immediately, instead of polling |
| `--wait-timeout <duration>` | Maximum poll time, e.g. `30m`, `600s` |
| `--wait-interval <duration>` | Polling interval, e.g. `2s`, `500ms` |
| `--no-download` | (generation/workflow commands) Don't download outputs locally; print URLs only |

## Scripting

The CLI is designed to compose with shell tools:

```bash
# Generate 10 variants from a CSV of prompts, save URLs to a file
while IFS= read -r prompt; do
  genfire generate image "$prompt" --json --no-download \
    | jq -r '.run.output.images[0].url'
done < prompts.csv > image_urls.txt

# Get the most recent completed video and play it
runId=$(genfire runs list --status completed --capability video_generation --limit 1 --json | jq -r '.data[0].id')
genfire runs output "$runId" -o ./latest.mp4
open ./latest.mp4
```

## For agents and scripts

**Exit codes.** Every command exits with one of:

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Generic failure: a run failed, the API or network errored, a rate limit |
| 2 | Usage: unknown command or flag, missing argument, invalid input |
| 3 | Auth: not signed in, key rejected, or missing scope |
| 4 | Not enough credits |
| 5 | Blocked: content-policy refusal, or a feature not enabled for the account |
| 6 | Timed out waiting — the run may still finish: `genfire runs wait <id>`, never resubmit |
| 7 | Not found (including a run that was deleted) |

**JSON errors.** With `--json` (or `GENFIRE_JSON=1`) stdout carries only data, and an error is one line on stderr:

```json
{"error":{"code":"insufficient_credits","message":"…","suggestion":"genfire credits  (check the balance) …","exit_code":4,"status":402}}
```

`suggestion` is the command that recovers. A run id, HTTP status and request id ride along when there is one.

**`genfire schema [command…]`** prints commands, arguments, flags, exit codes and the error shape as JSON — `genfire schema generate video` describes one command.

**Non-interactive by default under agents.** When stdin/stdout is not a terminal, `CI` is set, or a coding agent is detected (`CLAUDECODE`, `CODEX_SANDBOX`, `CURSOR_AGENT`, `GEMINI_CLI`, `AI_AGENT`, `GENFIRE_AGENT_MODE=1`, …), the CLI never opens the interactive shell or prompts, and wait progress is one stderr line per 30 s.

## Configuration

Persistent settings live at `~/.config/genfire/config.json` (or `%APPDATA%\genfire\config.json` on Windows). Override the API base URL with `GENFIRE_API_BASE_URL` for local development.

## Troubleshooting

If a command fails, the CLI prints a structured error like:

```
API error 401 (authentication_required): A Bearer token is required for this endpoint.
```

The first parenthetical (`authentication_required`) is the stable error code. The list below maps the most common ones to their fix.

| Error code | What it means | Fix |
|---|---|---|
| `authentication_required` | No API key found, or the key was rejected | Run `genfire auth login`. If you set `GENFIRE_API_KEY`, confirm the value matches a current key on your developer page. |
| `invalid_api_key` | The stored key was revoked or rotated | `genfire auth logout && genfire auth login` |
| `cli_session_expired` | Browser approval took longer than 10 minutes | `genfire auth login` again |
| `cli_session_pending` | You haven't clicked Approve in the browser yet | Click Approve at the URL the CLI printed |
| `invalid_model` | The model id you passed isn't recognized | `genfire models list` (or `genfire models list -c image_generation`) to see valid ids |
| `insufficient_credits` | Your balance is too low for this run | `genfire credits` to check balance, top up at https://genfire.ai/dashboard/credits |
| `invalid_prompt` | Prompt was empty or malformed | Provide a non-empty prompt as a positional argument |
| `invalid_count` | Image count is outside `1..4` | Use `-n 1` through `-n 4` |
| `invalid_aspect_ratio` | Aspect ratio not supported by this model | `genfire models get <id>` to see supported ratios |
| `upload_too_large` | File exceeds 5GB | Compress, trim, or split the source file |
| `invalid_size_bytes` | Upload size header is wrong | Re-run; usually transient |
| `cli_session_consumed` | Login session was already exchanged | `genfire auth login` to start a fresh session |
| `wait_timeout` | The poll loop hit `--wait-timeout` before the run finished | The run is still going on the server. Check it with `genfire runs get <id>`. Increase `--wait-timeout 30m` next time. |
| `download_failed` | Output URL was unreachable | Re-run `genfire runs output <id> -o <path>` to retry the download. Run is unaffected. |
| `invalid_inputs` | Workflow `--inputs` JSON didn't parse or wasn't an object | Check the workflow's expected schema with `genfire workflow get <id>` |
| `unknown_model` | Cost preview can't find pricing for that model | `genfire models pricing` to see priced models |
| `not_authenticated` | (TUI only) You ran a slash command before `/login` | Run `/login` first |
| `auth_denied` | You clicked Deny in the browser | Run `genfire auth login` again to retry |

If a generation **submitted but failed**, the run still has an id — `genfire runs get <id>` will print the model's error. Common errors:

- `content_policy_violation` — the prompt was rejected by the model's safety filter. Rephrase and re-run.
- `provider_timeout` — the upstream model took too long. Safe to re-run; you'll only be charged once thanks to idempotency keys.

### Reporting bugs

When filing an issue at [genfireai/cli](https://github.com/genfireai/cli/issues), include:

1. The exact command you ran (redact any prompts containing private content)
2. The full error output
3. The output of `genfire --version`
4. Your OS and Node version (`node --version`)
5. Whether you're using the keychain (default) or `GENFIRE_DISABLE_KEYTAR=1`

### Common environment problems

- **`zsh: command not found: genfire`** — the global install didn't add `genfire` to your PATH. Check `npm config get prefix` and confirm its `bin/` is on your `$PATH`. The fix is usually `export PATH="$(npm config get prefix)/bin:$PATH"` in your shell rc file.
- **Browser doesn't open during `auth login`** — pass `--no-browser` and copy the URL manually. Common in SSH sessions, WSL2, and some sandboxed environments.
- **OS keychain unavailable** — on Linux without `libsecret-tools` installed, the CLI falls back to a chmod-600 file at `~/.config/genfire/credentials.json`. To install the keychain: `apt install libsecret-1-dev` (Debian/Ubuntu) or equivalent.

## License

MIT — see [LICENSE](./LICENSE).
