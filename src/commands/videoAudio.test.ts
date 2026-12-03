import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Command } from 'commander';
import {
  buildVideoSoundtrackBody,
  buildVideoTranslationBody,
  parseGlossaryFile,
  parseGlossaryTerm,
  registerVideoAudioCommands,
  videoAudioOutputs,
} from './videoAudio.js';
import { CliError } from '../errors.js';

// Seed Audio 1.5's two video modes are billed per second of the source. These
// pin the wire shapes so a flag rename cannot silently drop a field, check that
// a typo fails before anything uploads, and drive each command once against a
// stubbed API (no network).

const VIDEO = 'https://cdn.example.test/clip.mp4';

test('soundtrack body: only what was passed is sent, under the API field names', () => {
  assert.deepEqual(buildVideoSoundtrackBody(VIDEO, [], {}), { video_url: VIDEO });
  const clips = ['https://cdn.example.test/a.wav', 'https://cdn.example.test/b.wav'];
  assert.deepEqual(
    buildVideoSoundtrackBody(VIDEO, clips, {
      prompt: 'She says: "We made it."', speed: '1.2', volume: '0.8', pitch: '-3', format: 'wav', sampleRate: '48000',
      title: 'Take 1', team: 'team_1', project: 'proj_1', quote: 'q_1',
    }),
    {
      video_url: VIDEO, prompt: 'She says: "We made it."', audio_urls: clips, speed: 1.2, volume: 0.8, pitch: -3,
      output_format: 'wav', sample_rate: 48000, title: 'Take 1', team_id: 'team_1', project_id: 'proj_1', quote_token: 'q_1',
    }
  );
  // Out-of-range numbers are the API's to clamp; only a non-number is a typo.
  assert.equal(buildVideoSoundtrackBody(VIDEO, [], { speed: '9' }).speed, 9);
  assert.throws(() => buildVideoSoundtrackBody(VIDEO, [], { speed: 'fast' }), CliError);
});

test('translation body: language, glossary terms, subtitles and enhancement', () => {
  assert.deepEqual(buildVideoTranslationBody(VIDEO, {}), { video_url: VIDEO });
  assert.deepEqual(
    buildVideoTranslationBody(
      VIDEO,
      { to: 'Japanese', term: ['Genfire=Genfire', 'a=b=c'], enhance: 'low', format: 'wav', title: 'Dub', team: 'team_1', quote: 'q_1' },
      { glossaries: [{ source: 'Blade', target: 'Blade' }], subtitleUrl: 'https://cdn.example.test/ja.srt' }
    ),
    {
      video_url: VIDEO,
      // Sent as typed: the API reads a name or a bare code as the nearest language.
      target_language: 'Japanese',
      glossaries: [{ source: 'Blade', target: 'Blade' }, { source: 'Genfire', target: 'Genfire' }, { source: 'a', target: 'b=c' }],
      subtitle_url: 'https://cdn.example.test/ja.srt',
      dialogue_enhancement: 'low',
      output_format: 'wav',
      title: 'Dub',
      team_id: 'team_1',
      quote_token: 'q_1',
    }
  );
  assert.equal('project_id' in buildVideoTranslationBody(VIDEO, {}), false);
  assert.throws(() => parseGlossaryTerm('no-separator'), CliError);
  assert.throws(() => parseGlossaryTerm('=target'), CliError);
});

test('glossary file: an array of pairs or an object of source: target', () => {
  assert.deepEqual(parseGlossaryFile('[{"source":"A","target":"B"},{"source":"","target":"x"}]'), [{ source: 'A', target: 'B' }]);
  assert.deepEqual(parseGlossaryFile('{"A":"B","C":"D"}'), [{ source: 'A', target: 'B' }, { source: 'C', target: 'D' }]);
  assert.throws(() => parseGlossaryFile('not json'), CliError);
  assert.throws(() => parseGlossaryFile('"a string"'), CliError);
});

test('outputs: a soundtrack is one audio file, a translation is video + audio + both subtitle files', () => {
  assert.deepEqual(
    videoAudioOutputs({ id: 'run_1', output: { audio_url: 'https://cdn.example.test/out.wav' } }),
    [{ url: 'https://cdn.example.test/out.wav', suggestedName: 'run_1.wav' }]
  );
  const files = videoAudioOutputs({
    id: 'run_2',
    output: {
      video_url: 'https://cdn.example.test/dub.mp4', audio_url: 'https://cdn.example.test/dub.mp3',
      subtitles_url: 'https://cdn.example.test/t', source_subtitles_url: 'https://cdn.example.test/s.srt', target_language: 'ja',
    },
  });
  assert.deepEqual(files.map((f) => f.suggestedName), ['run_2.mp4', 'run_2-audio.mp3', 'run_2-ja.srt', 'run_2-source.srt']);
  assert.deepEqual(videoAudioOutputs({ id: 'run_3', status: 'failed' }), []);
});

test('both command groups register estimate + create', () => {
  const program = new Command();
  registerVideoAudioCommands(program);
  for (const name of ['video-soundtrack', 'video-translation']) {
    const group = program.commands.find((c) => c.name() === name);
    assert.deepEqual(group?.commands.map((c) => c.name()).sort(), ['create', 'estimate'], name);
  }
});

type Captured = { path: string; method: string; body: any; headers: Record<string, string> };

/** Runs the two command groups against a stubbed fetch; returns what was sent. */
async function run(argv: string[]): Promise<Captured[]> {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GENFIRE_API_KEY;
  const originalBase = process.env.GENFIRE_API_BASE_URL;
  const originalWrite = process.stdout.write.bind(process.stdout);
  const calls: Captured[] = [];
  process.env.GENFIRE_API_KEY = 'test-key';
  process.env.GENFIRE_API_BASE_URL = 'https://api.example.test/v1';
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(String(url)).pathname.replace(/^\/v1/, '');
    calls.push({ path, method: String(init.method || 'GET'), body: init.body === undefined ? undefined : JSON.parse(String(init.body)), headers: (init.headers ?? {}) as Record<string, string> });
    const payload = path.endsWith('/estimate-cost')
      ? { object: 'cost_estimate', capability: 'c', credits: 1, unit: 'total', breakdown: {}, quote_token: 'q_1' }
      : { id: 'run_1', object: 'run', status: 'completed', output: { audio_url: 'https://cdn.example.test/out.mp3' } };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const program = new Command();
    program.exitOverride();
    registerVideoAudioCommands(program);
    await program.parseAsync(['node', 'genfire', ...argv]);
  } finally {
    process.stdout.write = originalWrite;
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GENFIRE_API_KEY; else process.env.GENFIRE_API_KEY = originalKey;
    if (originalBase === undefined) delete process.env.GENFIRE_API_BASE_URL; else process.env.GENFIRE_API_BASE_URL = originalBase;
  }
  return calls;
}

test('video-soundtrack: estimate quotes by duration or by the video; create posts once with an Idempotency-Key', async () => {
  const byDuration = await run(['video-soundtrack', 'estimate', '-d', '30']);
  assert.deepEqual(byDuration.map((c) => [c.path, c.body]), [['/audio/video-soundtracks/estimate-cost', { duration_seconds: 30 }]]);
  const byVideo = await run(['video-soundtrack', 'estimate', '--video', VIDEO]);
  assert.deepEqual(byVideo[0].body, { video_url: VIDEO });
  await assert.rejects(run(['video-soundtrack', 'estimate']), CliError);

  const created = await run([
    'video-soundtrack', 'create', VIDEO, 'Rain, and a narrator: "It always starts like this."',
    '--audio-url', 'https://cdn.example.test/a.wav', '--audio-url', 'https://cdn.example.test/b.wav', '--quote', 'q_1', '--no-download',
  ]);
  assert.equal(created.length, 1);
  assert.equal(created[0].path, '/audio/video-soundtracks');
  assert.deepEqual(created[0].body, {
    video_url: VIDEO,
    prompt: 'Rain, and a narrator: "It always starts like this."',
    audio_urls: ['https://cdn.example.test/a.wav', 'https://cdn.example.test/b.wav'],
    quote_token: 'q_1',
  });
  assert.ok(created[0].headers['Idempotency-Key'], 'the submit carries an Idempotency-Key header');
  // A typo stops the command before it sends anything.
  await assert.rejects(run(['video-soundtrack', 'create', VIDEO, '--pitch', 'low', '--no-download']), CliError);
});

test('video-translation: estimate and create hit their own routes', async () => {
  const quoted = await run(['video-translation', 'estimate', '-d', '60']);
  assert.deepEqual(quoted.map((c) => [c.path, c.body]), [['/audio/video-translations/estimate-cost', { duration_seconds: 60 }]]);

  const created = await run(['video-translation', 'create', VIDEO, '--to', 'ja', '--term', 'Genfire=Genfire', '--subtitles', 'https://cdn.example.test/ja.srt', '--no-download']);
  assert.equal(created.length, 1);
  assert.equal(created[0].path, '/audio/video-translations');
  assert.deepEqual(created[0].body, {
    video_url: VIDEO,
    target_language: 'ja',
    glossaries: [{ source: 'Genfire', target: 'Genfire' }],
    subtitle_url: 'https://cdn.example.test/ja.srt',
  });
  assert.ok(created[0].headers['Idempotency-Key']);
});
