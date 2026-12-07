import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildVideoRequest, happyWanRow, validateVideoFlags } from './generationRequests.js';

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
