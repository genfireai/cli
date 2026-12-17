import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Command } from 'commander';
import {
  buildImageRequest,
  buildVideoRequest,
  happyWanRow,
  isMuseImage2Alias,
  MUSE_IMAGE2_ALIAS,
  MUSE_VIDEO2_ALIAS,
  museVideo2Row,
  validateImageFlags,
  validateVideoFlags,
} from './generationRequests.js';
import { registerGenerateCommands } from './commands/generate.js';

// Meta Muse Video 2 (video.muse_video_2 / _edit / _extend) and Muse Image 2
// (image.muse_image_2), released on fal 2026-12-15. The CLI adapts rather than
// refuses — an end frame or reference audio alone, any resolution, --no-audio
// (sound is always generated, so it is not sent) — and leaves clamping (4-30 s,
// 720p, ratios) to the API. Every id contains `muse`: the video rows never read
// as Muse Image, and Muse Image 2 never as Muse Image 1.

const passthrough = async (input: string) => (input.startsWith('http') ? input : `https://cdn.example/${input}`);

test('museVideo2Row names the three rows and nothing else', () => {
  assert.equal(MUSE_VIDEO2_ALIAS, 'video.muse_video_2');
  assert.equal(museVideo2Row('video.muse_video_2'), 'generate');
  assert.equal(museVideo2Row(' Video.Muse_Video_2_Edit '), 'edit');
  assert.equal(museVideo2Row('video.muse_video_2_extend'), 'extend');
  for (const other of ['image.muse_image', 'image.muse_image_2', 'video.muse_video', 'video.muse_video_3', 'video.happy_wan', undefined]) {
    assert.equal(museVideo2Row(other), null, String(other));
  }
  assert.equal(happyWanRow('video.muse_video_2_edit'), null);
});

test('isMuseImage2Alias names Muse Image 2 only, never Muse Image 1 or the video rows', () => {
  assert.equal(MUSE_IMAGE2_ALIAS, 'image.muse_image_2');
  assert.equal(isMuseImage2Alias('image.muse_image_2'), true);
  assert.equal(isMuseImage2Alias(' Image.Muse_Image_2 '), true);
  for (const other of ['image.muse_image', 'video.muse_video_2', 'image.muse_image_2_edit', undefined]) {
    assert.equal(isMuseImage2Alias(other), false, String(other));
  }
});

test('-d up to 30 passes on every Muse Video 2 row; short lengths are left to the API to hold at 4', async () => {
  for (const model of ['video.muse_video_2', 'video.muse_video_2_edit', 'video.muse_video_2_extend']) {
    assert.doesNotThrow(() => validateVideoFlags({ model, sourceVideo: 'https://cdn.example/a.mp4', duration: '30' }), model);
  }
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.muse_video_2', duration: '2' }));
  const body = await buildVideoRequest({ model: 'video.muse_video_2', duration: '2' }, passthrough);
  assert.equal(body.duration, 2, 'sent as given; the API renders 4');
});

test('sound is always on: --no-audio is not sent on any row', async () => {
  for (const model of ['video.muse_video_2', 'video.muse_video_2_edit', 'video.muse_video_2_extend']) {
    const body = await buildVideoRequest({ model, sourceVideo: 'https://cdn.example/a.mp4', audio: false }, passthrough);
    assert.equal('generate_audio' in body, false, model);
  }
});

test('any resolution reaches the API (it renders and bills 720p), never refused here', async () => {
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.muse_video_2', resolution: '1080p' }));
  const body = await buildVideoRequest({ model: 'video.muse_video_2', resolution: '4k' }, passthrough);
  assert.equal(body.resolution, '4k');
});

test('an end frame alone and reference audio alone are adapted by the API, not refused', async () => {
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.muse_video_2', endImage: 'end.png' }));
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.muse_video_2', refAudio: ['https://cdn.example/v.mp3'] }));
  assert.doesNotThrow(() => validateVideoFlags({ model: 'video.muse_video_2_extend', sourceVideo: 'https://cdn.example/a.mp4', refAudio: ['https://cdn.example/v.mp3'] }));
  const body = await buildVideoRequest({ model: 'video.muse_video_2', endImage: 'end.png', refImage: ['a.png'] }, passthrough);
  assert.equal(body.end_image_url, 'https://cdn.example/end.png');
  assert.deepEqual(body.reference_image_urls, ['https://cdn.example/a.png']);
  // Other models keep their rules.
  assert.throws(() => validateVideoFlags({ model: 'video.wan_3', endImage: 'end.png' }), /--end-image/);
  assert.throws(() => validateVideoFlags({ model: 'video.seedance_2_0', refAudio: ['https://cdn.example/v.mp3'] }), /--ref-audio/);
});

test('an Edit sends its source and reference clips; an Extend its source', async () => {
  const edit = await buildVideoRequest({
    model: 'video.muse_video_2_edit',
    sourceVideo: 'https://cdn.example/a.mp4',
    refVideo: ['https://cdn.example/b.mp4'],
  }, passthrough);
  assert.equal(edit.model, 'video.muse_video_2_edit');
  assert.equal(edit.source_video_url, 'https://cdn.example/a.mp4');
  assert.deepEqual(edit.reference_video_urls, ['https://cdn.example/b.mp4']);
  const extend = await buildVideoRequest({ model: 'video.muse_video_2_extend', sourceVideo: 'https://cdn.example/a.mp4', duration: '8' }, passthrough);
  assert.equal(extend.source_video_url, 'https://cdn.example/a.mp4');
  assert.equal(extend.duration, 8);
});

test('Muse Image 2 takes -n up to 10; other image models keep 4', async () => {
  assert.doesNotThrow(() => validateImageFlags({ model: 'image.muse_image_2', count: '10' }));
  assert.throws(() => validateImageFlags({ model: 'image.muse_image_2', count: '11' }), /--count/);
  assert.throws(() => validateImageFlags({ model: 'image.muse_image', count: '10' }), /--count/);
  const body = await buildImageRequest({ model: 'image.muse_image_2', count: '10', image: ['a.png', 'b.png'] }, passthrough);
  assert.equal(body.model, 'image.muse_image_2');
  assert.equal(body.count, 10);
});

test('help names the Muse rows and Muse Image 2', () => {
  const program = new Command();
  registerGenerateCommands(program);
  const sub = (name: string) => program.commands.find((c) => c.name() === 'generate')!.commands.find((c) => c.name() === name)!;
  const video = sub('video');
  const desc = (flag: string) => video.options.find((o) => o.long === flag)!.description;
  assert.match(desc('--source-video'), /video\.muse_video_2_edit/);
  assert.match(desc('--source-video'), /video\.muse_video_2_extend/);
  assert.match(desc('--ref-image'), /video\.muse_video_2\*/);
  assert.match(desc('--ref-video'), /video\.muse_video_2/);
  assert.match(desc('--ref-audio'), /video\.muse_video_2\*/);
  assert.match(desc('--resolution'), /720p only on video\.muse_video_2/);
  assert.match(desc('--duration'), /4-30 on video\.muse_video_2\*/);
  assert.match(sub('image').options.find((o) => o.long === '--count')!.description, /image\.muse_image_2: 1-10/);
});
