import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildVideoRequest, isKling4Alias, isKling45Alias, KLING45_ALIAS, parseMultiPrompt, validateVideoFlags } from './generationRequests.js';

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
