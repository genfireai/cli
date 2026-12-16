import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Command } from 'commander';
import { buildVideoRequest, isKling4Alias, isKling45Alias, KLING45_ALIAS, parseMultiPrompt, validateVideoFlags } from './generationRequests.js';
import { registerGenerateCommands } from './commands/generate.js';
import { registerCostCommand } from './commands/cost.js';

// Kling 4.5 Preview (video.kling_v4_5): text or a first / last frame, 3-45 s,
// sound always generated. It is never a Kling 4.0 alias (the ids all contain
// `kling`), and the CLI lets its long lengths through to the API.

const passthrough = async (input: string) => (input.startsWith('http') ? input : `https://cdn.example/${input}`);

test('isKling45Alias names Kling 4.5 only, and Kling 4.0 never takes it', () => {
  assert.equal(KLING45_ALIAS, 'video.kling_v4_5');
  assert.equal(isKling45Alias('video.kling_v4_5'), true);
  assert.equal(isKling45Alias(' Video.Kling_V4_5 '), true);
  for (const other of ['video.kling_v4', 'video.kling_v4_flash', 'video.kling_o3', 'video.kling_v25_turbo', undefined]) {
    assert.equal(isKling45Alias(other), false, String(other));
  }
  assert.equal(isKling4Alias('video.kling_v4_5'), false);
});

test('-d up to 45 passes on Kling 4.5 (30 stays the cap on Kling 4.0)', async () => {
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.kling_v4_5', duration: '45' }));
  assert.throws(() => validateVideoFlags({ model: 'video.kling_v4', duration: '45' }), /--duration/);
  const body = await buildVideoRequest({ model: 'video.kling_v4_5', duration: '45' }, passthrough);
  assert.equal(body.model, 'video.kling_v4_5');
  assert.equal(body.duration, 45);
});

test('Kling 4.5 has no audio toggle: --no-audio is not sent there', async () => {
  const body = await buildVideoRequest({ model: 'video.kling_v4_5', audio: false }, passthrough);
  assert.equal('generate_audio' in body, false);
});

test('a first and last frame reach the body as image_url / end_image_url', async () => {
  const body = await buildVideoRequest({ model: 'video.kling_v4_5', image: 'start.png', endImage: 'end.png' }, passthrough);
  assert.equal(body.image_url, 'https://cdn.example/start.png');
  assert.equal(body.end_image_url, 'https://cdn.example/end.png');
});

test('multi-prompt shots on Kling 4.5 keep the generic 1-15 s rule (never Kling 4.0\'s)', () => {
  assert.throws(() => parseMultiPrompt(['25:a long take'], 'video.kling_v4_5'), /1-15/);
});

test('an end frame alone is fine on Kling 4.5 (its image-to-video); Kling 4.0 still needs a start or references', () => {
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.kling_v4_5', endImage: 'end.png' }));
  assert.throws(() => validateVideoFlags({ model: 'video.kling_o3', endImage: 'end.png' }), /--end-image/);
});

// Draft mode (founder 2026-12-15): `--draft` is a 480p preview on Kling 4.5
// too, finished to 1080p (only) within 14 days by `generate draft-final`.

test('--draft on Kling 4.5 passes the CLI\'s checks and reaches the body', async () => {
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.kling_v4_5', draft: true }));
  const body = await buildVideoRequest({ model: 'video.kling_v4_5', draft: true }, passthrough);
  assert.equal(body.draft, true);
  const plain = await buildVideoRequest({ model: 'video.kling_v4_5', resolution: '480p' }, passthrough);
  assert.equal(plain.draft, undefined, '480p alone never turns a draft on');
});

test('help for --draft, generate draft-final and cost draft-final names Kling 4.5 (1080p only, 14 days)', () => {
  const program = new Command();
  registerGenerateCommands(program);
  registerCostCommand(program);
  const sub = (parent: string, name: string) => program.commands.find((c) => c.name() === parent)!.commands.find((c) => c.name() === name)!;
  const draftFlag = sub('generate', 'video').options.find((o) => o.long === '--draft')!;
  assert.match(draftFlag.description, /video\.kling_v4_5/);
  assert.match(draftFlag.description, /Kling 4\.5 1080p only, within 14 days/);
  assert.match(draftFlag.description, /within 7 days/, 'Seedance keeps its 7 days');
  for (const [parent, name] of [['generate', 'draft-final'], ['cost', 'draft-final']] as const) {
    const cmd = sub(parent, name);
    assert.match(cmd.description(), /Kling 4\.5 Preview draft/, `${parent} ${name}`);
    assert.match(cmd.description(), /14 days/, `${parent} ${name}`);
    const res = cmd.options.find((o) => o.long === '--resolution')!;
    assert.match(res.description, /Kling 4\.5 final is always 1080p/, `${parent} ${name}`);
  }
  assert.match(sub('cost', 'video').options.find((o) => o.long === '--draft')!.description, /video\.kling_v4_5/);
});
