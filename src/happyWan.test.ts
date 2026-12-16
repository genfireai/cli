import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Command } from 'commander';
import { buildVideoRequest, happyWanRow, validateVideoFlags } from './generationRequests.js';
import { registerGenerateCommands } from './commands/generate.js';
import { registerCostCommand } from './commands/cost.js';

// Alibaba Happy Wan (video.happy_wan / _edit / _extend, and the Prime tier
// video.happy_wan_prime / _edit / _extend): the CLI adapts
// rather than refuses — up to 45 s, a last frame alone, reference audio
// beside an Edit / Extend source — and sends the source window it quotes.

const passthrough = async (input: string) => (input.startsWith('http') ? input : `https://cdn.example/${input}`);

test('happyWanRow names the three rows of both tiers and nothing else', () => {
  assert.equal(happyWanRow('video.happy_wan'), 'generate');
  assert.equal(happyWanRow('video.happy_wan_edit'), 'edit');
  assert.equal(happyWanRow('Video.Happy_Wan_Extend'), 'extend');
  assert.equal(happyWanRow('video.happy_wan_prime'), 'generate');
  assert.equal(happyWanRow('video.happy_wan_prime_edit'), 'edit');
  assert.equal(happyWanRow('video.happy_wan_prime_extend'), 'extend');
  assert.equal(happyWanRow('video.wan_3'), null);
  assert.equal(happyWanRow('video.wan_3_prime'), null);
  assert.equal(happyWanRow('video.happy_horse'), null);
  assert.equal(happyWanRow(undefined), null);
});

test('Happy Wan takes up to 45 s; other models keep their 30 s check', () => {
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.happy_wan', duration: '45' }));
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.happy_wan_extend', sourceVideo: 'https://cdn.example/a.mp4', duration: '40' }));
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.happy_wan_prime', duration: '45' }));
  assert.throws(() => validateVideoFlags({ model: 'video.wan_3_prime', duration: '40' }));
  assert.throws(() => validateVideoFlags({ model: 'video.happy_wan', duration: '46' }));
  assert.throws(() => validateVideoFlags({ model: 'video.seedance_2_5', duration: '40' }));
});

test('a last frame alone is image-to-video on Happy Wan', () => {
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.happy_wan', endImage: 'https://cdn.example/end.png' }));
  assert.throws(() => validateVideoFlags({ model: 'video.wan_3', endImage: 'https://cdn.example/end.png' }));
});

test('reference audio beside an Edit / Extend source is allowed; alone it still needs a visual', () => {
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.happy_wan_edit', sourceVideo: 'https://cdn.example/a.mp4', refAudio: ['https://cdn.example/v.mp3'] }));
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.happy_wan_prime_extend', sourceVideo: 'https://cdn.example/a.mp4', refAudio: ['https://cdn.example/v.mp3'] }));
  assert.throws(() => validateVideoFlags({ model: 'video.happy_wan', refAudio: ['https://cdn.example/v.mp3'] }));
});

test('an Edit sends its source and the source window', async () => {
  const body = await buildVideoRequest({
    model: 'video.happy_wan_edit',
    sourceVideo: 'https://cdn.example/a.mp4',
    sourceTrimStart: '2',
    sourceTrimDuration: '6',
  }, passthrough);
  assert.equal(body.source_video_url, 'https://cdn.example/a.mp4');
  assert.equal(body.video_trim_start, 2);
  assert.equal(body.video_trim_duration, 6);
});

// Happy Wan Prime 4K / 4K HDR (2026-12-16): -r 4k_hdr goes as given, and
// --hdr sends `hdr: true` beside -r 4k. Both reach the API untouched (it owns
// the tier rules: standard Happy Wan renders a 4K ask at 1080p), on generate
// and cost alike, and `hdr` is absent without the flag so every other quote
// keeps its fingerprint.

test('-r 4k_hdr and --hdr reach the body as given; no --hdr, no hdr key', async () => {
  const hdrRes = await buildVideoRequest({ model: 'video.happy_wan_prime', resolution: '4k_hdr' }, passthrough);
  assert.equal(hdrRes.resolution, '4k_hdr');
  assert.equal('hdr' in hdrRes, false);
  const hdrFlag = await buildVideoRequest({ model: 'video.happy_wan_prime_extend', sourceVideo: 'https://cdn.example/a.mp4', resolution: '4k', hdr: true }, passthrough);
  assert.equal(hdrFlag.resolution, '4k');
  assert.equal(hdrFlag.hdr, true);
  const plain = await buildVideoRequest({ model: 'video.happy_wan_prime', resolution: '4k' }, passthrough);
  assert.equal('hdr' in plain, false);
  // Never refused client-side: the API adapts a 4K / HDR ask on the standard tier.
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.happy_wan', resolution: '4k', hdr: true }));
});

test('generate video and cost video both declare --hdr and parse it to hdr: true', async () => {
  for (const parent of ['generate', 'cost'] as const) {
    const program = new Command().exitOverride();
    registerGenerateCommands(program);
    registerCostCommand(program);
    const video = program.commands.find((c) => c.name() === parent)!.commands.find((c) => c.name() === 'video')!;
    const flag = video.options.find((o) => o.long === '--hdr');
    assert.ok(flag, `${parent} video declares --hdr`);
    assert.match(flag!.description, /video\.happy_wan_prime/);
    assert.match(video.options.find((o) => o.long === '--resolution')!.description, /4k_hdr/);
    let seen: Record<string, unknown> | undefined;
    video.action(async (_prompt: unknown, opts: Record<string, unknown>) => { seen = opts; });
    await program.parseAsync([parent, 'video', 'a lighthouse', '-m', 'video.happy_wan_prime', '-r', '4k', '--hdr'], { from: 'user' });
    assert.equal(seen?.hdr, true, `${parent} video: --hdr parsed`);
    assert.equal(seen?.resolution, '4k');
  }
});
