// The incident timeline (SPEC §3.22): sustained low fps from navigation, its
// recovery, and the evidence that overlaps it. Pure half over built logs,
// then the page half and the pipeline half over fakes. The real browser is
// test/incidents-e2e.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtempSync, readFileSync, existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyzeBoot, createIncidentLog, incidentLines, sampleWindow } from '../src/incidents.js';
import { createIncidentPipeline } from '../src/incident-pipeline.mjs';
import { buildInjectScript } from '../src/attach.mjs';
import { createRecorder } from '../src/recorder.js';

const ORIGIN = 1_700_000_000_000;   // the page's performance.timeOrigin
const PROF = 5_000;                 // the sampler's clock at page time 0, ms

/** rAF stamps from [count, ms, draws] runs, the first at `first`. */
function frames(runs, first = 100) {
  let t = first;
  const out = [[t, 1]];
  for (const [n, ms, draws = 1] of runs) for (let i = 0; i < n; i++) { t += ms; out.push([+t.toFixed(2), draws]); }
  return out;
}
/** A sampler chunk from [fromPageMs, toPageMs, stack] — 10 ms samples; stack leaf first, '(idle)' and co. as in V8. */
function chunk(segs, { offset = PROF } = {}) {
  const nodes = [{ id: 1, callFrame: { functionName: '(root)' }, children: [] }], ids = new Map();
  const nodeOf = (stack) => {
    let parent = nodes[0], path = '';
    for (const name of [...stack].reverse()) {
      path += `/${name}`;
      let n = ids.get(path);
      if (!n) {
        const [fn, line] = name.split(':');
        n = { id: nodes.length + 1, callFrame: { functionName: fn, url: fn.startsWith('(') ? '' : 'http://h/game.js?v=1', lineNumber: line ? line - 1 : 0, columnNumber: 0, scriptId: '7' }, children: [] };
        nodes.push(n); parent.children.push(n.id); ids.set(path, n);
      }
      parent = n;
    }
    return parent.id;
  };
  const samples = [], timeDeltas = [];
  for (const [a, b, stack] of segs) for (let t = a; t < b; t += 10) { samples.push(nodeOf(stack)); timeDeltas.push(10_000); }
  return { nodes, samples, timeDeltas, startTime: (segs[0][0] + offset) * 1000, endTime: (segs.at(-1)[1] + offset) * 1000 };
}
function boot({ rows, end, chunks = [], doc = {}, docs, workers = [] }) {
  const d = { id: 'd', sid: '', top: true, url: 'http://h/game.html?token=secret', timeOrigin: ORIGIN, end, frames: rows, phases: [], vis: [[0, 'visible']], loaf: [], longs: [], marks: [], gpu: [], canvases: 1, loafSupported: true, ...doc };
  return { at: ORIGIN, windowMs: 120_000, docs: docs ?? [d], clocks: new Map([['', PROF - ORIGIN]]),
    chunks: [...chunks.map((profile) => ({ sid: '', kind: 'main', name: 'main', profile })), ...workers.map((profile) => ({ sid: 'w', kind: 'worker', name: 'worker[sim]', profile }))] };
}
// 60 fps to ~1.1 s, 7.7 fps to ~4 s with one 450 ms frame, then 60 fps.
const SLOW = [[60, 16.7], [8, 130], [1, 450], [12, 130], [180, 16.7]];
const FROM = 100 + 60 * 16.7, TO = FROM + 20 * 130 + 450;

test('sustained low fps is one incident: start, worst gap, recovery, before/during/after fps', () => {
  const rows = frames(SLOW);
  const r = analyzeBoot(boot({ rows, end: rows.at(-1)[0] + 5 }));
  assert.equal(r.incidents.length, 1);
  const x = r.incidents[0];
  assert.equal(x.status, 'recovered');
  assert.ok(Math.abs(x.from - FROM) < 0.2 && Math.abs(x.to - TO) < 0.2, `${x.from}–${x.to}`);
  assert.equal(x.worst.ms, 450);
  assert.ok(Math.abs(x.worst.from - (FROM + 8 * 130)) < 0.2);
  assert.equal(Math.round(x.fps.before), 60);
  assert.equal(x.fps.during, +(21 / ((TO - FROM) / 1000)).toFixed(1));
  assert.equal(Math.round(x.fps.after), 60);
  assert.equal(r.boot.to, 100, 'navigation → first frame is its own interval, never fps');
});

test('a single hitch, or a stream of small ones, is not a sustained incident', () => {
  const one = frames([[60, 16.7], [1, 200], [120, 16.7]]);
  assert.deepEqual(analyzeBoot(boot({ rows: one, end: one.at(-1)[0] })).incidents, []);
  const many = frames(Array.from({ length: 10 }, () => [[30, 16.7], [1, 60]]).flat());
  assert.deepEqual(analyzeBoot(boot({ rows: many, end: many.at(-1)[0] })).incidents, []);
});

test('recovery is relative to a real bar, not to 60 fps: 5 fps then a steady 35 has recovered', () => {
  const rows = frames([[20, 200], [150, 28.6]]);
  const x = analyzeBoot(boot({ rows, end: rows.at(-1)[0] })).incidents[0];
  assert.equal(x.status, 'recovered');
  assert.equal(x.fps.before, null, 'slow from its first frame: no before');
  assert.equal(Math.round(x.fps.after), 35);
});

test('a short fast burst inside the interval is not recovery', () => {
  const rows = frames([[60, 16.7], [10, 130], [20, 16.7], [10, 130], [120, 16.7]]);
  const r = analyzeBoot(boot({ rows, end: rows.at(-1)[0] }));
  assert.equal(r.incidents.length, 1);
  assert.ok(r.incidents[0].to > 100 + 60 * 16.7 + 20 * 130);
});

test('an isolated hitch shortly before the slow stretch is not where it starts', () => {
  const rows = frames([[60, 16.7], [1, 90], [10, 16.7], [20, 130], [120, 16.7]]);
  const x = analyzeBoot(boot({ rows, end: rows.at(-1)[0] })).incidents[0];
  assert.ok(Math.abs(x.from - rows[60 + 1 + 10][0]) < 0.2, `${x.from}`);
});

test('no recovery is unresolved, and a page still blocked at the end counts the frame it never drew', () => {
  const rows = frames([[60, 16.7], [20, 130]]);
  const x = analyzeBoot(boot({ rows, end: rows.at(-1)[0] + 20 })).incidents[0];
  assert.equal(x.status, 'unresolved');
  assert.equal(x.fps.after, null);
  const frozen = frames([[60, 16.7]]);
  const y = analyzeBoot(boot({ rows: frozen, end: frozen.at(-1)[0] + 5000 })).incidents[0];
  assert.equal(y.status, 'unresolved');
  assert.equal(y.worst.open, true);
  assert.ok(Math.abs(y.worst.ms - 5000) < 0.2);
  assert.equal(y.fps.during, 0);
});

test('a hidden tab is neither slow nor recovered: the gap is excluded, an incident it cuts is interrupted', () => {
  const rows = [...frames([[60, 16.7]]), ...frames([[120, 16.7]], 9000)];
  const vis = [[0, 'visible'], [1110, 'hidden'], [8990, 'visible']];
  const r = analyzeBoot(boot({ rows, end: rows.at(-1)[0], doc: { vis } }));
  assert.deepEqual(r.incidents, []);
  assert.equal(r.hiddenMs, 7880);
  const slow = [...frames([[60, 16.7], [10, 130]]), ...frames([[120, 16.7]], 9000)];
  const at = slow[70][0] + 5;
  const s = analyzeBoot(boot({ rows: slow, end: slow.at(-1)[0], doc: { vis: [[0, 'visible'], [at, 'hidden'], [8990, 'visible']] } }));
  assert.equal(s.incidents[0].status, 'interrupted');
  assert.equal(s.incidents[0].fps.after, null);
});

test('sampled time is clipped to the interval and partitions it: the blocker leads, the distractors outside it are absent, the rest is said', () => {
  const rows = frames(SLOW);
  const p = chunk([
    [0, 900, ['(idle)']], [900, 1100, ['earlyDistractor:9', 'loop:40']],
    [1100, 3500, ['spin:5', 'terrainHandoff:20', 'loop:40']], [3500, 3700, ['hud:12', 'loop:40']], [3700, 3800, ['(garbage collector)']], [3800, 3900, ['(program)']],
    [3900, 4300, ['(idle)']], [4300, 4600, ['lateDistractor:15', 'loop:40']],
  ]);
  const x = analyzeBoot(boot({ rows, end: rows.at(-1)[0], chunks: [p] })).incidents[0];
  const s = x.evidence.sampled;
  assert.equal(s.top[0].fn, 'spin');
  assert.deepEqual(s.top[0].via.map((v) => v.fn), ['terrainHandoff', 'loop'], 'the named callback is on the path');
  assert.equal(s.top[0].line, 5);
  assert.ok(Math.abs(s.top[0].ms - 2400) <= 10);
  assert.ok(!s.top.some((f) => /Distractor/.test(f.fn)));
  const parts = s.jsMs + s.nativeMs + s.gcMs + s.idleMs + s.recorderMs + s.wrappedGLMs + s.unsampledMs;
  assert.ok(Math.abs(parts - (x.to - x.from)) < 1, `parts ${parts} sum to the interval ${x.to - x.from}`);
  assert.equal(x.evidence.verdict.kind, 'main-thread-js');
});

test('a sample cannot stand for a stretch the sampler missed', () => {
  const p = chunk([[0, 100, ['work:1']]]);
  p.timeDeltas[5] = 2_000_000;   // a 2 s hole before one sample
  p.endTime += 1_990_000;
  const w = sampleWindow([p], PROF, PROF + 2090, 10);
  assert.ok(w.jsMs <= 200, `${w.jsMs} ms credited`);
});

test('an idle main thread blames nothing: not the worker busy beside it, not the GPU, not the network', () => {
  const rows = frames(SLOW);
  const r = analyzeBoot(boot({ rows, end: rows.at(-1)[0], chunks: [chunk([[0, 6000, ['(idle)']]])], workers: [chunk([[0, 6000, ['step:3']]])],
    doc: { gpu: [[1500, 400, 'queue']] } }));
  const e = r.incidents[0].evidence;
  assert.equal(e.verdict.kind, 'idle');
  assert.match(e.verdict.text, /not blocked by script/);
  assert.equal(e.workers[0].name, 'worker[sim]');
  const text = incidentLines({ boots: [r] }).join('\n');
  assert.match(text, /worker\[sim\].*in parallel/);
  assert.match(text, /submit→done/);
  assert.doesNotMatch(text, /caused by (the )?(worker|gpu|network)/i);
});

test('missing samples are said, never filled: no clock mapping, and a mostly unsampled interval', () => {
  const rows = frames(SLOW);
  const b = boot({ rows, end: rows.at(-1)[0], chunks: [chunk([[0, 6000, ['work:3']]])] });
  b.clocks.clear();
  const e = analyzeBoot(b).incidents[0].evidence;
  assert.equal(e.sampled, null);
  assert.equal(e.verdict.kind, 'unknown');
  const f = analyzeBoot(boot({ rows, end: rows.at(-1)[0], chunks: [chunk([[1200, 1500, ['work:3']]])] })).incidents[0].evidence;
  assert.equal(f.verdict.kind, 'unknown');
  assert.ok(f.sampled.unsampledMs > 2000);
});

test('measured evidence: scripts are clipped and grouped, long frames\' other time is separate, marks and links that overlap are listed', () => {
  const rows = frames(SLOW);
  const s = (t, ms, fn) => [t, ms, 'FrameRequestCallback', 'user-callback', 'http://h/game.js?v=1', fn, 50, 0];
  const loaf = [
    [FROM - 100, 150, 100, 0, 0, [s(FROM - 100, 140, 'loop')]],          // 40 ms of it inside
    [FROM + 200, 130, 80, 0, 0, [s(FROM + 200, 60, 'loop'), s(FROM + 262, 50, 'onMessage')]],
    [TO + 500, 90, 40, 0, 0, [s(TO + 500, 90, 'late')]],
  ];
  const x = analyzeBoot(boot({ rows, end: rows.at(-1)[0], doc: { loaf, marks: [['mark', 'handoff', FROM + 10, 0], ['mark', 'later', TO + 900, 0]], gpu: [[FROM + 20, 12, 'linkProgram']], phases: [[0, 'boot'], [FROM + 1000, 'match']] } })).incidents[0];
  const m = x.evidence.measured;
  assert.deepEqual(m.scripts.map((r) => [r.fn, Math.round(r.ms), r.count]), [['loop', 100, 2], ['onMessage', 50, 1]]);
  assert.equal(Math.round(m.longFrameMs), 180);
  assert.equal(Math.round(m.otherMs), 30);
  assert.deepEqual(m.marks.map((k) => k.name), ['handoff']);
  assert.deepEqual(m.gpuCalls.map((g) => [g.fn, g.count]), [['linkProgram', 1]]);
  assert.deepEqual(x.phases.map((p) => p.phase), ['match', 'boot']);
});

test('the frame that drew is the game; the page around it is listed, not measured; each clock is its own', () => {
  const game = frames(SLOW), host = Array.from({ length: 300 }, (_, i) => [100 + i * 16.7, 0]);
  const base = boot({ rows: game, end: game.at(-1)[0] }).docs[0];
  const docs = [{ ...base, id: 'host', url: 'http://h/portal?u=me', frames: host, canvases: 0 },
    { ...base, id: 'game', top: false, timeOrigin: ORIGIN + 700, url: 'http://h/game.html#x' }];
  // The blocker sits at the GAME's clock: 700 ms later on the sampler's.
  const p = chunk([[0, 700 + FROM, ['wrongClock:1']], [700 + FROM, 700 + TO, ['terrainHandoff:20']], [700 + TO, 8000, ['(idle)']]]);
  const b = { ...boot({ rows: game, end: 1, chunks: [p] }), docs };
  const r = analyzeBoot(b);
  assert.equal(r.doc.url, 'http://h/game.html');
  assert.equal(r.doc.frame, 'iframe');
  assert.match(r.doc.why, /draw/);
  assert.equal(r.others[0].url, 'http://h/portal', 'query and hash are never kept');
  assert.deepEqual(r.incidents[0].evidence.sampled.top.map((f) => f.fn).slice(0, 1), ['terrainHandoff']);
  assert.ok(r.incidents[0].evidence.sampled.top[0].share > 0.98);
  assert.equal(analyzeBoot(b, { frame: 'portal' }).doc.url, 'http://h/portal');
  assert.match(analyzeBoot(b, { frame: 'nope' }).diagnostics.join(' '), /no frame matches/);
});

test('a page that animates but does not draw is said, not called slow; one that never draws says its fps is the browser\'s', () => {
  const rows = [...frames([[60, 16.7]])];
  let t = rows.at(-1)[0];
  for (let i = 0; i < 180; i++) { t += 16.7; rows.push([t, i % 8 === 0 ? 1 : 0]); }
  for (let i = 0; i < 90; i++) { t += 16.7; rows.push([t, 1]); }
  const r = analyzeBoot(boot({ rows, end: t }));
  assert.deepEqual(r.incidents, []);
  assert.equal(r.drawGaps.length, 1);
  assert.ok(r.drawGaps[0].drawnFps < 9);
  const still = frames([[200, 16.7, 0]]).map(([a]) => [a, 0]);
  const q = analyzeBoot(boot({ rows: still, end: still.at(-1)[0], doc: { canvases: 0 } }));
  assert.match(q.diagnostics.join(' '), /no WebGL\/WebGPU draw/);
  assert.deepEqual(q.drawGaps, []);
});

test('diagnostics are actionable: no recorder, no frames, hidden throughout', () => {
  assert.match(createIncidentLog().result().diagnostics.join(' '), /never armed.*--port/s);
  const none = analyzeBoot(boot({ rows: [], end: 4000 }));
  assert.equal(none.incidents[0].status, 'unresolved');
  assert.equal(none.incidents[0].kind, 'no-first-frame');
  const hid = analyzeBoot(boot({ rows: [], end: 4000, doc: { vis: [[0, 'hidden']] } }));
  assert.deepEqual(hid.incidents, []);
  assert.match(hid.diagnostics.join(' '), /hidden for the whole/);
});

test('the text names file:line:function, says estimate vs measured, and a map turns it to source', () => {
  const rows = frames(SLOW);
  const r = analyzeBoot(boot({ rows, end: rows.at(-1)[0], chunks: [chunk([[0, 1100, ['(idle)']], [1100, 4200, ['terrainHandoff:20', 'loop:40']]])] }));
  const text = incidentLines({ boots: [r] }).join('\n');
  assert.match(text, /game\.js:20 terrainHandoff/);
  assert.match(text, /← loop game\.js:40/);
  assert.match(text, /estimate/);
  assert.match(text, /recovered/);
  const maps = [{ file: 'game.js', sm: { original: (line) => (line === 20 ? { file: 'src/terrain.ts', line: 311, name: 'buildTerrain' } : null) } }];
  assert.match(incidentLines({ boots: [r] }, { maps }).join('\n'), /src\/terrain\.ts:311 terrainHandoff/);
  assert.doesNotMatch(text, /secret/);
});

test('in a bundle: the column is given with a hint, and a map replaces a one-letter name everywhere, the verdict included', () => {
  const rows = frames(SLOW), p = chunk([[0, 1100, ['(idle)']], [1100, 4200, ['w']]]);
  p.nodes.at(-1).callFrame.columnNumber = 42;
  const r = analyzeBoot(boot({ rows, end: rows.at(-1)[0], chunks: [p] }));
  assert.match(incidentLines({ boots: [r] }).join('\n'), /game\.js:1:42 w[\s\S]*add --map/);
  const text = incidentLines({ boots: [r] }, { maps: [{ file: 'game.js', sm: { original: () => ({ file: 'src/a.ts', line: 7, name: 'buildChunk' }) } }] }).join('\n');
  assert.match(text, /src\/a\.ts:7 buildChunk/);
  assert.match(text, /most of it in buildChunk/);
});

test('the log is bounded, and a navigation starts a new boot without losing the last', () => {
  const log = createIncidentLog({ windowMs: 1000 });
  for (let b = 0; b < 8; b++) {
    log.armed({ doc: `d${b}`, top: true, url: 'http://h/', timeOrigin: ORIGIN + b * 5000 }, {});
    log.add({ doc: `d${b}`, frames: frames([[50, 16.7]]), vis: [[0, 'visible']] });
  }
  assert.ok(log.result({ now: ORIGIN + 40_000 }).boots.length <= 5);
  for (let i = 0; i < 500; i++) log.chunk(chunk([[0, 1000, ['w:1']]]), {});
  assert.ok(log.samplesHeld <= 60_000);
});

// ── The page half ───────────────────────────────────────────────────────────
function page(opts, { child = false, hidden = false, globals = {} } = {}) {
  const rafs = [], emitted = [], docL = {};
  let now = 0;
  const ctx = {
    requestAnimationFrame: (cb) => rafs.push(cb), PerformanceObserver: class { observe() {} },
    performance: { now: () => now, timeOrigin: ORIGIN }, location: { href: 'http://h/g.html' },
    document: { visibilityState: hidden ? 'hidden' : 'visible', addEventListener: (e, f) => (docL[e] ??= []).push(f), querySelectorAll: () => [{}] },
    __sloptimizeEmit: (j) => emitted.push(JSON.parse(j)), Error, JSON, Math, Float64Array, Date, String,
  };
  Object.assign(ctx, globals);
  if (child) ctx.parent = {};
  vm.createContext(ctx);
  vm.runInContext(buildInjectScript(opts), ctx);
  return { ctx, emitted, frame: (dt) => { now += dt; const cb = rafs.pop(); rafs.length = 0; cb(now); },
    vis: (s) => { ctx.document.visibilityState = s; for (const f of docL.visibilitychange) f(); }, logs: () => emitted.filter((r) => r.type === 'incident-log') };
}

test('the page logs every frame stamp in batches until its window closes, then stops', () => {
  const p = page({ incidentMs: 3000 });
  for (let i = 0; i < 300; i++) p.frame(16);
  const rows = p.logs().flatMap((r) => r.frames ?? []);
  assert.ok(p.logs().length <= 8, `${p.logs().length} batches`);
  assert.equal(rows.length, 187, 'every frame to 3 s and none after');
  assert.deepEqual(rows[0], [16, 0]);
  assert.equal(p.logs()[0].vis[0][1], 'visible');
  const armed = p.emitted.find((r) => r.type === 'armed');
  assert.equal(armed.timeOrigin, ORIGIN);
  assert.notEqual(armed.top, false);
  assert.equal(page({ incidentMs: 3000 }, { child: true }).emitted.find((r) => r.type === 'armed').top, false);
});

test('without the option the page sends no incident log, and a flush closes an open one with its end', () => {
  const off = page({});
  for (let i = 0; i < 100; i++) off.frame(16);
  assert.equal(off.logs().length, 0);
  const p = page({ incidentMs: 60_000 });
  p.frame(16); p.vis('hidden'); p.vis('visible'); p.frame(16);
  p.ctx.__sloptimizeFlush();
  assert.equal(p.logs().at(-1).end, 32);
  assert.deepEqual(p.logs().flatMap((r) => r.vis ?? []).map((v) => v[1]), ['visible', 'hidden', 'visible']);
});

// ── The pipeline half ───────────────────────────────────────────────────────
const tmp = () => mkdtempSync(join(tmpdir(), 'slop-inc-'));

test('a child frame arming does not reset the page: its records move to the page clock and its host\'s duplicate hitches are dropped', async () => {
  const dir = tmp();
  const p = createIncidentPipeline({ dir, send: async () => ({}), log: () => {}, session: 'S', incidents: { windowMs: 60_000 } });
  await p.onRecord({ type: 'armed', doc: 'top', top: true, timeOrigin: ORIGIN, url: 'http://h/' }, { ctx: 1 });
  await p.onRecord({ type: 'armed', doc: 'kid', top: false, timeOrigin: ORIGIN + 400, url: 'http://h/g' }, { ctx: 2 });
  await p.onRecord({ type: 'incident-log', doc: 'kid', frames: [[10, 3], [20, 3]] }, { ctx: 2 });
  const hitch = (span) => ({ type: 'hitch', at: new Date().toISOString(), frameMs: 60, frameSpan: span, classification: [{ guess: 'long-script' }] });
  await p.onRecord(hitch([1400, 1460]), { ctx: 1 });
  await p.onRecord(hitch([1000, 1060]), { ctx: 2 });
  const recs = readFileSync(join(dir, 'perf.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(recs.filter((r) => r.type === 'hitch').map((r) => r.frameSpan), [[1400, 1460]]);
  assert.ok(!recs.some((r) => r.type === 'incident-log'), 'raw frames never reach the ledger');
});

test('an out-of-process iframe gets the recorder and a sampler before it runs, and is always released', async () => {
  const calls = [];
  const sendTo = async (sid, m, a) => { calls.push([m, a]); return m === 'Profiler.stop' ? { profile: chunk([[0, 100, ['w:1']]]) } : m === 'Runtime.evaluate' ? { result: { value: 5 } } : {}; };
  const p = createIncidentPipeline({ dir: tmp(), send: async () => ({}), sendTo, log: () => {}, incidents: { windowMs: 60_000, source: 'RECORDER' } });
  await p.start();
  p.onEvent('Target.attachedToTarget', { sessionId: 'f', targetInfo: { type: 'iframe', url: 'https://game.example/x?k=1' }, waitingForDebugger: true });
  await new Promise((r) => setTimeout(r, 10));
  const names = calls.map(([m]) => m);
  assert.ok(names.indexOf('Page.addScriptToEvaluateOnNewDocument') >= 0 && names.includes('Profiler.start'));
  assert.equal(names.at(-1), 'Runtime.runIfWaitingForDebugger');
  assert.equal(calls.find(([m]) => m === 'Page.addScriptToEvaluateOnNewDocument')[1].source, 'RECORDER');
  await p.stop();
});

test('a page that never answers the stop still leaves its timeline on disk', async () => {
  const dir = tmp();
  const p = createIncidentPipeline({ dir, send: () => new Promise(() => {}), log: () => {}, session: 'S', incidents: { windowMs: 60_000 } });
  await p.onRecord({ type: 'armed', doc: 'd', timeOrigin: Date.now() - 4000, url: 'http://h/' }, {});
  await p.onRecord({ type: 'incident-log', doc: 'd', frames: frames([[20, 16.7]]), vis: [[0, 'visible']] }, {});
  void p.stop();
  await new Promise((r) => setTimeout(r, 20));
  const saved = JSON.parse(readFileSync(join(dir, 'incidents', 'S.json'), 'utf8'));
  assert.equal(saved.boots[0].incidents[0].status, 'unresolved');
});

test('an old host (no incidents option) writes no incident file', async () => {
  const dir = tmp();
  const p = createIncidentPipeline({ dir, send: async () => ({}), log: () => {}, session: 'S' });
  await p.start(); await p.onRecord({ type: 'armed', url: 'http://h/' }); await p.stop();
  assert.ok(!existsSync(join(dir, 'incidents')));
});

// ── The CLI and tier 1 ──────────────────────────────────────────────────────
const cli = (...a) => spawnSync(process.execPath, [fileURLToPath(new URL('../bin/sloptimize.mjs', import.meta.url)), ...a], { encoding: 'utf8' });

test('sloptimize incidents reads the newest saved timeline; none is exit 4 with the command to run', () => {
  const dir = tmp();
  const none = cli('incidents', '--dir', dir);
  assert.equal(none.status, 4);
  assert.match(none.stdout, /sloptimize incidents --launch/);
  mkdirSync(join(dir, 'incidents'));
  const rows = frames(SLOW);
  writeFileSync(join(dir, 'incidents', 'S.json'), JSON.stringify({ v: 1, session: 'S', at: new Date().toISOString(), boots: [analyzeBoot(boot({ rows, end: rows.at(-1)[0] }))], diagnostics: [] }));
  assert.equal(readdirSync(join(dir, 'incidents')).length, 1);
  const got = cli('incidents', '--dir', dir);
  assert.equal(got.status, 0);
  assert.match(got.stdout, /recovered/);
  assert.equal(JSON.parse(cli('incidents', '--json', '--dir', dir).stdout).boots[0].incidents.length, 1);
  assert.equal(cli('incidents', '--launch', 'http://x', '--duration', 'soon', '--dir', dir).status, 2);
});

test('tier 1: recorder.incidents() reads the same intervals off its ring, and mints nothing', () => {
  let t = 0;
  const r = createRecorder({ now: () => t });
  for (const [n, ms] of [[60, 17], [20, 130], [120, 17]]) for (let i = 0; i < n; i++) { t += ms; r.frame({ frameMs: ms, phase: 'x' }); }
  const before = r.drainRecords({ final: true }).length;
  const got = r.incidents();
  assert.equal(got.length, 1);
  assert.equal(got[0].status, 'recovered');
  assert.equal(got[0].worst.ms, 130);
  assert.equal(r.drainRecords({ final: true }).length, 0);
  assert.ok(before >= 0);
});

test('slow GL calls preserve receiver, result and throw, skip fast and nested calls, cap stacks and exclude payloads', () => {
  let t = 0, calls = 0;
  const payload = { private: 'never-serialize', toJSON() { throw Error(); } };
  class GL {
    getParameter() { calls++; t += 10; return this; }
    texImage2D(data) { assert.equal(data, payload); return this.getParameter(); }
    finish() { t++; }
    readPixels() { t += 20; throw payload; }
  }
  class Canvas { getContext() { t += 200; return new GL(); } }
  const p = page({ incidentMs: 3000 }, { globals: { WebGL2RenderingContext: GL, HTMLCanvasElement: Canvas,
    performance: { now: () => t, timeOrigin: ORIGIN } } });
  const canvas = new Canvas();
  canvas.getContext('2d');
  const gl = canvas.getContext('webgl2');
  gl.finish();
  assert.equal(gl.texImage2D(payload), gl);
  assert.throws(() => gl.readPixels(), (e) => e === payload);
  for (let i = 0; i < 70; i++) gl.getParameter();
  assert.equal(calls, 71);
  p.ctx.__sloptimizeFlush();
  const log = p.logs().at(-1);
  assert.equal(log.gpu.length, 64);
  assert.equal(log.dropped, 9);
  assert.deepEqual(log.gpu.slice(0, 3).map(([, d, fn]) => [fn, d]), [['getContext.webgl2', 200], ['texImage2D', 10], ['readPixels', 20]]);
  assert.doesNotMatch(JSON.stringify(log), /never-serialize/);
});

test('LoAF entry covers inner samples only in its window, native gaps stay unnamed and GL wall is clipped', () => {
  const rows = frames(SLOW);
  const doc = { loaf: [[1200, 300, 0, 0, 0, [[1200, 200, 'onmessage', 'event-listener', 'game.js', 'wrapper', 1, 0]]]],
    gpu: [[1, 20, 'finish', []], [1000, 300, 'texImage2D', ['http://h/game.js:2:3']]] };
  const chunks = [chunk([[1100, 1200, ['distractor']], [1200, 1320, ['inner', 'wrapper']], [1320, 1400, ['(program)']], [1400, 1800, ['later']]])];
  const b = boot({ rows, end: rows.at(-1)[0], doc, chunks });
  const m = analyzeBoot(b).incidents[0].evidence.measured;
  const r = m.scripts[0];
  assert.equal(r.role, 'entry-point');
  assert.deepEqual(r.overlappingSamples.top.map((f) => f.fn), ['inner']);
  assert.equal(r.overlappingSamples.nativeMs, 80);
  assert.equal(m.gpuCalls.length, 1);
  assert.equal(m.gpuCalls[0].ms, 198);
  assert.equal(m.scriptMs, 200);
  b.clocks.clear();
  const e = analyzeBoot(b).incidents[0].evidence;
  assert.equal(e.measured.scripts[0].overlappingSamples, null);
  assert.equal(e.verdict.kind, 'unknown');
});

test('a slow sustained improvement remains unresolved at 24, a frozen tail has none', () => {
  const rows = frames([[24, 50], [1, 1700], [40, 58]]);
  const b = boot({ rows, end: rows.at(-1)[0] });
  const r = analyzeBoot(b);
  assert.equal(r.barFps, 24);
  assert.equal(r.incidents[0].status, 'unresolved');
  assert.equal(r.incidents[0].localImprovement.sustainedFps, 17.2);
  assert.equal(analyzeBoot(b, { belowFps: 16 }).incidents[0].status, 'recovered');
  const frozen = analyzeBoot(boot({ rows, end: rows.at(-1)[0] + 3000 }));
  assert.equal(frozen.incidents[0].localImprovement, null);
});

test('light capture injects child frames and resumes workers without any profiler', async () => {
  const calls = [];
  const send = async (m) => { calls.push(m); return {}; };
  const p = createIncidentPipeline({ dir: tmp(), send, sendTo: (_, m) => send(m), log: () => {}, incidents: { light: true, source: 'RECORDER' } });
  await p.start();
  for (const type of ['iframe', 'worker']) p.onEvent('Target.attachedToTarget', { sessionId: type, targetInfo: { type }, waitingForDebugger: true });
  await new Promise((resolve) => setImmediate(resolve));
  await p.stop();
  assert.ok(calls.includes('Page.addScriptToEvaluateOnNewDocument'));
  assert.equal(calls.filter((m) => m === 'Runtime.runIfWaitingForDebugger').length, 2);
  assert.ok(!calls.some((m) => m.startsWith('Profiler.')));
});

test('GL stack retains line and column only on sanitized source locations, light leaves queries alone', () => {
  let t = 0;
  class GL { clientWaitSync() { t += 30; } }
  const original = GL.prototype.clientWaitSync;
  const globals = { WebGL2RenderingContext: GL, performance: { now: () => t, timeOrigin: ORIGIN } };
  page({ incidentMs: 1000, light: true }, { globals });
  assert.equal(GL.prototype.clientWaitSync, original);
  const p = page({ incidentMs: 1000 }, { globals });
  vm.runInContext('new WebGL2RenderingContext().clientWaitSync()', p.ctx,
    { filename: 'http://user:password@h/bundle.js?token=private#fragment' });
  p.ctx.__sloptimizeFlush();
  const [row] = p.logs().at(-1).gpu;
  assert.match(row[3][0], /^http:\/\/h\/bundle.js:1:\d+$/);
  assert.doesNotMatch(JSON.stringify(row), /password|private|fragment/);
});

test('GL wrapper samples split at exact interval edges, preserving recorder work, other leaves and holes', () => {
  const rows = frames([[1, 1000], [90, 16]]);
  const p = chunk([[100, 700, ['sloptimizeGLCall']], [700, 750, ['flush']],
    [750, 800, ['app', 'sloptimizeGLCall']], [800, 850, ['(program)']],
    [850, 900, ['(idle)']], [900, 1000, ['sloptimizeGLCall']]]);
  for (const { callFrame: f } of p.nodes) {
    if (['sloptimizeGLCall', 'flush'].includes(f.functionName)) f.url = 'sloptimize-recorder.js';
  }
  const gpu = [[305, 80, 'nested', []], [105, 809, 'getContext.webgl2', ['http://h/game.js:1:2']],
    [1000, 100, 'readPixels', []], [950, 50, 'queue'], [925, 40, 'createShaderModule']];
  const loaf = [[100, 1000, 0, 0, 0, [[100, 1000, 'onmessage', 'event-listener', 'game.js', 'entry', 1, 0]]]];
  const b = boot({ rows, end: rows.at(-1)[0], chunks: [p], doc: { gpu, loaf } });
  const x = analyzeBoot(b).incidents[0];
  const s = x.evidence.sampled;
  // [105,700) and [900,914) only. The nested interval is already covered.
  assert.equal(s.wrappedGLMs, 609);
  assert.equal(s.recorderMs, 141);
  assert.equal(s.jsMs, 50);
  assert.equal(s.nativeMs, 50);
  assert.equal(s.idleMs, 50);
  assert.equal(s.unsampledMs, 100);
  assert.equal(x.evidence.verdict.kind, 'wrapped-gl');
  assert.equal(x.evidence.measured.scripts[0].overlappingSamples.wrappedGLMs, 609);
  b.docs[0].gpu = [[700, 200, 'finish', []]];
  const separate = analyzeBoot(b).incidents[0].evidence.sampled;
  assert.equal(separate.wrappedGLMs, 0);
  assert.equal(separate.recorderMs, 750);
});

test('worst gap carries only intersecting GL wall time even with missing or mismatched sampler clocks', () => {
  const rows = frames([[1, 1000], [90, 16]]);
  const gpu = [[0, 100, 'early', []], [80, 775, 'getContext.webgl2', ['http://h/game.js:5:2']], [1100, 30, 'late', []]];
  const b = boot({ rows, end: rows.at(-1)[0], chunks: [chunk([[100, 1100, ['unrelated']]])], doc: { gpu } });
  b.clocks.set('', PROF - ORIGIN + 5000);
  const x = analyzeBoot(b).incidents[0];
  assert.equal(x.evidence.sampled.unsampledMs, 1000);
  assert.equal(x.evidence.sampled.wrappedGLMs, 0);
  assert.equal(x.worst.sampled, null);
  assert.deepEqual(x.worst.slowWebGL, [{ fn: 'getContext.webgl2', at: 80, ms: 775, overlapMs: 755, stack: ['http://h/game.js:5:2'] }]);
  b.clocks.clear();
  const r = analyzeBoot(b);
  assert.equal(r.incidents[0].evidence.sampled, null);
  assert.deepEqual(r.incidents[0].worst.slowWebGL, x.worst.slowWebGL);
  assert.match(incidentLines({ boots: [r] }).join('\n'), /755 ms of 775 ms wall overlaps gap/);
});

test('iframe viewport comes from the flushed document, with explicit null before layout', () => {
  const p = page({ incidentMs: 5000 }, { child: true, globals: { innerWidth: 0, innerHeight: 0 } });
  const log = createIncidentLog();
  log.armed(p.emitted.find((r) => r.type === 'armed'), { sid: 'frame' });
  p.frame(510);
  log.add(p.logs().at(-1));
  assert.equal(log.result().boots[0].viewport, null);
  p.ctx.innerWidth = 710;
  p.ctx.innerHeight = 419;
  p.ctx.__sloptimizeFlush();
  log.add(p.logs().at(-1));
  assert.deepEqual(log.result().boots[0].viewport, [710, 419]);
});

test('live hitch reports direct overlap on the iframe clock before moving the span', async () => {
  const logs = [];
  const p = createIncidentPipeline({ dir: tmp(), log: (s) => logs.push(s), send: async () => ({}), incidents: {} });
  await p.onRecord({ type: 'armed', doc: 'top', timeOrigin: ORIGIN }, { ctx: 1 });
  await p.onRecord({ type: 'armed', doc: 'child', timeOrigin: ORIGIN + 2000, top: false }, { ctx: 2 });
  await p.onRecord({ type: 'incident-log', doc: 'child', gpu: [[300, 500, 'texImage2D', []]] }, { ctx: 2 });
  await p.onRecord({ type: 'hitch', frameSpan: [250, 750], frameMs: 500, classification: [{ guess: 'long-script' }] }, { ctx: 2 });
  assert.match(logs.join('\n'), /texImage2D overlaps 450ms wall/);
  assert.doesNotMatch(logs.join('\n'), /top: unattributed/);
});
