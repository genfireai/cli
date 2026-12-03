import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import {
  MVS_JOB_KINDS,
  MVS_PAID_JOB_KINDS,
  jobCommand,
  jobFromFlags,
  registerMusicVideoStudioCommand,
  stepCommand,
  updateBodyFromFlags,
} from './musicVideoStudio.js';

// The studio goes straight through publicApiRequest, so these drive the real
// commander wiring against a stubbed fetch and pin method, path, headers and
// body. Nothing reaches the network.

interface Captured { url: string; method: string; body: any; headers: Record<string, string> }

async function runCli(argv: string[], reply: (c: Captured) => unknown): Promise<{ calls: Captured[]; out: string; exitCode: number | undefined }> {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GENFIRE_API_KEY;
  const originalBase = process.env.GENFIRE_API_BASE_URL;
  const originalWrite = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  const calls: Captured[] = [];
  let out = '';
  let exitCode: number | undefined;
  const originalExitCode = process.exitCode;
  process.exitCode = undefined;
  process.env.GENFIRE_API_KEY = 'test-key';
  process.env.GENFIRE_API_BASE_URL = 'https://api.example.test/v1';
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const raw = init.body;
    const c: Captured = {
      url: String(url),
      method: String(init.method ?? 'GET'),
      body: typeof raw === 'string' ? JSON.parse(raw) : raw,
      headers: (init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : (init.headers ?? {})) as Record<string, string>,
    };
    calls.push(c);
    return new Response(JSON.stringify(reply(c)), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
  (process.stdout as any).write = (chunk: any, ...rest: any[]) => {
    if (typeof chunk === 'string') { out += chunk; return true; }
    return originalWrite(chunk, ...rest);
  };
  (process.stderr as any).write = (chunk: any, ...rest: any[]) => (typeof chunk === 'string' ? true : originalErr(chunk, ...rest));
  try {
    const program = new Command().exitOverride();
    registerMusicVideoStudioCommand(program, { pollMs: 1 });
    await program.parseAsync(argv, { from: 'user' });
  } finally {
    exitCode = typeof process.exitCode === 'number' ? process.exitCode : undefined;
    process.exitCode = originalExitCode;
    (process.stdout as any).write = originalWrite;
    (process.stderr as any).write = originalErr;
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GENFIRE_API_KEY;
    else process.env.GENFIRE_API_KEY = originalKey;
    if (originalBase === undefined) delete process.env.GENFIRE_API_BASE_URL;
    else process.env.GENFIRE_API_BASE_URL = originalBase;
  }
  return { calls, out, exitCode };
}

const BASE = 'https://api.example.test/v1';

function project(over: Record<string, unknown> = {}) {
  return {
    object: 'music_video_project', id: 'mvp_1', title: 'Night Drive', stage: 'storyboard', url: 'https://genfire.ai/dashboard/music-video/mvp_1',
    song: { title: 'Night Drive', duration_sec: 180 },
    read: { status: 'ready', duration_sec: 180, tempo: 120, key: 'A minor', sections: 6, error: null },
    range: null, hooks: [{ id: 'hook_1', label: 'Chorus', start_sec: 45, end_sec: 70, first_line: 'drive all night' }],
    settings: {}, direction: { status: 'ready', chosen_treatment_id: null, treatments: [] },
    cast: [], sets: [], plan: { status: 'ready', stale: false },
    shots: { total: 12, keyframes_ready: 0, clips_ready: 0, drafts: 0, singing: 4, failed: 0 },
    cut: null, outputs: [],
    job: { running: false, kind: null, stage: null, done: 0, total: 0, stop_requested: false, error: null, skipped: [] },
    spent_credits: 0,
    next_steps: [{ action: 'draw_keyframes', billable: true, hint: 'Draw one still per shot.', job: { kind: 'keyframes' } }],
    ...over,
  };
}
const quote = (total: number, job: Record<string, unknown>) => ({ object: 'music_video_quote', job, lines: [], total, free: [], skipped: [] });

test('music-video-studio is hidden, aliased mvs, and has the full verb set', () => {
  const program = new Command();
  registerMusicVideoStudioCommand(program);
  const cmd = program.commands.find((c) => c.name() === 'music-video-studio')!;
  assert.ok(cmd);
  assert.equal((cmd as any)._hidden, true);
  assert.deepEqual(cmd.aliases(), ['mvs']);
  assert.deepEqual(cmd.commands.map((c) => c.name()), [
    'create', 'list', 'get', 'song', 'catalogs', 'shots', 'shot', 'estimate', 'run', 'update',
    'add-cast', 'add-set', 'edit-shot', 'shot-ops', 'pick', 'stop', 'export',
  ]);
});

test('create from a URL posts the song and settings once, under an Idempotency-Key; --key wins; a run id goes as run_id', async () => {
  const { calls } = await runCli(['music-video-studio', 'create', 'https://cdn.example.test/song.mp3', '--mode', 'performance', '--aspect', '9:16', '--tier', 'economy'], () => project());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${BASE}/music-video-projects`);
  assert.deepEqual(calls[0].body, { song_url: 'https://cdn.example.test/song.mp3', mode: 'performance', tier: 'economy', aspect_ratio: '9:16' });
  assert.ok(calls[0].headers['Idempotency-Key']);

  const keyed = await runCli(['mvs', 'create', '--run-id', 'run_abc', '--key', 'k-1'], () => project());
  assert.deepEqual(keyed.calls[0].body, { run_id: 'run_abc' });
  assert.equal(keyed.calls[0].headers['Idempotency-Key'], 'k-1');
});

test('create from a local file uploads it first and sends its URL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mvs-cli-'));
  const file = join(dir, 'night-drive.mp3');
  writeFileSync(file, 'ID3 fake');
  const { calls } = await runCli(['music-video-studio', 'create', file], (c) => {
    if (c.url.endsWith('/uploads')) {
      return { object: 'upload', upload_url: 'https://storage.example.test/put', asset_url: 'https://cdn.example.test/night-drive.mp3', content_type: 'audio/mpeg', expires_in_seconds: 900 };
    }
    if (c.method === 'PUT') return {};
    return project();
  });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [`POST ${BASE}/uploads`, 'PUT https://storage.example.test/put', `POST ${BASE}/music-video-projects`]);
  assert.deepEqual(calls[2].body, { song_url: 'https://cdn.example.test/night-drive.mp3' });
});

test('create with no song refuses before any request', async () => {
  let calls: Captured[] = [];
  await assert.rejects(async () => { calls = (await runCli(['mvs', 'create'], () => project())).calls; }, (e: any) => e.code === 'missing_song');
  assert.equal(calls.length, 0);
});

test('reads go to the right routes; get prints the next-step command (quote first for paid steps)', async () => {
  const get = await runCli(['mvs', 'get', 'mvp_1'], () => project());
  assert.equal(get.calls[0].url, `${BASE}/music-video-projects/mvp_1`);
  assert.match(get.out, /genfire music-video-studio estimate mvp_1 keyframes/);
  const shots = await runCli(['mvs', 'shots', 'mvp_1', '--section', '2'], () => ({ object: 'list', data: [] }));
  assert.equal(shots.calls[0].url, `${BASE}/music-video-projects/mvp_1/shots?section_index=2`);
  const shot = await runCli(['mvs', 'shot', 'mvp_1', '4'], () => ({ object: 'music_video_shot', id: 'sh_4' }));
  assert.equal(shot.calls[0].url, `${BASE}/music-video-projects/mvp_1/shots/4`);
  const song = await runCli(['mvs', 'song', 'mvp_1'], () => ({ object: 'music_video_song', sections: [], hooks: [] }));
  assert.equal(song.calls[0].url, `${BASE}/music-video-projects/mvp_1/song`);
  const cat = await runCli(['mvs', 'catalogs'], () => ({ object: 'music_video_catalogs' }));
  assert.equal(cat.calls[0].url, `${BASE}/music-video-projects/catalogs`);
});

test('run: a paid job without --yes quotes and starts nothing', async () => {
  const { calls, out } = await runCli(['mvs', 'run', 'mvp_1', 'shoot', '--shots', '2,sh_3'], (c) => quote(140, c.body.job));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BASE}/music-video-projects/mvp_1/quote`);
  assert.deepEqual(calls[0].body, { job: { kind: 'shoot', shot_ids: [2, 'sh_3'] } });
  assert.match(out, /Nothing started/);
});

test('run: nothing started exits non-zero; a started job exits 0', async () => {
  const reply = (c: Captured) => (c.url.endsWith('/quote') ? quote(80, c.body.job) : project());
  const unconfirmed = await runCli(['mvs', 'run', 'mvp_1', 'keyframes'], reply);
  assert.equal(unconfirmed.calls.filter((c) => c.url.endsWith('/jobs')).length, 0);
  assert.equal(unconfirmed.exitCode, 1);
  const below = await runCli(['mvs', 'run', 'mvp_1', 'keyframes', '--max-credits', '50'], reply);
  assert.equal(below.exitCode, 1);
  const started = await runCli(['mvs', 'run', 'mvp_1', 'keyframes', '--yes'], reply);
  assert.equal(started.calls.filter((c) => c.url.endsWith('/jobs')).length, 1);
  assert.notEqual(started.exitCode, 1);
});

test('run --job: a mixed-case or padded kind is lowercased, so a paid job still quotes first and starts nothing unconfirmed', async () => {
  const reply = (c: Captured) => (c.url.endsWith('/quote') ? quote(140, c.body.job) : project());
  const r = await runCli(['mvs', 'run', 'mvp_1', 'shoot', '--job', '{"kind":" Shoot ","shot_ids":[2]}'], reply);
  assert.deepEqual(r.calls.map((c) => c.url), [`${BASE}/music-video-projects/mvp_1/quote`]);
  assert.deepEqual(r.calls[0].body, { job: { kind: 'shoot', shot_ids: [2] } });
  assert.match(r.out, /Nothing started/);
  assert.equal(r.exitCode, 1);
  const yes = await runCli(['mvs', 'run', 'mvp_1', 'x', '--job', '{"kind":"FINAL"}', '--yes'], reply);
  assert.deepEqual(yes.calls.at(-1)!.body, { job: { kind: 'final' }, max_credits: 140 });
});

test('run --yes caps the job at the quoted total; --max-credits below the quote starts nothing; at or above starts with that cap', async () => {
  const reply = (c: Captured) => (c.url.endsWith('/quote') ? quote(80, c.body.job) : project({ job: { running: true, kind: 'keyframes', stage: 'drawing', done: 0, total: 12, stop_requested: false, error: null, skipped: [] } }));
  const yes = await runCli(['mvs', 'run', 'mvp_1', 'keyframes', '--section', '1', '--yes', '--key', 'k-kf'], reply);
  assert.deepEqual(yes.calls.map((c) => c.url), [`${BASE}/music-video-projects/mvp_1/quote`, `${BASE}/music-video-projects/mvp_1/jobs`]);
  assert.deepEqual(yes.calls[1].body, { job: { kind: 'keyframes', section_index: 1 }, max_credits: 80 });
  assert.equal(yes.calls[1].headers['Idempotency-Key'], 'k-kf');
  assert.deepEqual(yes.calls[0].body.job, yes.calls[1].body.job, 'the quote prices the job that runs');

  const below = await runCli(['mvs', 'run', 'mvp_1', 'keyframes', '--max-credits', '50'], reply);
  assert.equal(below.calls.filter((c) => c.url.endsWith('/jobs')).length, 0);
  assert.match(below.out, /Nothing started/);

  const above = await runCli(['mvs', 'run', 'mvp_1', 'keyframes', '--max-credits', '100'], reply);
  assert.deepEqual(above.calls.at(-1)!.body, { job: { kind: 'keyframes' }, max_credits: 100 });
});

test('run: free kinds start directly, without a quote or a cap', async () => {
  const { calls } = await runCli(['mvs', 'run', 'mvp_1', 'release', '--outputs', 'hook,canvas', '--hook', 'hook_2'], () => project());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BASE}/music-video-projects/mvp_1/jobs`);
  assert.deepEqual(calls[0].body, { job: { kind: 'release', outputs: [{ kind: 'hook', hook_id: 'hook_2' }, { kind: 'canvas' }] } });
  for (const kind of MVS_JOB_KINDS) assert.equal(MVS_PAID_JOB_KINDS.has(kind), ['cast', 'keyframes', 'shoot', 'final'].includes(kind), kind);
});

test('update: song first, then one PATCH, then the cut and removals', async () => {
  const { calls } = await runCli(['mvs', 'update', 'mvp_1', '--song', 'https://cdn/new.mp3', '--mode', 'story', '--range', '45-70', '--treatment', 't_2', '--use-cut', 'cut_2', '--remove-set', 'set_1'], () => project());
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    `POST ${BASE}/music-video-projects/mvp_1/song`,
    `PATCH ${BASE}/music-video-projects/mvp_1`,
    `POST ${BASE}/music-video-projects/mvp_1/cuts/select`,
    `DELETE ${BASE}/music-video-projects/mvp_1/sets/set_1`,
  ]);
  assert.deepEqual(calls[0].body, { url: 'https://cdn/new.mp3' });
  assert.deepEqual(calls[1].body, { settings: { mode: 'story' }, range: { start_sec: 45, end_sec: 70 }, chosen_treatment_id: 't_2' });
  await assert.rejects(runCli(['mvs', 'update', 'mvp_1'], () => project()), (e: any) => e.code === 'nothing_to_change');
});

test('add-cast, edit-shot, pick, stop and export send the right bodies', async () => {
  const cast = await runCli(['mvs', 'add-cast', 'mvp_1', '--name', 'Ava', '--photo', 'https://cdn/a.png', 'https://cdn/b.png'], () => project());
  assert.deepEqual(cast.calls[0].body, { name: 'Ava', source: 'photos', photo_urls: ['https://cdn/a.png', 'https://cdn/b.png'] });
  const edit = await runCli(['mvs', 'edit-shot', 'mvp_1', '4', '--prompt', 'she turns', '--no-lip-sync', '--tier', 'project', '--set', 'none'], () => ({}));
  assert.equal(edit.calls[0].method, 'PATCH');
  assert.equal(edit.calls[0].url, `${BASE}/music-video-projects/mvp_1/shots/4`);
  assert.deepEqual(edit.calls[0].body, { prompt: 'she turns', lip_sync: false, tier: null, set_id: null });
  const pick = await runCli(['mvs', 'pick', 'mvp_1', '4', '--clip', 'ct_2'], () => ({}));
  assert.deepEqual([pick.calls[0].url, pick.calls[0].body], [`${BASE}/music-video-projects/mvp_1/shots/4/clip/select`, { take_id: 'ct_2' }]);
  const stop = await runCli(['mvs', 'stop', 'mvp_1'], () => project());
  assert.equal(stop.calls[0].url, `${BASE}/music-video-projects/mvp_1/stop`);
  const exp = await runCli(['mvs', 'export', 'mvp_1'], () => ({ object: 'music_video_export', url: 'https://cdn/pack.zip', file_name: 'pack.zip', bytes: 1 }));
  assert.deepEqual(exp.calls[0].body, { kind: 'pack' });
});

test('edit-shot: --engine, --camera and --motion-style send the ids; auto / none / natural send null; an unknown id is passed on', async () => {
  const pin = await runCli(['mvs', 'edit-shot', 'mvp_1', '4', '--engine', 'Seedance25', '--camera', 'push_in', '--motion-style', 'SLOW_MOTION'], () => ({}));
  assert.equal(pin.calls.length, 1);
  assert.equal(pin.calls[0].method, 'PATCH');
  assert.equal(pin.calls[0].url, `${BASE}/music-video-projects/mvp_1/shots/4`);
  assert.deepEqual(pin.calls[0].body, { engine: 'seedance25', camera: 'push_in', motion_style: 'slow_motion' });
  const clear = await runCli(['mvs', 'edit-shot', 'mvp_1', '4', '--engine', 'auto', '--camera', 'None', '--motion-style', 'natural'], () => ({}));
  assert.deepEqual(clear.calls[0].body, { engine: null, camera: null, motion_style: null });
  // One flag sends only its own field (never clears the others).
  const one = await runCli(['mvs', 'edit-shot', 'mvp_1', '4', '--camera', 'crane_up'], () => ({}));
  assert.deepEqual(one.calls[0].body, { camera: 'crane_up' });
  // The server ignores an unknown id (adapt, never a 400): the CLI does not refuse it either.
  const odd = await runCli(['mvs', 'edit-shot', 'mvp_1', '4', '--engine', 'warp9'], () => ({}));
  assert.deepEqual(odd.calls[0].body, { engine: 'warp9' });
  assert.equal(odd.exitCode, undefined);
});

test('round 2: --engine and --resolution on create, update and edit-shot; auto clears', async () => {
  const created = await runCli(['mvs', 'create', 'https://cdn.test/song.mp3', '--engine', 'H3_Turbo', '--resolution', '1080P'], () => project());
  assert.equal(created.calls[0].body.engine, 'h3_turbo');
  assert.equal(created.calls[0].body.resolution, '1080p');
  const upd = await runCli(['mvs', 'update', 'mvp_1', '--engine', 'kling4_flash', '--resolution', '720p'], () => project());
  assert.deepEqual(upd.calls[0].body, { settings: { engine: 'kling4_flash', resolution: '720p' } });
  const back = await runCli(['mvs', 'update', 'mvp_1', '--engine', 'auto', '--resolution', 'Auto'], () => project());
  assert.deepEqual(back.calls[0].body, { settings: { engine: null, resolution: null } });
  const shot = await runCli(['mvs', 'edit-shot', 'mvp_1', '4', '--resolution', '480p'], () => ({}));
  assert.deepEqual(shot.calls[0].body, { resolution: '480p' });
  const clear = await runCli(['mvs', 'edit-shot', 'mvp_1', '4', '--resolution', 'auto'], () => ({}));
  assert.deepEqual(clear.calls[0].body, { resolution: null });
  assert.deepEqual(updateBodyFromFlags({ resolution: '4k' }), { settings: { resolution: '4k' } }); // the server adapts it
});

test('shot-ops passes a `set` op through as written', async () => {
  const ops = { ops: [{ op: 'set', shot_ids: [2, 3], engine: 'kling4_flash', camera: null, motion_style: 'energetic', lip_sync: true }] };
  const res = await runCli(['mvs', 'shot-ops', 'mvp_1', JSON.stringify(ops)], () => ({ ...project(), skipped_ops: [] }));
  assert.equal(res.calls[0].method, 'POST');
  assert.equal(res.calls[0].url, `${BASE}/music-video-projects/mvp_1/shots/ops`);
  assert.deepEqual(res.calls[0].body, ops);
});

test('helpers', () => {
  assert.throws(() => jobFromFlags('render', {}), (e: any) => e.code === 'invalid_argument');
  assert.deepEqual(jobFromFlags('Final', { shots: '3, 4', resolution: '4K' }), { kind: 'final', shot_ids: [3, 4], resolution: '4k' });
  assert.deepEqual(jobFromFlags('assemble', { captions: false }), { kind: 'assemble', captions: { enabled: false } });
  assert.equal(jobCommand('mvp_1', { kind: 'shoot', shot_ids: [2, 'sh 3'], redo: true }), "genfire music-video-studio run mvp_1 shoot --shots '2,sh 3' --redo");
  assert.equal(jobCommand('mvp_1', { kind: 'release', outputs: [{ kind: 'hook' }, { kind: 'poster' }] }), 'genfire music-video-studio run mvp_1 release --outputs hook,poster');
  assert.equal(stepCommand('mvp_1', { action: 'shoot', billable: true, hint: '', job: { kind: 'shoot' } }), 'genfire music-video-studio estimate mvp_1 shoot');
  assert.equal(stepCommand('mvp_1', { action: 'wait', billable: false, hint: '' }), 'genfire music-video-studio get mvp_1 --wait');
  assert.deepEqual(updateBodyFromFlags({ range: 'full' }), { range: { full: true } });
  assert.deepEqual(updateBodyFromFlags({ range: 'hook_1', captions: true }), { settings: { captions: { enabled: true } }, range: { hook_id: 'hook_1' } });
});

// The CLI pins a published SDK without the studio methods, so the repo's
// TypeScript SDK source is loaded directly (tsx strips its types; the computed
// path keeps it out of this package's typecheck).
test('TypeScript SDK: music video starts are always keyed (as Python); a caller key or header wins', async () => {
  const sdkPath = resolve(process.cwd(), '..', 'sdk', 'typescript', 'src', 'index.ts');
  const { GenFireClient } = await import(pathToFileURL(sdkPath).href) as { GenFireClient: new (c: Record<string, unknown>) => any };
  const sent: Array<Record<string, string>> = [];
  const fetchStub = async (_url: string, init: any) => {
    sent.push({ ...(init?.headers || {}) });
    return new Response(JSON.stringify({ object: 'music_video_project', id: 'mvp_1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const client = new GenFireClient({ apiKey: 'gf_test', baseUrl: 'https://api.example.test/v1', fetch: fetchStub });
  await client.createMusicVideoProject({ song_url: 'https://x/song.mp3' });
  await client.runMusicVideoJob('mvp_1', { job: { kind: 'keyframes' }, max_credits: 40 });
  await client.runMusicVideoJob('mvp_1', { job: { kind: 'keyframes' }, max_credits: 40 });
  await client.runMusicVideoJob('mvp_1', { job: { kind: 'keyframes' } }, { idempotencyKey: 'mine' });
  await client.runMusicVideoJob('mvp_1', { job: { kind: 'keyframes' } }, { headers: { 'idempotency-key': 'hdr' } });
  const keys = sent.map((h) => h['Idempotency-Key']);
  for (const k of keys.slice(0, 3)) assert.equal(typeof k, 'string');
  assert.notEqual(keys[1], keys[2], 'a new call is a new start; only a reused key replays');
  assert.equal(keys[3], 'mine');
  assert.equal(keys[4], undefined);
  assert.equal(sent[4]['idempotency-key'], 'hdr');
});

