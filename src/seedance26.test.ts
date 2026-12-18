import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildVideoRequest, isGenjudoModel, SEEDANCE_26_ALIAS, validateVideoFlags } from './generationRequests.js';

// Seedance 2.6 (video.seedance_2_6): 2.5's successor with the same Genjudo
// request shape, `task` and one-clip defaults. The API hides it until an
// admin launches it; the CLI only has to build 2.5's body for it, never 2.0's.

const passthrough = async (input: string) => (input.startsWith('http') ? input : `https://cdn.example/${input}`);
const inspectClip = (durationSeconds: number, hasAudio: boolean) => async () => ({ durationSeconds, hasAudio });

test('the alias is a Genjudo model (like 2.5 and Flash), and 2.0 never is', () => {
  assert.equal(SEEDANCE_26_ALIAS, 'video.seedance_2_6');
  for (const m of ['video.seedance_2_6', ' Video.Seedance_2_6 ', 'video.seedance_2_5', 'video.seedance_2_5_flash']) {
    assert.equal(isGenjudoModel(m), true, m);
  }
  for (const m of ['video.seedance_2_0', 'video.seedance_2_0_fast', 'video.kling_v4_5', undefined]) {
    assert.equal(isGenjudoModel(m), false, String(m));
  }
});

test('a one-clip Genjudo run gets 2.5\'s defaults, the same body apart from the model', async () => {
  const flags = { refVideo: ['https://cdn.example/dance.mp4'], refImage: ['https://cdn.example/me.jpg'] };
  const ctx = { inspectMedia: inspectClip(7.4, true) };
  const v26 = await buildVideoRequest({ model: SEEDANCE_26_ALIAS, ...flags }, passthrough, ctx);
  const v25 = await buildVideoRequest({ model: 'video.seedance_2_5', ...flags }, passthrough, ctx);
  const { model, ...rest26 } = v26;
  const { model: _v25, ...rest25 } = v25;
  assert.equal(model, SEEDANCE_26_ALIAS);
  assert.deepEqual(rest26, rest25);
  assert.equal(v26.follow_source, true);
  assert.equal(v26.keep_source_audio, true);
});

test('--keep-clip-audio is a Genjudo option on 2.6; --bitrate is not sent', async () => {
  assert.doesNotThrow(() => validateVideoFlags({ model: SEEDANCE_26_ALIAS, refVideo: ['a.mp4'], keepClipAudio: true }));
  assert.throws(() => validateVideoFlags({ model: SEEDANCE_26_ALIAS, keepClipAudio: true }), /pass the clip with --ref-video/);
  const body = await buildVideoRequest({ model: SEEDANCE_26_ALIAS, bitrate: 'high', duration: '5' }, passthrough);
  assert.equal('bitrate_mode' in body, false);
});

test('resolution is passed through for the API to fit (480p adapts to 720p there, never a CLI refusal)', async () => {
  assert.doesNotThrow(() => validateVideoFlags({ model: SEEDANCE_26_ALIAS, resolution: '480p' }));
  const body = await buildVideoRequest({ model: SEEDANCE_26_ALIAS, resolution: '4k' }, passthrough);
  assert.equal(body.resolution, '4k');
});
