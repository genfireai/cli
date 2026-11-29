import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import {
  BROLL_AI,
  BROLL_POSITIONS,
  CLIP_EXPORT_FORMATS,
  brollSeconds,
  cutawayOp,
  dispositionFileName,
  downloadPlan,
  exportFormat,
  formatMs,
  opsFromFlags,
  optionsFromFlags,
  parseTimeMs,
  rangeFromFlags,
  readSpecs,
  registerClipsCommand,
  sourceFieldsFor,
  timingLine,
  wordMarks,
} from './clips.js';
import { setGlobalFlags } from '../output.js';

// Clips goes straight through publicApiRequest (the pinned SDK has no Clips
// methods), so these drive the real commander wiring against a stubbed fetch
// and pin method, path, headers and body. Nothing reaches the network.

interface Captured { url: string; method: string; body: any; headers: Record<string, string> }

const BASE = 'https://api.example.test/v1';

async function runCli(argv: string[], reply: (c: Captured) => unknown): Promise<{ calls: Captured[]; out: string }> {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GENFIRE_API_KEY;
  const originalBase = process.env.GENFIRE_API_BASE_URL;
  const originalWrite = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  const calls: Captured[] = [];
  let out = '';
  process.env.GENFIRE_API_KEY = 'test-key';
  process.env.GENFIRE_API_BASE_URL = BASE;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const raw = init.body;
    const c: Captured = {
      url: String(url),
      method: String(init.method ?? 'GET'),
      body: typeof raw === 'string' ? JSON.parse(raw) : raw,
      headers: (init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : (init.headers ?? {})) as Record<string, string>,
    };
    calls.push(c);
    const r = reply(c);
    if (r instanceof Response) return r;
    return new Response(JSON.stringify(r), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
  (process.stdout as any).write = (chunk: any, ...rest: any[]) => {
    if (typeof chunk === 'string') { out += chunk; return true; }
    return originalWrite(chunk, ...rest);
  };
  (process.stderr as any).write = (chunk: any, ...rest: any[]) => (typeof chunk === 'string' ? true : originalErr(chunk, ...rest));
  try {
    const program = new Command().exitOverride();
    registerClipsCommand(program, { pollMs: 1 });
    await program.parseAsync(argv, { from: 'user' });
  } finally {
    (process.stdout as any).write = originalWrite;
    (process.stderr as any).write = originalErr;
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GENFIRE_API_KEY;
    else process.env.GENFIRE_API_KEY = originalKey;
    if (originalBase === undefined) delete process.env.GENFIRE_API_BASE_URL;
    else process.env.GENFIRE_API_BASE_URL = originalBase;
  }
  return { calls, out };
}

function clip(over: Record<string, unknown> = {}) {
  return {
    id: 'cl_1', project_id: 'cp_1', rank: 1, percentile: 0.9, status: 'draft_ready',
    spec: { title: 'He turned down $40M', segments: [{ start_ms: 1_862_400, end_ms: 1_903_800 }], hook: { text: 'He said no to $40M' } },
    transcript: 'So the board offers me forty million…', duration_ms: 41_400,
    draft: { url: 'https://cdn.example.test/d1.mp4', thumbnail_url: null, width: 540, height: 960, duration_ms: 41_400 },
    final: null, approved: null, rev: 1, error: null,
    ...over,
  };
}

function project(over: Record<string, unknown> = {}) {
  return {
    id: 'cp_1', source_id: 'cs_1', title: 'Founder podcast #12', brain: 'genfire', status: 'ready', stage: 'done',
    progress: { pct: 100, message: 'Done' }, counts: { clips: 1, drafts: 1, finals: 0 },
    credits: { engine: 46, brain: 135, renders: 0 }, clips: [clip()], app_url: 'https://genfire.ai/dashboard/clips/cp_1', error: null,
    ...over,
  };
}

const quote = { minutes: 46, engine: 46, brain: 138, total: 184, prices: { engine_minute: 1, brain_minute: 3, render_1080: 2, render_4k: 6, engine_minimum: 5 } };

test('times parse the way people type them', () => {
  assert.equal(parseTimeMs('1:02'), 62_000);
  assert.equal(parseTimeMs('01:02:03.4'), 3_723_400);
  assert.equal(parseTimeMs('95s'), 95_000);
  assert.equal(parseTimeMs('95.5'), 95_500);
  assert.equal(parseTimeMs('95000ms'), 95_000);
  assert.throws(() => parseTimeMs('soon'), (e: any) => e.code === 'invalid_argument');
  assert.equal(formatMs(1_862_400), '31:02.4');
  assert.equal(formatMs(3_723_400), '1:02:03.4');
});

test('a value maps to its source field: run, upload, link, source id', () => {
  assert.deepEqual(sourceFieldsFor('https://youtu.be/abc'), { url: 'https://youtu.be/abc' });
  assert.deepEqual(sourceFieldsFor('https://storage.googleapis.com/b/x.mp4?X-Goog-Signature=1'), { asset_url: 'https://storage.googleapis.com/b/x.mp4?X-Goog-Signature=1' });
  assert.deepEqual(sourceFieldsFor('run_0a1b2c3d4e5f60718293a4b5c6d7e8f9'), { run_id: 'run_0a1b2c3d4e5f60718293a4b5c6d7e8f9' });
  assert.deepEqual(sourceFieldsFor('cs_1'), { source_id: 'cs_1' });
  assert.throws(() => sourceFieldsFor('cs_1', false), (e: any) => e.code === 'invalid_media_input');
});

test('create: link + flags → one POST with snake_case options and an Idempotency-Key', async () => {
  const { calls, out } = await runCli([
    'clips', 'create', 'https://www.youtube.com/watch?v=abc', '-n', '8', '--length', 'short', '--layout', 'facecam-gameplay',
    '--captions', 'karaoke', '--caption-position', 'middle', '--no-hook', '--keep-fillers', '--platform', 'youtube-shorts',
    '--from', '1:00', '--to', '30:00', '--rights', '--key', 'k-1',
  ], () => project({ status: 'waiting_source', clips: [] }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${BASE}/clips/projects`);
  assert.equal(calls[0].headers['Idempotency-Key'], 'k-1');
  assert.deepEqual(calls[0].body, {
    url: 'https://www.youtube.com/watch?v=abc',
    brain: 'genfire',
    options: {
      count: 8, length: 'short', layout: 'facecam_gameplay', captions: { preset: 'karaoke', position: 'middle' },
      hook_overlay: false, remove_fillers: false, platform: 'youtube_shorts',
    },
    // --from/--to = "Process only part": top-level, so only that part is processed and billed.
    range: { start_ms: 60_000, end_ms: 1_800_000 },
    rights_confirmed: true,
    idempotency_key: 'k-1',
  });
  assert.match(out, /Follow it: genfire clips project cp_1 --wait/);
});

test('create --agent from a local file uploads it first; --wait follows the project', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clips-cli-'));
  const file = join(dir, 'episode.mp4');
  writeFileSync(file, 'not really a video');
  let polls = 0;
  const { calls, out } = await runCli(['clips', 'create', file, '--agent', '--wait'], (c) => {
    if (c.url.endsWith('/uploads')) return { object: 'upload', upload_url: 'https://storage.example.test/put', asset_url: 'https://cdn.example.test/episode.mp4', content_type: 'video/mp4', expires_in_seconds: 900 };
    if (c.method === 'PUT') return {};
    if (c.method === 'POST') return project({ brain: 'agent', status: 'waiting_source', clips: [] });
    polls += 1;
    return project({ brain: 'agent', status: polls < 2 ? 'waiting_source' : 'awaiting_specs', clips: [] });
  });
  assert.deepEqual(calls.slice(0, 3).map((c) => `${c.method} ${c.url}`), [`POST ${BASE}/uploads`, 'PUT https://storage.example.test/put', `POST ${BASE}/clips/projects`]);
  assert.deepEqual({ ...calls[2].body, idempotency_key: undefined }, { asset_url: 'https://cdn.example.test/episode.mp4', brain: 'agent', idempotency_key: undefined });
  assert.match(calls[2].headers['Idempotency-Key'], /^cli_clips_/);
  assert.equal(calls[2].body.idempotency_key, calls[2].headers['Idempotency-Key']);
  assert.ok(calls.slice(3).every((c) => c.method === 'GET' && c.url === `${BASE}/clips/projects/cp_1`));
  assert.match(out, /Waiting for your Clip Specs: genfire clips read cs_1 --page 1/);
});

test('--from/--to: either alone works (to the end / from the start); quote and ingest send the part', async () => {
  assert.equal(rangeFromFlags({}), undefined);
  assert.deepEqual(rangeFromFlags({ from: '1:00:00' }), { start_ms: 3_600_000 });
  assert.deepEqual(rangeFromFlags({ to: '90' }), { end_ms: 90_000 });
  assert.deepEqual(rangeFromFlags({ from: '3600s', to: '2:30:00' }), { start_ms: 3_600_000, end_ms: 9_000_000 });
  assert.throws(() => rangeFromFlags({ from: 'soon' }), (e: any) => e.code === 'invalid_argument');
  const q = await runCli(['clips', 'quote', '--from', '1:00:00', '--to', '2:30:00'], () => quote);
  assert.deepEqual(q.calls[0].body, { brain: 'genfire', range: { start_ms: 3_600_000, end_ms: 9_000_000 } });
  const q2 = await runCli(['clips', 'quote', '--duration', '3:00:00', '--from', '1:00:00'], () => quote);
  assert.deepEqual(q2.calls[0].body, { brain: 'genfire', duration_ms: 10_800_000, range: { start_ms: 3_600_000 } });
  const ing = await runCli(['clips', 'ingest', 'https://vimeo.com/1', '--from', '10:00'], () => ({ id: 'cs_1', status: 'queued', title: '', duration_ms: null, progress: { pct: 0, message: 'Queued' } }));
  assert.deepEqual(ing.calls[0].body, { url: 'https://vimeo.com/1', range: { start_ms: 600_000 } });
  const src = await runCli(['clips', 'source', 'cs_1'], () => ({ id: 'cs_1', status: 'ready', title: 'Ep 12', duration_ms: 1_800_000, range: { start_ms: 3_600_000, end_ms: 5_400_000 }, progress: { pct: 100, message: '' } }));
  assert.match(src.out, /part\s+1:00:00[^\n]*1:30:00/);
});

test('quote, ingest, source, search and projects hit the right routes', async () => {
  const q = await runCli(['clips', 'quote', '--duration', '45:30', '--agent'], () => quote);
  assert.deepEqual(q.calls[0].body, { brain: 'agent', duration_ms: 2_730_000 });
  assert.match(q.out, /184 credits/);
  const ing = await runCli(['clips', 'ingest', 'https://vimeo.com/1', '--language', 'EN'], () => ({ id: 'cs_1', status: 'queued', title: '', duration_ms: null, progress: { pct: 0, message: 'Queued' } }));
  assert.equal(ing.calls[0].url, `${BASE}/clips/sources`);
  assert.deepEqual(ing.calls[0].body, { url: 'https://vimeo.com/1', language: 'en' });
  assert.ok(ing.calls[0].headers['Idempotency-Key']);
  const src = await runCli(['clips', 'source', 'cs_1'], () => ({ id: 'cs_1', status: 'ready', title: 'Ep 12', duration_ms: 2_730_000, progress: { pct: 100, message: '' }, stats: { words: 7000, speakers: 2, shots: 300, pages: 4, speech_wpm: 160 }, engine_credits: 46 }));
  assert.equal(src.calls[0].url, `${BASE}/clips/sources/cs_1`);
  assert.match(src.out, /4 pages/);
  const s = await runCli(['clips', 'search', 'cs_1', 'forty', 'million', '--limit', '5'], () => ({ hits: [{ word_index: 812, start_ms: 1_862_400, end_ms: 1_864_000, speaker: 'A', line: 'the board offers me forty million' }] }));
  assert.equal(s.calls[0].url, `${BASE}/clips/sources/cs_1/search?q=forty%20million&limit=5`);
  assert.match(s.out, /31:02\.4/);
  const list = await runCli(['clips', 'projects', '--limit', '5'], () => ({ projects: [project()], next_cursor: 'c2' }));
  assert.equal(list.calls[0].url, `${BASE}/clips/projects?limit=5`);
  assert.match(list.out, /--cursor c2/);
});

test('read prints the page verbatim; --all reads every page in order', async () => {
  const page = (n: number) => ({ source_id: 'cs_1', page: n, pages: 3, start_ms: (n - 1) * 900_000, end_ms: n * 900_000, first_word: 0, last_word: 1, text: `[00:${String((n - 1) * 15).padStart(2, '0')}:00.0 A] page ${n} words ‹w${n}›` });
  const one = await runCli(['clips', 'read', 'cs_1', '--page', '2'], () => page(2));
  assert.equal(one.calls[0].url, `${BASE}/clips/sources/cs_1/text?page=2`);
  assert.ok(one.out.includes(page(2).text));
  assert.match(one.out, /Next: genfire clips read cs_1 --page 3/);
  const all = await runCli(['clips', 'read', 'cs_1', '--all'], (c) => page(Number(new URL(c.url).searchParams.get('page'))));
  assert.deepEqual(all.calls.map((c) => new URL(c.url).searchParams.get('page')), ['1', '2', '3']);
  assert.ok(all.out.indexOf('page 1 words') < all.out.indexOf('page 3 words'));
});

test('frames: --at times become at_ms; a window becomes start/end/count', async () => {
  const f = await runCli(['clips', 'frames', 'cs_1', '--at', '1:02, 5:30.5'], () => ({ frames: [{ at_ms: 62_000, url: 'https://cdn.example.test/f1.jpg' }] }));
  assert.equal(f.calls[0].url, `${BASE}/clips/sources/cs_1/frames?at_ms=62000,330500`);
  const w = await runCli(['clips', 'frames', 'cs_1', '--from', '10:00', '--to', '10:30', '--count', '3'], () => ({ frames: [] }));
  assert.equal(w.calls[0].url, `${BASE}/clips/sources/cs_1/frames?start_ms=600000&end_ms=630000&count=3`);
});

test('specs: a file of 60 goes in two batches; rejected indexes stay relative to the file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clips-cli-'));
  const file = join(dir, 'specs.json');
  const spec = (i: number) => ({ title: `Clip ${i}`, segments: [{ start_ms: i * 60_000, end_ms: i * 60_000 + 30_000 }], hook: null });
  writeFileSync(file, JSON.stringify({ specs: Array.from({ length: 60 }, (_, i) => spec(i)) }));
  const { calls, out } = await runCli(['clips', 'specs', 'cp_1', '--file', file], (c) => ({
    clips: c.body.specs.slice(1).map((_: unknown, i: number) => clip({ id: `cl_${i}` })),
    rejected: [{ index: 0, errors: [{ code: 'too_short', message: 'Under 5 s after cleanup' }] }],
    warnings: [],
  }));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `${BASE}/clips/projects/cp_1/specs`);
  assert.equal(calls[0].body.specs.length, 50);
  assert.equal(calls[1].body.specs.length, 10);
  assert.deepEqual(calls[0].body.specs[0], spec(0), 'specs go verbatim (hook: null survives)');
  assert.notEqual(calls[0].headers['Idempotency-Key'], calls[1].headers['Idempotency-Key']);
  assert.match(out, /58 accepted/);
  assert.match(out, /#0 /);
  assert.match(out, /#50 /);
  await assert.rejects(readSpecs(join(dir, 'missing.json')), (e: any) => e.code === 'invalid_argument');
});

test('edit: --ops then the shortcut flags, in order', async () => {
  assert.deepEqual(await opsFromFlags({ ops: '[{"op":"set_title","title":"T"}]', nudgeEnd: '-400', hook: false, layout: 'split', coldOpen: true, keepFillers: true }), [
    { op: 'set_title', title: 'T' },
    { op: 'nudge', edge: 'end', delta_ms: -400 },
    { op: 'set_hook', text: null },
    { op: 'set_layout', template: 'split' },
    { op: 'cold_open', enabled: true },
    { op: 'remove_fillers', enabled: false },
  ]);
  assert.deepEqual(await opsFromFlags({ trim: '31:02.4-31:44' }), [{ op: 'trim', start_ms: 1_862_400, end_ms: 1_904_000 }]);
  const { calls } = await runCli(['clips', 'edit', 'cp_1', 'cl_1', '--hook', 'He walked away from $40M', '--captions', 'neon'], () => ({ ...clip({ rev: 2 }), warnings: [] }));
  assert.equal(calls[0].url, `${BASE}/clips/projects/cp_1/clips/cl_1/edit`);
  assert.deepEqual(calls[0].body, { ops: [{ op: 'set_hook', text: 'He walked away from $40M' }, { op: 'set_captions', preset: 'neon' }] });
  await assert.rejects(runCli(['clips', 'edit', 'cp_1', 'cl_1'], () => ({})), (e: any) => e.code === 'invalid_argument');
});

test('render: without --yes it prices from the live quote and starts nothing; --yes posts once', async () => {
  const p = project({ clips: [clip(), clip({ id: 'cl_2', rank: 2, final: { url: 'https://cdn.example.test/f2.mp4', quality: '4k' }, status: 'final_ready' })] });
  const dry = await runCli(['clips', 'render', 'cp_1', 'cl_1', 'cl_2', '--quality', '4k'], (c) => (c.url.endsWith('/quote') ? quote : p));
  assert.deepEqual(dry.calls.map((c) => `${c.method} ${c.url}`), [`GET ${BASE}/clips/projects/cp_1`, `POST ${BASE}/clips/quote`]);
  assert.deepEqual(dry.calls[1].body, { source_id: 'cs_1', brain: 'agent' });
  assert.match(dry.out, /1 clip × 6 = 6 credits/, 'the clip already delivered at 4K is not charged again');
  assert.match(dry.out, /Nothing started/);
  const go = await runCli(['clips', 'render', 'cp_1', '--all', '--yes', '--key', 'r-1'], () => p);
  assert.equal(go.calls[1].method, 'POST');
  assert.equal(go.calls[1].url, `${BASE}/clips/projects/cp_1/render`);
  assert.deepEqual(go.calls[1].body, { clip_ids: ['cl_1', 'cl_2'], quality: '1080p' });
  assert.equal(go.calls[1].headers['Idempotency-Key'], 'r-1');
});

test('download: finals where rendered, else drafts, named by rank and title', async () => {
  const p = project({ clips: [clip(), clip({ id: 'cl_2', rank: 2, spec: { title: 'Why pricing is a story', segments: [] }, final: { url: 'https://cdn.example.test/f2.mp4', quality: '1080p' } })] });
  assert.deepEqual(downloadPlan(p as any, { which: 'auto' }).map((x) => [x.file, x.kind]), [['01-he-turned-down-40m-draft.mp4', 'draft'], ['02-why-pricing-is-a-story.mp4', 'final']]);
  assert.deepEqual(downloadPlan(p as any, { which: 'finals' }).map((x) => x.clip), ['cl_2']);
  const dir = mkdtempSync(join(tmpdir(), 'clips-cli-'));
  const { calls } = await runCli(['clips', 'download', 'cp_1', '-o', dir], (c) => (c.url.endsWith('.mp4') ? new Response(`bytes of ${c.url}`, { status: 200 }) : p));
  assert.deepEqual(calls.map((c) => c.url), [`${BASE}/clips/projects/cp_1`, 'https://cdn.example.test/d1.mp4', 'https://cdn.example.test/f2.mp4']);
  assert.ok(existsSync(join(dir, '02-why-pricing-is-a-story.mp4')));
  assert.equal(readFileSync(join(dir, '01-he-turned-down-40m-draft.mp4'), 'utf8'), 'bytes of https://cdn.example.test/d1.mp4');
});

test('flags with fixed vocabularies refuse a typo before any request', async () => {
  assert.throws(() => optionsFromFlags({ length: 'medium' }), (e: any) => e.code === 'invalid_argument');
  assert.equal(optionsFromFlags({ from: '1:00', to: '2:00' }), undefined, 'the part is never options.range');
  assert.equal(optionsFromFlags({}), undefined);
  assert.deepEqual(optionsFromFlags({ captions: false, aspect: '16x9' }), { aspect: '16:9', captions: { enabled: false } });
});

test('create: --zoom/--emoji/--progress-bar/--sfx become options.polish', async () => {
  assert.deepEqual(optionsFromFlags({ zoom: 'cuts', emoji: true, progressBar: true, sfx: true }), { polish: { zoom: 'cuts', emoji: true, progress_bar: true, sfx: true } });
  assert.throws(() => optionsFromFlags({ zoom: 'wild' }), (e: any) => e.code === 'invalid_argument');
  const { calls } = await runCli(['clips', 'create', 'cs_1', '--agent', '--zoom', 'off', '--progress-bar', '-n', '40'], () => project({ status: 'awaiting_specs', clips: [] }));
  assert.deepEqual(calls[0].body.options, { count: 40, polish: { zoom: 'off', progress_bar: true } });
});

test('edit: cut / restore / polish / beat / fix shortcuts become the new wire ops, after the older ones', async () => {
  assert.deepEqual(await opsFromFlags({
    nudgeEnd: '-400', cut: ['31:05.2-31:06.0', '1866500ms-1867000ms'], restore: true, zoom: 'off', emoji: false,
    beat: ['31:04.2=🔥', '31:10'], unbeat: ['31:20'], fix: ['31:04.2=Genfire', '31:07='], unfix: ['31:09'],
  }), [
    { op: 'nudge', edge: 'end', delta_ms: -400 },
    { op: 'cut', start_ms: 1_865_200, end_ms: 1_866_000 },
    { op: 'cut', start_ms: 1_866_500, end_ms: 1_867_000 },
    { op: 'restore' },
    { op: 'set_polish', zoom: 'off', emoji: false },
    { op: 'set_beat', at_ms: 1_864_200, zoom: true, emoji: '🔥' },
    { op: 'set_beat', at_ms: 1_870_000, zoom: true },
    { op: 'set_beat', at_ms: 1_880_000, zoom: false, emoji: null },
    { op: 'fix_words', fixes: [{ at_ms: 1_864_200, w: 'Genfire' }, { at_ms: 1_867_000, w: '' }, { at_ms: 1_869_000, w: null }] },
  ]);
  assert.deepEqual(await opsFromFlags({ restore: '31:05.5' }), [{ op: 'restore', start_ms: 1_865_500, end_ms: 1_865_500 }]);
  assert.deepEqual(await opsFromFlags({ restore: '31:05-31:07' }), [{ op: 'restore', start_ms: 1_865_000, end_ms: 1_867_000 }]);
  await assert.rejects(opsFromFlags({ fix: ['31:04.2'] }), (e: any) => e.code === 'invalid_argument');
  const { calls } = await runCli(['clips', 'edit', 'cp_1', 'cl_1', '--cut', '31:05.2-31:06', '--restore', '--no-sfx', '--beat', '31:04.2=💰'], () => ({ ...clip({ rev: 3 }), warnings: [] }));
  assert.deepEqual(calls[0].body, { ops: [
    { op: 'cut', start_ms: 1_865_200, end_ms: 1_866_000 },
    { op: 'restore' },
    { op: 'set_polish', sfx: false },
    { op: 'set_beat', at_ms: 1_864_200, zoom: true, emoji: '💰' },
  ] });
});

test('export: prints the file to stdout, or saves it; aliases map like the backend', async () => {
  assert.deepEqual([...CLIP_EXPORT_FORMATS], ['srt', 'vtt', 'fcpxml', 'premiere_xml']);
  for (const [given, want] of [['srt', 'srt'], ['WebVTT', 'vtt'], ['premiere', 'premiere_xml'], ['resolve', 'premiere_xml'], ['davinci', 'premiere_xml'], ['xml', 'premiere_xml'], ['finalcut', 'fcpxml'], ['fcpx', 'fcpxml'], ['edl', 'srt']] as const) {
    assert.equal(exportFormat(given), want, given);
  }
  assert.equal(dispositionFileName('attachment; filename="01-he-turned-down-40m.srt"'), '01-he-turned-down-40m.srt');
  assert.equal(dispositionFileName("attachment; filename*=UTF-8''01-caf%C3%A9.xml"), '01-café.xml');
  assert.equal(dispositionFileName(null), null);
  const srt = '1\n00:00:00,000 --> 00:00:02,100\nThe board offered me\n';
  const reply = (c: Captured) => new Response(c.url.includes('format=premiere_xml') ? '<xmeml version="5"/>' : srt, {
    status: 200,
    headers: { 'Content-Type': 'application/x-subrip; charset=utf-8', 'Content-Disposition': `attachment; filename="01-he-turned-down-40m.${c.url.includes('premiere_xml') ? 'xml' : 'srt'}"` },
  });
  const printed = await runCli(['clips', 'export', 'cp_1', 'cl_1'], reply);
  assert.equal(printed.calls[0].method, 'GET');
  assert.equal(printed.calls[0].url, `${BASE}/clips/projects/cp_1/clips/cl_1/export?format=srt`);
  assert.equal(printed.calls[0].headers.Authorization, 'Bearer test-key');
  assert.equal(printed.out, srt, 'stdout is the file, verbatim (pipe it)');
  const dir = mkdtempSync(join(tmpdir(), 'clips-cli-'));
  const toDir = await runCli(['clips', 'export', 'cp_1', 'cl_1', '--format', 'davinci', '-o', `${dir}/`], reply);
  assert.equal(toDir.calls[0].url, `${BASE}/clips/projects/cp_1/clips/cl_1/export?format=premiere_xml`);
  assert.equal(readFileSync(join(dir, '01-he-turned-down-40m.xml'), 'utf8'), '<xmeml version="5"/>');
  assert.match(toDir.out, /relink/);
  const file = join(dir, 'mine.srt');
  await runCli(['clips', 'export', 'cp_1', 'cl_1', '-o', file], reply);
  assert.equal(readFileSync(file, 'utf8'), srt);
  await assert.rejects(
    runCli(['clips', 'export', 'cp_1', 'cl_9'], () => new Response(JSON.stringify({ code: 'clip_not_found', detail: 'No such clip.' }), { status: 404, headers: { 'Content-Type': 'application/problem+json' } })),
    (e: any) => e.code === 'clip_not_found' && /No such clip/.test(e.message),
  );
});

test('project: the timing line shows the milestones the API sent', async () => {
  assert.equal(timingLine({ source_ready_s: 42, picks_s: 95, first_draft_s: 172, all_drafts_s: 260 }), 'source ready 42 s · picks 1:35 · first draft 2:52 · all drafts 4:20');
  assert.equal(timingLine({ first_draft_s: 30 }), 'first draft 30 s');
  assert.equal(timingLine(undefined), '');
  const { out } = await runCli(['clips', 'project', 'cp_1'], () => project({ timing: { source_ready_s: 42, first_draft_s: 172 } }));
  assert.match(out, /timing\s+source ready 42 s · first draft 2:52/);
});

const WORDS = {
  rev: 4,
  words: [
    { i: 0, w: 'The', s: 1_864_000, e: 1_864_150, spk: 'A', cut: null },
    { i: 1, w: 'um', s: 1_864_150, e: 1_864_400, spk: 'A', cut: 'cleanup' },
    { i: 2, w: 'Genfrie', s: 1_864_400, e: 1_864_900, spk: 'A', cut: null, fixed: 'Genfire' },
    { i: 3, w: 'like', s: 1_864_900, e: 1_865_100, spk: 'A', cut: 'user' },
    { i: 4, w: 'uh', s: 1_865_100, e: 1_865_300, spk: 'B', cut: null, fixed: '' },
  ],
  cuts: [{ start_ms: 1_864_900, end_ms: 1_865_100 }],
};

test('words: a table of the clip\'s words with SOURCE times, speaker and cut / fix marks; --from/--to window it', async () => {
  assert.equal(wordMarks(WORDS.words[1] as any), 'cleanup');
  assert.equal(wordMarks(WORDS.words[2] as any), '→ Genfire');
  assert.equal(wordMarks(WORDS.words[3] as any), 'cut');
  assert.equal(wordMarks(WORDS.words[4] as any), 'hidden');
  const { calls, out } = await runCli(['clips', 'words', 'cp_1', 'cl_1'], () => WORDS);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, `${BASE}/clips/projects/cp_1/clips/cl_1/words`);
  assert.match(out, /rev 4 · 5 words · 1 cut: 31:04\.9–31:05\.1/);
  assert.match(out, /31:04\.4\s+1864400-1864900\s+A\s+Genfrie\s+→ Genfire/);
  assert.match(out, /--if-rev 4/);
  const win = await runCli(['clips', 'words', 'cp_1', 'cl_1', '--from', '31:04.4', '--to', '31:05.0'], () => WORDS);
  assert.doesNotMatch(win.out, /\bThe\b/);
  assert.match(win.out, /Genfrie[\s\S]*like/);
  assert.doesNotMatch(win.out, /\buh\b/);
  setGlobalFlags({ json: true });
  try {
    const json = await runCli(['clips', 'words', 'cp_1', 'cl_1'], () => WORDS);
    assert.deepEqual(JSON.parse(json.out), WORDS, '--json is the API answer');
  } finally {
    setGlobalFlags({});
  }
});

test('edit: --if-rev sends if_rev; without it the body has none', async () => {
  const withRev = await runCli(['clips', 'edit', 'cp_1', 'cl_1', '--cut', '31:04.9-31:05.1', '--if-rev', '4'], () => ({ ...clip({ rev: 5 }), warnings: [] }));
  assert.deepEqual(withRev.calls[0].body, { ops: [{ op: 'cut', start_ms: 1_864_900, end_ms: 1_865_100 }], if_rev: 4 });
  const without = await runCli(['clips', 'edit', 'cp_1', 'cl_1', '--restore'], () => ({ ...clip({ rev: 5 }), warnings: [] }));
  assert.deepEqual(without.calls[0].body, { ops: [{ op: 'restore' }] });
});

const BROLL = {
  id: 'cs_br1', status: 'ready', title: 'GTA driving', kind: 'url', duration_ms: 600_000, width: 1920, height: 1080,
  thumbnail_url: 'https://cdn.example.test/t.jpg', preview_url: 'https://cdn.example.test/p.mp4', progress: { pct: 100, message: 'Ready' },
  ai: null, error: null, created_at: '2026-11-28T12:00:00.000Z',
};

test('broll: list, add (link or local file), get --wait and rm hit the B-roll routes', async () => {
  assert.deepEqual([...BROLL_POSITIONS], ['bottom', 'top']);
  const list = await runCli(['clips', 'broll', 'list', '--limit', '5'], () => ({ broll: [BROLL], next_cursor: 'c2' }));
  assert.equal(list.calls[0].method, 'GET');
  assert.equal(list.calls[0].url, `${BASE}/clips/broll?limit=5`);
  assert.match(list.out, /cs_br1\s+ready\s+url\s+10:00\.0\s+GTA driving/);
  assert.match(list.out, /--cursor c2/);
  const add = await runCli(['clips', 'broll', 'add', 'https://www.youtube.com/watch?v=gta', '--title', 'GTA driving', '--rights'], () => ({ ...BROLL, status: 'queued' }));
  assert.equal(add.calls[0].method, 'POST');
  assert.equal(add.calls[0].url, `${BASE}/clips/broll`);
  assert.deepEqual(add.calls[0].body, { url: 'https://www.youtube.com/watch?v=gta', title: 'GTA driving', rights_confirmed: true });
  assert.match(add.out, /Follow it: genfire clips broll get cs_br1 --wait/);
  const dir = mkdtempSync(join(tmpdir(), 'clips-cli-'));
  const file = join(dir, 'gameplay.mp4');
  writeFileSync(file, 'not really a video');
  const local = await runCli(['clips', 'broll', 'add', file], (c) => {
    if (c.url.endsWith('/uploads')) return { object: 'upload', upload_url: 'https://storage.example.test/put', asset_url: 'https://cdn.example.test/gameplay.mp4', content_type: 'video/mp4', expires_in_seconds: 900 };
    if (c.method === 'PUT') return {};
    return { ...BROLL, kind: 'upload', status: 'queued' };
  });
  assert.deepEqual(local.calls.map((c) => `${c.method} ${c.url}`), [`POST ${BASE}/uploads`, 'PUT https://storage.example.test/put', `POST ${BASE}/clips/broll`]);
  assert.deepEqual(local.calls[2].body, { asset_url: 'https://cdn.example.test/gameplay.mp4' });
  await assert.rejects(runCli(['clips', 'broll', 'add', 'cs_1'], () => ({})), (e: any) => e.code === 'invalid_media_input');
  let polls = 0;
  const got = await runCli(['clips', 'broll', 'get', 'cs_br1', '--wait'], () => { polls += 1; return polls < 3 ? { ...BROLL, status: 'ingesting', progress: { pct: 50, message: 'Preparing' } } : BROLL; });
  assert.equal(got.calls.length, 3);
  assert.ok(got.calls.every((c) => c.method === 'GET' && c.url === `${BASE}/clips/broll/cs_br1`));
  assert.match(got.out, /--backdrop cs_br1/);
  const rm = await runCli(['clips', 'broll', 'rm', 'cs_br1'], () => ({ ok: true }));
  assert.equal(rm.calls[0].method, 'DELETE');
  assert.equal(rm.calls[0].url, `${BASE}/clips/broll/cs_br1`);
  assert.match(rm.out, /Deleted B-roll cs_br1/);
  const del = await runCli(['clips', 'broll', 'delete', 'cs_br1'], () => ({ ok: true }));
  assert.equal(del.calls[0].method, 'DELETE');
});

test('delete-source: DELETE /clips/sources/{id}; says clips stay; rm-source is the same; a bad id never leaves', async () => {
  const removed = { id: 'cs_1', status: 'removed', title: 'Talk', duration_ms: 600_000, progress: { pct: 100, message: 'Removed' }, stats: null, removed_at: '2026-11-29T00:00:00.000Z', removed_reason: 'user', keep_until: null };
  const del = await runCli(['clips', 'delete-source', 'cs_1'], () => removed);
  assert.deepEqual(del.calls.map((c) => `${c.method} ${c.url}`), [`DELETE ${BASE}/clips/sources/cs_1`]);
  assert.match(del.out, /Deleted the video files of cs_1/);
  assert.match(del.out, /Clips and exports stay/);
  const rm = await runCli(['clips', 'rm-source', 'cs_1'], () => removed);
  assert.equal(rm.calls[0].method, 'DELETE');
  await assert.rejects(runCli(['clips', 'delete-source', '../x'], () => removed));
  const kept = await runCli(['clips', 'source', 'cs_1'], () => ({ ...removed, status: 'ready', removed_at: null, removed_reason: null, keep_until: '2026-12-29T00:00:00.000Z' }));
  assert.match(kept.out, /until 2026-12-29/);
});

test('broll generate: without --yes it quotes (quote_only) and starts nothing; --yes posts once under a key', async () => {
  assert.equal(brollSeconds(undefined), undefined);
  assert.equal(brollSeconds('7'), 7);
  assert.equal(brollSeconds('10s'), 10);
  for (const bad of ['4', '11', '6.5', 'long']) assert.throws(() => brollSeconds(bad), (e: any) => e.code === 'invalid_argument', bad);
  assert.deepEqual([BROLL_AI.minSeconds, BROLL_AI.maxSeconds, BROLL_AI.defaultSeconds], [5, 10, 5]);
  const dry = await runCli(['clips', 'broll', 'generate', 'kinetic', 'sand', 'being', 'sliced', '--seconds', '6'], () => ({ credits: 23, model: 'minimax_h3_max_turbo', broll: null }));
  assert.equal(dry.calls.length, 1);
  assert.equal(dry.calls[0].url, `${BASE}/clips/broll/generate`);
  assert.deepEqual(dry.calls[0].body, { prompt: 'kinetic sand being sliced', duration_s: 6, quote_only: true });
  assert.equal(dry.calls[0].headers['Idempotency-Key'], undefined, 'a quote rides no key');
  assert.match(dry.out, /23 credits/);
  assert.match(dry.out, /6 s AI B-roll/);
  assert.match(dry.out, /Nothing started/);
  assert.match(dry.out, /--seconds 6 --yes/);
  const go = await runCli(['clips', 'broll', 'generate', 'rain on a window', '--yes', '--key', 'g-1'], () => ({
    credits: 19, model: 'minimax_h3_max_turbo', broll: { ...BROLL, id: 'cs_ai1', kind: 'ai', status: 'queued', ai: { model: 'minimax_h3_max_turbo', prompt: 'rain on a window', seconds: 5, run_id: 'run_x' } },
  }));
  assert.equal(go.calls.length, 1);
  assert.deepEqual(go.calls[0].body, { prompt: 'rain on a window' });
  assert.equal(go.calls[0].headers['Idempotency-Key'], 'g-1');
  assert.match(go.out, /19 credits/);
  assert.match(go.out, /genfire clips broll get cs_ai1 --wait/);
  const auto = await runCli(['clips', 'broll', 'generate', 'rain', '--yes'], () => ({ credits: 19, broll: null }));
  assert.match(auto.calls[0].headers['Idempotency-Key'], /^cli_clips_/);
});

test('broll placement: create --backdrop → options.backdrop; edit --backdrop / --no-backdrop / --cutaway / --uncutaway → the wire ops', async () => {
  assert.deepEqual(optionsFromFlags({ backdrop: 'cs_br1', backdropPosition: 'top' }), { backdrop: { broll_id: 'cs_br1', position: 'top' } });
  assert.deepEqual(optionsFromFlags({ backdrop: 'cs_br1' }), { backdrop: { broll_id: 'cs_br1' } });
  assert.throws(() => optionsFromFlags({ backdropPosition: 'top' }), (e: any) => e.code === 'invalid_argument');
  assert.throws(() => optionsFromFlags({ backdrop: 'cs_br1', backdropPosition: 'left' }), (e: any) => e.code === 'invalid_argument');
  assert.deepEqual(cutawayOp('31:05-31:08=cs_br1'), { op: 'set_cutaway', at_ms: 1_865_000, end_ms: 1_868_000, broll_id: 'cs_br1' });
  assert.deepEqual(cutawayOp('31:05=cs_br-2@4s'), { op: 'set_cutaway', at_ms: 1_865_000, broll_id: 'cs_br-2', offset_ms: 4_000 });
  assert.throws(() => cutawayOp('31:05-31:08'), (e: any) => e.code === 'invalid_argument');
  assert.deepEqual(await opsFromFlags({ backdrop: 'cs_br1', backdropPosition: 'upper', backdropOffset: '1:30', cutaway: ['31:05-31:08=cs_br2'], uncutaway: ['31:20'] }), [
    { op: 'set_backdrop', broll_id: 'cs_br1', position: 'top', offset_ms: 90_000 },
    { op: 'set_cutaway', at_ms: 1_865_000, end_ms: 1_868_000, broll_id: 'cs_br2' },
    { op: 'set_cutaway', at_ms: 1_880_000, broll_id: null },
  ]);
  assert.deepEqual(await opsFromFlags({ backdrop: false }), [{ op: 'set_backdrop', broll_id: null }]);
  await assert.rejects(opsFromFlags({ backdropOffset: '5s' }), (e: any) => e.code === 'invalid_argument');
  const create = await runCli(['clips', 'create', 'cs_1', '--agent', '--backdrop', 'cs_br1', '--backdrop-position', 'bottom'], () => project({ status: 'awaiting_specs', clips: [] }));
  assert.deepEqual(create.calls[0].body.options, { backdrop: { broll_id: 'cs_br1', position: 'bottom' } });
  const edit = await runCli(['clips', 'edit', 'cp_1', 'cl_1', '--backdrop', 'cs_br1', '--cutaway', '31:05-31:08=cs_br2', '--if-rev', '3'], () => ({ ...clip({ rev: 4 }), warnings: [] }));
  assert.deepEqual(edit.calls[0].body, { ops: [
    { op: 'set_backdrop', broll_id: 'cs_br1' },
    { op: 'set_cutaway', at_ms: 1_865_000, end_ms: 1_868_000, broll_id: 'cs_br2' },
  ], if_rev: 3 });
  const off = await runCli(['clips', 'edit', 'cp_1', 'cl_1', '--no-backdrop'], () => ({ ...clip({ rev: 5 }), warnings: [] }));
  assert.deepEqual(off.calls[0].body, { ops: [{ op: 'set_backdrop', broll_id: null }] });
});

test('clips update: PATCHes the project title and split screen; --no-backdrop clears it; nothing to change is refused locally', async () => {
  const set = await runCli(['clips', 'update', 'cp_1', '--backdrop', 'cs_br1', '--backdrop-position', 'top', '--title', 'Ep 12'], () => ({ ...project({ status: 'ready' }), warnings: [{ code: 'broll_unavailable', message: 'That B-roll is not ready.' }] }));
  assert.equal(set.calls[0].method, 'PATCH');
  assert.ok(set.calls[0].url.endsWith('/clips/projects/cp_1'));
  assert.deepEqual(set.calls[0].body, { title: 'Ep 12', backdrop: { broll_id: 'cs_br1', position: 'top' } });
  assert.match(set.out, /That B-roll is not ready\./);
  const off = await runCli(['clips', 'update', 'cp_1', '--no-backdrop'], () => project({ status: 'ready' }));
  assert.deepEqual(off.calls[0].body, { backdrop: null });
  await assert.rejects(runCli(['clips', 'update', 'cp_1'], () => { throw new Error('no request expected'); }), (e: any) => e.code === 'invalid_argument');
});
