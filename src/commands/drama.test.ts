import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import {
  ANIME_ENGINES,
  ANIME_TEMPOS,
  DRAMA_ENGINES,
  DRAMA_FORMATS,
  DRAMA_JOB_KINDS,
  addCastFromFlags,
  animeFromFlags,
  createSettingsFromFlags,
  jobCommand,
  jobFromFlags,
  mediaRefFromFlag,
  publicationFromFlags,
  referencesFromFlags,
  registerDramaCommand,
  stepCommand,
  updateBodyFromFlags,
} from './drama.js';

// Drama goes straight through publicApiRequest (the pinned SDK has no Drama
// methods), so these drive the real commander wiring against a stubbed fetch
// and pin method, path, headers and body. Nothing reaches the network.

interface Captured { url: string; method: string; body: any; headers: Record<string, string> }

async function runCli(argv: string[], reply: (c: Captured) => unknown): Promise<{ calls: Captured[]; out: string }> {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GENFIRE_API_KEY;
  const originalBase = process.env.GENFIRE_API_BASE_URL;
  const originalWrite = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  const calls: Captured[] = [];
  let out = '';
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
  // The test runner reports to the parent over stdout (as Buffers): capture only
  // the CLI's own string output and pass everything else through.
  (process.stdout as any).write = (chunk: any, ...rest: any[]) => {
    if (typeof chunk === 'string') { out += chunk; return true; }
    return originalWrite(chunk, ...rest);
  };
  (process.stderr as any).write = (chunk: any, ...rest: any[]) => (typeof chunk === 'string' ? true : originalErr(chunk, ...rest));
  try {
    const program = new Command().exitOverride();
    registerDramaCommand(program, { pollMs: 1 });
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

const BASE = 'https://api.example.test/v1';

function drama(over: Record<string, unknown> = {}) {
  return {
    object: 'drama', id: 'drm_1', title: 'Last Light', logline: '', status: 'cast', url: 'https://genfire.ai/dashboard/drama/drm_1',
    analysis: { status: 'done', stage: 'done', progress: 100, episodes_done: 3, episodes_total: 3, error: null },
    settings: {}, spent_credits: 0,
    job: { running: false, kind: null, stage: null, done: 0, total: 0, error: null, stop_requested: false, skipped: [] },
    cast: [{ id: 'c_1', kind: 'character', name: 'HENRY', role: 'keeper', optional: false, face_chosen: false, face_options: [], voice_ready: null, looks: [] }],
    episodes: [{ id: 'ep_1', index: 1, title: 'The Letter', plan_status: 'none', seconds: 60, clip_count: 0, clips_ready: 0, clips_failed: 0, film_url: null }],
    next_steps: [{ action: 'generate_faces', billable: true, job: { kind: 'faces' } }],
    ...over,
  };
}
const quote = (total: number, job: Record<string, unknown>) => ({ object: 'drama_cost_estimate', job, lines: [], total, estimated: false, free: [] });

test('drama is hidden and has the full verb set', () => {
  const program = new Command();
  registerDramaCommand(program);
  const cmd = program.commands.find((c) => c.name() === 'drama')!;
  assert.ok(cmd);
  assert.equal((cmd as any)._hidden, true);
  assert.deepEqual(cmd.commands.map((c) => c.name()), [
    'create', 'list', 'get', 'episode', 'estimate', 'run', 'dub', 'update', 'clip', 'add-episode', 'add-scene', 'add-cast', 'elements', 'import-cast', 'import-element', 'remove-episode', 'stop', 'export',
    'publication', 'publish', 'review', 'unpublish', 'published', 'react', 'comment', 'report', 'follow', 'templates', 'template', 'looks',
  ]);
  const clip = cmd.commands.find((c) => c.name() === 'clip')!;
  assert.deepEqual(clip.commands.map((c) => c.name()), ['add', 'clear', 'upload', 'remove']);
});

test('create from a text script posts the script once, under an Idempotency-Key; --key wins', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'drama-cli-'));
  const file = join(dir, 'last-light.fountain');
  writeFileSync(file, 'INT. LIGHTHOUSE - NIGHT\n\nHENRY\nWho still writes letters?\n');
  const { calls } = await runCli(
    ['drama', 'create', file, '--style', 'neo-noir', '--aspect', '16:9', '--engine', 'fast', '--quality', '720p', '--episodes', '3', '--episode-seconds', '90'],
    () => drama(),
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${BASE}/dramas`);
  assert.deepEqual(calls[0].body, {
    script: 'INT. LIGHTHOUSE - NIGHT\n\nHENRY\nWho still writes letters?',
    script_name: 'last-light.fountain',
    style: 'neo-noir', aspect_ratio: '16:9', engine: 'fast', quality: '720p', episode_count: 3, episode_seconds: 90,
  });
  assert.ok(calls[0].headers['Idempotency-Key'], 'a fresh key is sent');

  const keyed = await runCli(['drama', 'create', '--idea', 'a keeper finds a letter', '--episodes', 'auto', '--key', 'k-1'], () => drama());
  assert.deepEqual(keyed.calls[0].body, { idea: 'a keeper finds a letter', episode_count: 'auto' });
  assert.equal(keyed.calls[0].headers['Idempotency-Key'], 'k-1');
});

test('create a drama ad: prime engine, film format, product and template go flat on the body', async () => {
  assert.deepEqual([...DRAMA_ENGINES], ['prime', 'pro', 'fast']);
  const { calls } = await runCli([
    'drama', 'create', '--idea', 'a runner finds her old shoes', '--engine', 'prime', '--quality', '1080p', '--format', 'Film',
    '--product-image', 'https://cdn.example.test/shoe.png', '--product-name', 'Stride 2', '--product-notes', 'show the sole flex',
    '--template', 'tpl_ad_1', '--episode-seconds', '240',
  ], () => drama());
  assert.equal(calls.length, 1, 'an https product image is sent as-is: no upload');
  assert.deepEqual(calls[0].body, {
    idea: 'a runner finds her old shoes', engine: 'prime', quality: '1080p', episode_seconds: 240, format: 'film',
    product_image_url: 'https://cdn.example.test/shoe.png', product_name: 'Stride 2', product_notes: 'show the sole flex',
    template_id: 'tpl_ad_1',
  });
  assert.deepEqual(createSettingsFromFlags({}), {}, 'no flags, no settings: the server picks its defaults (prime, series)');
});

test('create with a local product photo uploads it first and sends its URL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'drama-cli-'));
  const file = join(dir, 'shoe.png');
  writeFileSync(file, 'fake png');
  const { calls } = await runCli(['drama', 'create', '--idea', 'x', '--format', 'film', '--product-image', file], (c) => {
    if (c.url.endsWith('/uploads')) {
      return { object: 'upload', upload_url: 'https://storage.example.test/put', asset_url: 'https://cdn.example.test/shoe.png', content_type: 'image/png', expires_in_seconds: 900 };
    }
    if (c.method === 'PUT') return {};
    return drama();
  });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [`POST ${BASE}/uploads`, 'PUT https://storage.example.test/put', `POST ${BASE}/dramas`]);
  assert.deepEqual(calls[2].body, { idea: 'x', format: 'film', product_image_url: 'https://cdn.example.test/shoe.png' });
});

test('create from a PDF uploads it first and sends its URL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'drama-cli-'));
  const file = join(dir, 'pilot.pdf');
  writeFileSync(file, '%PDF-1.4 fake');
  const { calls } = await runCli(['drama', 'create', file], (c) => {
    if (c.url.endsWith('/uploads')) {
      return { object: 'upload', upload_url: 'https://storage.example.test/put', asset_url: 'https://cdn.example.test/pilot.pdf', content_type: 'application/pdf', expires_in_seconds: 900 };
    }
    if (c.method === 'PUT') return {};
    return drama();
  });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    `POST ${BASE}/uploads`,
    'PUT https://storage.example.test/put',
    `POST ${BASE}/dramas`,
  ]);
  assert.deepEqual(calls[2].body, { script_url: 'https://cdn.example.test/pilot.pdf', script_name: 'pilot.pdf' });
});

test('create with no source refuses before any request', async () => {
  let calls: Captured[] = [];
  await assert.rejects(async () => { calls = (await runCli(['drama', 'create'], () => drama())).calls; }, (e: any) => e.code === 'missing_source');
  assert.equal(calls.length, 0);
});

test('list, get and episode read the right routes; get prints the next-step command', async () => {
  const list = await runCli(['drama', 'list', '-q', 'last light'], () => ({ object: 'list', data: [] }));
  assert.deepEqual(list.calls.map((c) => `${c.method} ${c.url}`), [`GET ${BASE}/dramas?q=last%20light`]);

  const get = await runCli(['drama', 'get', 'drm_1'], () => drama());
  assert.deepEqual(get.calls.map((c) => `${c.method} ${c.url}`), [`GET ${BASE}/dramas/drm_1`]);
  assert.ok(get.out.includes(stepCommand('drm_1', drama().next_steps[0])!), 'the suggested job is printed as a command');

  const ep = await runCli(['drama', 'episode', 'drm_1', '2'], () => ({ object: 'drama_episode', id: 'ep_2', index: 2, title: 'x', plan_status: 'ready', film_url: null, clips: [] }));
  assert.deepEqual(ep.calls.map((c) => `${c.method} ${c.url}`), [`GET ${BASE}/dramas/drm_1/episodes/2`]);
});

test('get --wait polls until the job settles', async () => {
  let n = 0;
  const { calls } = await runCli(['drama', 'get', 'drm_1', '--wait'], () => {
    n += 1;
    return drama({ job: { running: n < 3, kind: 'cast', stage: 'sheets', done: n, total: 3, error: null, stop_requested: false, skipped: [] } });
  });
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.method === 'GET' && c.url === `${BASE}/dramas/drm_1`));
});

test('estimate posts the job the flags describe and starts nothing', async () => {
  const { calls } = await runCli(['drama', 'estimate', 'drm_1', 'clips', '--episode', '2', '--quality', '720P', '--clips', 'k1, k2'], (c) => quote(40, c.body.job));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BASE}/dramas/drm_1/estimate`);
  assert.deepEqual(calls[0].body, { job: { kind: 'clips', episode_id: 2, clip_ids: ['k1', 'k2'], quality: '720p' } });
});

test('run on a paid job without --yes quotes and starts nothing', async () => {
  const { calls } = await runCli(['drama', 'run', 'drm_1', 'cast'], (c) => quote(120, c.body.job));
  assert.deepEqual(calls.map((c) => c.url), [`${BASE}/dramas/drm_1/estimate`]);
});

test('run --yes starts capped at the quoted price, under an Idempotency-Key', async () => {
  const { calls } = await runCli(['drama', 'run', 'drm_1', 'cast', '--yes'], (c) => (c.url.endsWith('/estimate') ? quote(120, c.body.job) : drama({ job: { ...drama().job, running: true, kind: 'cast' } })));
  assert.deepEqual(calls.map((c) => c.url), [`${BASE}/dramas/drm_1/estimate`, `${BASE}/dramas/drm_1/jobs`]);
  assert.deepEqual(calls[1].body, { job: { kind: 'cast' }, max_credits: 120 });
  assert.ok(calls[1].headers['Idempotency-Key']);
});

test('run --max-credits skips the client-side quote (the API quotes against the cap); a free job needs no --yes', async () => {
  const capped = await runCli(['drama', 'run', 'drm_1', 'auto', '--episodes', '1,ep_2', '--max-credits', '50', '--key', 'k-auto'], () => drama());
  assert.deepEqual(capped.calls.map((c) => c.url), [`${BASE}/dramas/drm_1/jobs`]);
  assert.deepEqual(capped.calls[0].body, { job: { kind: 'auto', episode_ids: [1, 'ep_2'] }, max_credits: 50 });
  assert.equal(capped.calls[0].headers['Idempotency-Key'], 'k-auto');

  const free = await runCli(['drama', 'run', 'drm_1', 'plan'], (c) => (c.url.endsWith('/estimate') ? quote(0, c.body.job) : drama()));
  assert.deepEqual(free.calls.map((c) => c.url), [`${BASE}/dramas/drm_1/estimate`, `${BASE}/dramas/drm_1/jobs`]);
  assert.deepEqual(free.calls[1].body, { job: { kind: 'plan' }, max_credits: 0 });
});

test('update PATCHes the flags merged over --patch; nothing to change refuses', async () => {
  const { calls } = await runCli([
    'drama', 'update', 'drm_1', '--title', 'Last Light', '--quality', '1080p', '--if-refused', 'skip',
    '--choose-face', 'c_1=v_2', '--use-take', '2:k_1:t_3', '--use-edit', 'ep_1:ed_0',
    '--patch', '{"add_look":{"cast_id":"c_1","name":"Storm coat","description":"a soaked oilskin coat"}}',
  ], () => drama());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PATCH');
  assert.equal(calls[0].url, `${BASE}/dramas/drm_1`);
  assert.deepEqual(calls[0].body, {
    add_look: { cast_id: 'c_1', name: 'Storm coat', description: 'a soaked oilskin coat' },
    title: 'Last Light',
    settings: { quality: '1080p', blocked_rule: 'skip' },
    choose_face: { cast_id: 'c_1', version_id: 'v_2' },
    use_take: { episode_id: 2, clip_id: 'k_1', take_id: 't_3' },
    use_edit: { episode_id: 'ep_1', edit_id: 'ed_0' },
  });
  await assert.rejects(runCli(['drama', 'update', 'drm_1'], () => drama()), (e: any) => e.code === 'nothing_to_change');
  assert.deepEqual(
    updateBodyFromFlags({ engine: 'prime', format: 'film', productImage: 'https://cdn.example.test/shoe.png', productName: 'Stride 2', productNotes: 'n', template: 'tpl_1' }),
    { settings: { engine: 'prime', format: 'film', product_image_url: 'https://cdn.example.test/shoe.png', product_name: 'Stride 2', product_notes: 'n', template_id: 'tpl_1' } },
    'format, product and template go inside settings',
  );
  assert.throws(() => updateBodyFromFlags({ chooseFace: 'c_1' }), (e: any) => e.code === 'invalid_argument');
});

test('stop and export post to their routes; a bad export kind refuses before any request', async () => {
  const stop = await runCli(['drama', 'stop', 'drm_1'], () => drama());
  assert.deepEqual(stop.calls.map((c) => [c.method, c.url, c.body]), [['POST', `${BASE}/dramas/drm_1/stop`, {}]]);

  const exp = await runCli(['drama', 'export', 'drm_1', '--kind', 'episode', '--episode', '1'], () => ({ object: 'drama_export', kind: 'episode', url: 'https://cdn.example.test/e1.mp4', file_name: 'e1.mp4', bytes: 1 }));
  assert.deepEqual(exp.calls.map((c) => [c.method, c.url, c.body]), [['POST', `${BASE}/dramas/drm_1/export`, { kind: 'episode', episode_id: 1 }]]);

  let calls: Captured[] = [];
  await assert.rejects(async () => { calls = (await runCli(['drama', 'export', 'drm_1', '--kind', 'trailer'], () => ({}))).calls; }, (e: any) => e.code === 'invalid_export_kind');
  assert.equal(calls.length, 0);
});

test('jobFromFlags: revise targets, edit options, unknown kinds', () => {
  assert.deepEqual(jobFromFlags('revise', { targetCast: 'c_1', targetLook: 'l_2', instruction: 'older' }), { kind: 'revise', instruction: 'older', target: { cast_id: 'c_1', look_id: 'l_2' } });
  assert.deepEqual(jobFromFlags('revise', { episode: '2', targetClip: 'k_4', instruction: 'slower' }), { kind: 'revise', instruction: 'slower', target: { episode_id: 2, clip_id: 'k_4' } });
  assert.deepEqual(jobFromFlags('EDIT', { episode: 'ep_1', music: false, subtitles: true }), { kind: 'edit', episode_id: 'ep_1', options: { subtitles: true, music: false } });
  assert.deepEqual(jobFromFlags('edit', { episode: '1', cleanSound: true }), { kind: 'edit', episode_id: 1, options: { clean_sound: true } });
  // A dub's --subtitles is the dub's own, not an edit option.
  assert.deepEqual(jobFromFlags('dub', { episode: '2', language: ' es ', subtitles: true }), { kind: 'dub', episode_id: 2, language: 'es', subtitles: true });
  assert.deepEqual(jobFromFlags('dub', { episode: '2', language: 'fr', subtitles: false }), { kind: 'dub', episode_id: 2, language: 'fr' });
  assert.throws(() => jobFromFlags('trailer', {}), (e: any) => e.code === 'invalid_argument');
});

test('jobCommand round-trips: the printed command sends the same job', async () => {
  const jobs: Array<Record<string, unknown>> = [
    { kind: 'faces', cast_ids: ['c_1', 'c_2'] },
    { kind: 'cast', look_ids: ['l_1'], redo: true },
    { kind: 'clips', episode_id: 2, clip_ids: ['k_1'], quality: '1080p' },
    { kind: 'final', episode_id: 'ep_1', resolution: '4k' },
    { kind: 'edit', episode_id: 1, options: { tighten: true, music: false } },
    { kind: 'edit', episode_id: 2, options: { clean_sound: true } },
    { kind: 'edit', episode_id: 3, options: { clean_sound: false } },
    { kind: 'revise', target: { episode_id: 1, clip_id: 'k_2' }, instruction: 'calmer' },
    { kind: 'auto', episode_ids: [1, 2] },
    { kind: 'dub', episode_id: 2, language: 'es', subtitles: true },
    { kind: 'dub', episode_id: 'ep_1', language: 'ja' },
  ];
  for (const job of jobs) {
    const line = jobCommand('drm_1', job, 'estimate');
    // Every value above is shell-safe, so a plain split is the shell's own split.
    const argv = line.split(' ').slice(1);
    const { calls } = await runCli(argv, (c) => quote(1, c.body.job));
    assert.deepEqual(calls[0].body.job, job, line);
  }
  assert.ok(DRAMA_JOB_KINDS.every((k) => jobs.some((j) => j.kind === k) || k === 'plan'));
});

test('dub quotes first: without --yes it starts nothing; --quote only prices; --yes starts capped at the quote', async () => {
  const quoted = await runCli(['drama', 'dub', 'drm_1', '2', '--language', 'es', '--subtitles'], (c) => quote(30, c.body.job));
  assert.deepEqual(quoted.calls.map((c) => `${c.method} ${c.url}`), [`POST ${BASE}/dramas/drm_1/estimate`]);
  assert.deepEqual(quoted.calls[0].body, { job: { kind: 'dub', episode_id: 2, language: 'es', subtitles: true } });

  const onlyQuote = await runCli(['drama', 'dub', 'drm_1', '2', '--language', 'es', '--quote', '--yes'], (c) => quote(30, c.body.job));
  assert.deepEqual(onlyQuote.calls.map((c) => c.url), [`${BASE}/dramas/drm_1/estimate`], '--quote never starts, even with --yes');

  const started = await runCli(['drama', 'dub', 'drm_1', 'ep_1', '-l', 'ja', '--yes', '--key', 'k-dub'], (c) => (c.url.endsWith('/estimate') ? quote(30, c.body.job) : drama()));
  assert.deepEqual(started.calls.map((c) => c.url), [`${BASE}/dramas/drm_1/estimate`, `${BASE}/dramas/drm_1/jobs`]);
  assert.deepEqual(started.calls[1].body, { job: { kind: 'dub', episode_id: 'ep_1', language: 'ja' }, max_credits: 30 });
  assert.equal(started.calls[1].headers['Idempotency-Key'], 'k-dub');
});

test('clip add / clear / upload / remove and remove-episode PATCH one key each; removals need --yes', async () => {
  const patch = async (argv: string[]) => {
    const { calls } = await runCli(argv, () => drama());
    assert.equal(calls.length, 1, argv.join(' '));
    assert.equal(calls[0].method, 'PATCH');
    assert.equal(calls[0].url, `${BASE}/dramas/drm_1`);
    return calls[0].body;
  };
  assert.deepEqual(
    await patch(['drama', 'clip', 'add', 'drm_1', '2', '--prompt', 'She opens the door', '--after', '3', '--seconds', '6', '--cast', 'c_1, c_2', '--location', 'loc_1', '-t', 'Door']),
    { add_clip: { episode_id: 2, prompt: 'She opens the door', after_clip_id: 3, title: 'Door', seconds: 6, location_id: 'loc_1', cast_ids: ['c_1', 'c_2'] } },
  );
  assert.deepEqual(await patch(['drama', 'clip', 'add', 'drm_1', 'ep_1', '-p', 'At the end']), { add_clip: { episode_id: 'ep_1', prompt: 'At the end' } });
  assert.deepEqual(await patch(['drama', 'clip', 'clear', 'drm_1', '1', 'k_2']), { clear_clip: { episode_id: 1, clip_id: 'k_2' } });
  assert.deepEqual(
    await patch(['drama', 'clip', 'upload', 'drm_1', '1', '4', 'https://cdn.example.test/mine.mp4']),
    { upload_take: { episode_id: 1, clip_id: 4, video_url: 'https://cdn.example.test/mine.mp4' } },
  );
  assert.deepEqual(await patch(['drama', 'clip', 'remove', 'drm_1', '1', 'k_5', '--yes']), { remove_clip: { episode_id: 1, clip_id: 'k_5' } });
  assert.deepEqual(await patch(['drama', 'remove-episode', 'drm_1', '3', '-y']), { remove_episode: { episode_id: 3 } });

  for (const argv of [['drama', 'clip', 'remove', 'drm_1', '1', 'k_5'], ['drama', 'remove-episode', 'drm_1', '3']]) {
    let calls: Captured[] = [];
    await assert.rejects(async () => { calls = (await runCli(argv, () => drama())).calls; }, (e: any) => e.code === 'confirmation_required');
    assert.equal(calls.length, 0, argv.join(' '));
  }
});

test('clip upload of a local file uploads it first and sends its URL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'drama-cli-'));
  const file = join(dir, 'mine.mp4');
  writeFileSync(file, 'fake mp4');
  const { calls } = await runCli(['drama', 'clip', 'upload', 'drm_1', '1', 'k_1', file], (c) => {
    if (c.url.endsWith('/uploads')) {
      return { object: 'upload', upload_url: 'https://storage.example.test/put', asset_url: 'https://cdn.example.test/mine.mp4', content_type: 'video/mp4', expires_in_seconds: 900 };
    }
    if (c.method === 'PUT') return {};
    return drama();
  });
  const last = calls[calls.length - 1];
  assert.equal(last.method, 'PATCH');
  assert.deepEqual(last.body, { upload_take: { episode_id: 1, clip_id: 'k_1', video_url: 'https://cdn.example.test/mine.mp4' } });
});

test('create --template alone is a source; templates, template and looks read the free catalogs', async () => {
  const created = await runCli(['drama', 'create', '--template', 'mother-in-law'], () => drama());
  assert.deepEqual(created.calls.map((c) => [c.method, c.url, c.body]), [['POST', `${BASE}/dramas`, { template_id: 'mother-in-law' }]]);

  const tpl = {
    object: 'drama_template', id: 'mother-in-law', category: 'micro-drama', title: 'T', logline: 'L', style: 'k-drama', aspect_ratio: '9:16',
    format: 'series', seconds: 90, product_placement: false, preview_url: null, poster_url: null,
  };
  const all = await runCli(['drama', 'templates'], () => ({ object: 'list', data: [tpl] }));
  assert.deepEqual(all.calls.map((c) => `${c.method} ${c.url}`), [`GET ${BASE}/dramas/templates`]);
  assert.ok(all.out.includes('mother-in-law'));
  const some = await runCli(['drama', 'templates', '--category', 'Talking-Object'], () => ({ object: 'list', data: [] }));
  assert.deepEqual(some.calls.map((c) => c.url), [`${BASE}/dramas/templates?category=talking-object`]);
  const one = await runCli(['drama', 'template', 'mother-in-law'], () => ({ ...tpl, brief: 'The whole story.' }));
  assert.deepEqual(one.calls.map((c) => c.url), [`${BASE}/dramas/templates/mother-in-law`]);
  assert.ok(one.out.includes('The whole story.'));
  const looks = await runCli(['drama', 'looks'], () => ({ object: 'list', data: [{ object: 'drama_look', id: 'crochet', label: 'Crochet', blurb: 'Knitted yarn', family: 'animated', preview_url: null }] }));
  assert.deepEqual(looks.calls.map((c) => c.url), [`${BASE}/dramas/looks`]);
  assert.ok(looks.out.includes('crochet'));
});

test('episode prints its films (the current one marked) and its dubs', async () => {
  const ep = await runCli(['drama', 'episode', 'drm_1', '1'], () => ({
    object: 'drama_episode', id: 'ep_1', index: 1, title: 'x', plan_status: 'ready', film_url: null, clips: [],
    films: [{ id: 'ed_1', name: 'Edit 1', status: 'ready', url: 'https://cdn.example.test/e1.mp4', seconds: 30, current: true, film_run_id: 'dash_video_v1' }],
    dubs: [{ id: 'dub_1', language: 'es', status: 'ready', url: 'https://cdn.example.test/es.mp4', subtitles: true, error: null, run_id: null }],
  }));
  assert.ok(ep.out.includes('https://cdn.example.test/e1.mp4'));
  assert.ok(ep.out.includes('https://cdn.example.test/es.mp4'));
});

test('anime: create sends studio, the anime settings and cast seeds; update sends settings.anime; list and looks filter by studio', async () => {
  assert.deepEqual([...DRAMA_FORMATS], ['series', 'film', 'scene']);
  assert.deepEqual([...ANIME_TEMPOS], ['auto', 'one_take', 'slow', 'steady', 'fast', 'rapid']);
  const dir = mkdtempSync(join(tmpdir(), 'drama-cli-'));
  const castFile = join(dir, 'cast.json');
  writeFileSync(castFile, JSON.stringify([{ name: 'Rin', description: 'tall, cropped grey coat', age: 27 }, { kind: 'location', name: 'The Rooftop' }]));
  const created = await runCli([
    'drama', 'create', '--idea', 'two rivals meet on a rooftop in the rain', '--studio', 'Anime', '--format', 'scene', '--episode-seconds', '30',
    '--style', 'heavy-ink-action', '--palette', 'storm-violet', '--tempo', 'one take', '--genre', 'Fight', '--fps', '12', '--language', 'ja',
    '--cast', castFile,
  ], () => drama());
  assert.equal(created.calls.length, 1);
  assert.deepEqual(created.calls[0].body, {
    idea: 'two rivals meet on a rooftop in the rain', studio: 'anime', format: 'scene', episode_seconds: 30, style: 'heavy-ink-action', language: 'ja',
    anime: { palette: 'storm-violet', tempo: 'one_take', genre: 'fight', fps: 12 },
    cast: [{ name: 'Rin', description: 'tall, cropped grey coat', age: 27 }, { kind: 'location', name: 'The Rooftop' }],
  });
  await assert.rejects(runCli(['drama', 'create', '--idea', 'x', '--studio', 'opera'], () => drama()), (e: any) => e.code === 'invalid_argument');

  const updated = await runCli(['drama', 'update', 'drm_1', '--tempo', 'slow', '--palette', 'none', '--fps', '8'], () => drama());
  assert.deepEqual(updated.calls[0].body, { settings: { anime: { palette: null, tempo: 'slow', fps: 8 } } });
  assert.equal(animeFromFlags({}, true), undefined);
  assert.deepEqual(animeFromFlags({ style: 'flat-vector' }, true), { style: 'flat-vector' });

  const listed = await runCli(['drama', 'list', '--studio', 'anime', '-q', 'rain'], () => ({ object: 'list', data: [] }));
  assert.deepEqual(listed.calls.map((c) => c.url), [`${BASE}/dramas?q=rain&studio=anime`]);
  const catalog = {
    object: 'list', studio: 'anime',
    data: [{ id: 'flat-vector', label: 'Flat Vector', blurb: 'Clean flat shapes', medium: 'graphic', preview_url: null }],
    palettes: [{ id: 'ember', label: 'Ember', blurb: 'Hot', hexes: ['#000000'] }],
    tempos: [{ id: 'fast', label: 'Fast', hint: '' }], genres: [{ id: 'fight', label: 'Fight', hint: '' }],
    fps: [{ fps: 12, label: '12', hint: '' }], formats: [{ id: 'scene', label: 'One scene', hint: '' }],
  };
  const looks = await runCli(['drama', 'looks', '--studio', 'anime'], () => catalog);
  assert.deepEqual(looks.calls.map((c) => c.url), [`${BASE}/dramas/looks?studio=anime`]);
  assert.ok(looks.out.includes('flat-vector') && looks.out.includes('ember'));
});

test('add-episode and add-cast PATCH one key each', async () => {
  const ep = await runCli(['drama', 'add-episode', 'drm_1'], () => drama());
  assert.deepEqual(ep.calls.map((c) => [c.method, c.url, c.body]), [['PATCH', `${BASE}/dramas/drm_1`, { add_episode: true }]]);
  const cast = await runCli(['drama', 'add-cast', 'drm_1', 'The Blade', '--kind', 'Prop', '-d', 'a notched black sword', '-r', 'heirloom'], () => drama());
  assert.deepEqual(cast.calls[0].body, { add_cast: { name: 'The Blade', kind: 'prop', description: 'a notched black sword', role: 'heirloom' } });
  assert.throws(() => addCastFromFlags('  ', {}), (e: any) => e.code === 'invalid_argument');
});

test('anime: pictures by role on create, takes on a job, the elements list and import-cast', async () => {
  assert.deepEqual([...ANIME_ENGINES], ['prime', 'pro', 'fast', 'kling', 'seedance26', 'seedance26_flash', 'muse']);
  assert.deepEqual(referencesFromFlags({ startImage: 'https://x/a.png', reference: 'https://x/b.png, https://x/c.png' }), [
    { role: 'start', url: 'https://x/a.png' }, { role: 'reference', url: 'https://x/b.png' }, { role: 'reference', url: 'https://x/c.png' },
  ]);
  assert.equal(referencesFromFlags({}), undefined);
  const created = await runCli(['drama', 'create', '--idea', 'a duel', '--studio', 'anime', '--engine', 'kling', '--start-image', 'https://x/a.png', '--end-image', 'https://x/z.png'], () => drama());
  assert.equal(created.calls[0].body.engine, 'kling');
  assert.deepEqual(created.calls[0].body.references, [{ role: 'start', url: 'https://x/a.png' }, { role: 'end', url: 'https://x/z.png' }]);

  assert.deepEqual(jobFromFlags('clips', { episode: '1', takes: '3' }), { kind: 'clips', episode_id: 1, takes: 3 });
  assert.deepEqual(jobFromFlags('clips', { episode: '1', takes: '9' }).takes, 4);
  assert.equal(jobFromFlags('clips', { episode: '1', takes: '1' }).takes, undefined);

  const elements = await runCli(['drama', 'elements', '--kind', 'Character', '-q', 'rin'], () => ({ object: 'list', data: [{ drama_id: 'drm_0', drama_title: 'Duel', cast_id: 'c_7', kind: 'character', name: 'Rin', thumb_url: null }] }));
  assert.deepEqual(elements.calls.map((c) => c.url), [`${BASE}/dramas/elements?kind=character&q=rin`]);
  assert.ok(elements.out.includes('Rin'));
  const imported = await runCli(['drama', 'import-cast', 'drm_1', 'drm_0', 'c_7'], () => drama());
  assert.deepEqual(imported.calls.map((c) => [c.method, c.url, c.body]), [['PATCH', `${BASE}/dramas/drm_1`, { import_cast: { from_drama_id: 'drm_0', cast_id: 'c_7' } }]]);
});

const publication = (over: Record<string, unknown> = {}) => ({
  object: 'drama_publication', project_id: 'drm_1', publication_id: null, state: null, snapshot_id: null,
  settings: { name: null, slug: null }, public_url: null, has_changes_since_publish: false, review: null,
  visibility: { prompts_visible: true, canvas_visible: true, discoverable: true }, ...over,
});

test('long form: add-scene PATCHes one key and prints the clips job; a project links, clears and seeds; library elements list and import', async () => {
  const added = await runCli(['drama', 'add-scene', 'drm_1', '-p', 'She jumps the gap.', '--seconds', '6', '--after', '2', '--cast', 'c_1,c_2', '--cut'],
    () => ({ ...drama(), added: { episode_id: 'ep_1', clip_id: 'k_9', new_episode: false, became_film: true } }));
  assert.equal(`${added.calls[0].method} ${added.calls[0].url}`, `PATCH ${BASE}/dramas/drm_1`);
  assert.deepEqual(added.calls[0].body, { add_scene: { prompt: 'She jumps the gap.', seconds: 6, after_clip_id: 2, cast_ids: ['c_1', 'c_2'], continues: false } });
  assert.ok(added.out.includes('clips --episode ep_1 --clips k_9'));

  assert.deepEqual(updateBodyFromFlags({ project: 'proj_1' }), { project_id: 'proj_1' });
  assert.deepEqual(updateBodyFromFlags({ project: 'none' }), { project_id: null });
  assert.equal(createSettingsFromFlags({ project: 'proj_1' }).project_id, 'proj_1');
  const cleared = await runCli(['drama', 'update', 'drm_1', '--project', 'none'], () => drama());
  assert.deepEqual(cleared.calls[0].body, { project_id: null });

  const elements = await runCli(['drama', 'elements', '--source', 'library', '--drama', 'drm_1'],
    () => ({ object: 'list', data: [{ source: 'library', element_id: 'el_1', in_linked_project: true, drama_id: '', drama_title: '', cast_id: '', kind: 'prop', name: 'Bike', thumb_url: null }] }));
  assert.deepEqual(elements.calls.map((c) => c.url), [`${BASE}/dramas/elements?source=library&drama_id=drm_1`]);
  assert.ok(elements.out.includes('el_1') && elements.out.includes('import-element'));
  const imported = await runCli(['drama', 'import-element', 'drm_1', 'el_1'], () => drama());
  assert.deepEqual(imported.calls[0].body, { import_cast: { element_id: 'el_1' } });
  await assert.rejects(runCli(['drama', 'elements', '--source', 'elsewhere'], () => ({})), /--source/);
});

test('publication flags: only what is passed is sent, --clear sends null, media refs are typed', async () => {
  assert.deepEqual(await publicationFromFlags({}), {});
  assert.deepEqual(
    await publicationFromFlags({ name: 'Last Duel', tags: 'action, night', cover: 'job:t_1', gallery: 'video:ep_1,poster', showCanvas: 'off', discoverable: 'on', ongoing: 'yes', type: 'Film', clear: 'description,social-post-url' }),
    {
      name: 'Last Duel', tags: ['action', 'night'], cover: { type: 'job', id: 't_1' }, gallery_media: [{ type: 'video', id: 'ep_1' }, { kind: 'poster' }],
      show_canvas: false, is_discoverable: true, is_ongoing: true, type: 'film', description: null, social_post_url: null,
    },
  );
  assert.deepEqual(await publicationFromFlags({ settings: '{"name":"From JSON","tags":["a"]}', name: 'Flag wins' }), { name: 'Flag wins', tags: ['a'] });
  assert.deepEqual(mediaRefFromFlag('media:c_1', '--cover'), { type: 'media', id: 'c_1' });
  assert.throws(() => mediaRefFromFlag('https://x/y.png', '--cover'), /--cover/);
  await assert.rejects(publicationFromFlags({ showPrompts: 'maybe' }), /on or off/);
  await assert.rejects(publicationFromFlags({ type: 'movie' }), /--type/);
  await assert.rejects(publicationFromFlags({ clear: 'everything' }), /--clear/);
});

test('publication reads, saves and previews; publish and unpublish need --yes; review answers on its own routes', async () => {
  const read = await runCli(['drama', 'publication', 'drm_1'], () => publication());
  assert.deepEqual(read.calls.map((c) => `${c.method} ${c.url}`), [`GET ${BASE}/dramas/drm_1/publication`]);
  assert.ok(read.out.includes('not published'));
  const saved = await runCli(['drama', 'publication', 'drm_1', '--name', 'Last Duel', '--clear', 'description'], () => publication());
  assert.equal(`${saved.calls[0].method} ${saved.calls[0].url}`, `PATCH ${BASE}/dramas/drm_1/publication`);
  assert.deepEqual(saved.calls[0].body, { settings: { name: 'Last Duel', description: null } });
  const preview = await runCli(['drama', 'publication', 'drm_1', '--preview', '--tags', 'action'], () => ({ publication: publication(), preview: {}, snapshot: null }));
  assert.equal(`${preview.calls[0].method} ${preview.calls[0].url}`, `POST ${BASE}/dramas/drm_1/publication/preview`);
  assert.deepEqual(preview.calls[0].body, { settings: { tags: ['action'] } });

  await assert.rejects(runCli(['drama', 'publish', 'drm_1'], () => publication()), /--yes/);
  const flagged = publication({ state: 'awaiting_confirm', review: { status: 'awaiting_confirm', flagged: [{ key: 'k', type: 'video', url: 'https://x/t.mp4', label: 'Clip 1', reason: 'Flagged.' }] } });
  const waiting = await runCli(['drama', 'publish', 'drm_1', '--yes', '--show-prompts', 'on', '--show-canvas', 'on', '--discoverable', 'off'], () => flagged);
  assert.equal(`${waiting.calls[0].method} ${waiting.calls[0].url}`, `POST ${BASE}/dramas/drm_1/publish`);
  assert.deepEqual(waiting.calls[0].body, { settings: { show_prompts: true, show_canvas: true, is_discoverable: false } });
  assert.ok(waiting.out.includes('Clip 1') && waiting.out.includes('review drm_1 confirm'));
  const plain = await runCli(['drama', 'publish', 'drm_1', '-y'], () => publication({ state: 'published', public_url: 'https://x/genime/p/last-duel' }));
  assert.deepEqual(plain.calls[0].body, {});
  assert.ok(plain.out.includes('https://x/genime/p/last-duel'));

  for (const answer of ['confirm', 'cancel']) {
    const out = await runCli(['drama', 'review', 'drm_1', answer], () => publication());
    assert.equal(`${out.calls[0].method} ${out.calls[0].url}`, `POST ${BASE}/dramas/drm_1/publication/review/${answer}`);
  }
  await assert.rejects(runCli(['drama', 'review', 'drm_1', 'maybe'], () => publication()), /confirm or cancel/);
  await assert.rejects(runCli(['drama', 'unpublish', 'drm_1'], () => publication()), /--yes/);
  const down = await runCli(['drama', 'unpublish', 'drm_1', '--yes'], () => publication());
  assert.equal(`${down.calls[0].method} ${down.calls[0].url}`, `POST ${BASE}/dramas/drm_1/unpublish`);
});

test('published dramas: the page, comments and related read; react, comment, report and follow each hit one route', async () => {
  const page = await runCli(['drama', 'published', 'last-duel'], () => ({
    publication: { name: 'Last Duel', description: 'A duel.', public_url: null, published_at: null }, authors: [{ name: 'Ada', handle: 'ada' }],
    stats: { studio: 'Genime', credits: 10, generations: 2, models: [{ label: 'Model', percent: 100 }] }, counts: { views: 3, likes: 1, comments: 0 },
  }));
  assert.deepEqual(page.calls.map((c) => `${c.method} ${c.url}`), [`GET ${BASE}/dramas/published/last-duel`]);
  assert.ok(page.out.includes('Last Duel') && page.out.includes('@ada'));
  const comments = await runCli(['drama', 'published', 'last-duel', '--comments', '--sort', 'newest'], () => ({ total: 0, data: [] }));
  assert.equal(comments.calls[0].url, `${BASE}/dramas/published/last-duel/comments?sort=newest`);
  const related = await runCli(['drama', 'published', 'last-duel', '--related', '--filter', 'most_viewed'], () => ({ data: [] }));
  assert.equal(related.calls[0].url, `${BASE}/dramas/published/last-duel/related?filter=most_viewed`);

  const steps: Array<[string[], string, unknown]> = [
    [['react', 'last-duel', 'like'], `POST ${BASE}/dramas/published/last-duel/reaction`, { reaction: 'like' }],
    [['react', 'last-duel', 'none'], `POST ${BASE}/dramas/published/last-duel/reaction`, { reaction: null }],
    [['comment', 'last-duel', 'Loved it.', '--reply-to', 'cm_1'], `POST ${BASE}/dramas/published/last-duel/comments`, { text: 'Loved it.', parent_id: 'cm_1' }],
    [['comment', 'last-duel', '--like', 'cm_1'], `POST ${BASE}/dramas/published/last-duel/comments/cm_1/like`, { on: true }],
    [['comment', 'last-duel', '--unlike', 'cm_1'], `POST ${BASE}/dramas/published/last-duel/comments/cm_1/like`, { on: false }],
    [['comment', 'last-duel', '--delete', 'cm_1', '--yes'], `DELETE ${BASE}/dramas/published/last-duel/comments/cm_1`, undefined],
    [['report', 'last-duel', '-r', 'copyright', '-d', 'mine'], `POST ${BASE}/dramas/published/last-duel/report`, { reason: 'copyright', details: 'mine' }],
    [['follow', 'last-duel'], `POST ${BASE}/dramas/published/last-duel/follow`, { on: true }],
    [['follow', 'last-duel', '--off'], `POST ${BASE}/dramas/published/last-duel/follow`, { on: false }],
  ];
  for (const [argv, route, body] of steps) {
    const out = await runCli(['drama', ...argv], () => ({ reaction: null, likes: 0, liked: false, id: 'cm_2', total: 1, deleted: 1, reported: true, following: false, followers: 0 }));
    assert.equal(`${out.calls[0].method} ${out.calls[0].url}`, route);
    assert.deepEqual(out.calls[0].body, body);
  }
  await assert.rejects(runCli(['drama', 'comment', 'last-duel', '--delete', 'cm_1'], () => ({})), /--yes/);
  await assert.rejects(runCli(['drama', 'comment', 'last-duel'], () => ({})), /comment text/);
  await assert.rejects(runCli(['drama', 'react', 'last-duel', 'love'], () => ({})), /like, dislike or none/);
});

