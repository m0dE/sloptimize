// ============================================================
// incidents.js — the incident timeline from navigation (SPEC §3.22)
// ============================================================
// What an attached run knows about the first seconds of a page, joined on
// one clock: every frame's stamp, the sampler's chunks, long animation
// frames, marks, graphics-API calls and workers. Three rules keep it honest:
//   · SAMPLED time is an estimate and partitions the interval — named JS +
//     native + GC + idle + recorder + wrapped GL + unsampled = its length. MEASURED
//     time (long-animation-frame scripts, link calls, performance.measure)
//     is a second view of the SAME wall time, printed apart, never added.
//   · What merely overlaps — a busy worker, a GPU queue, a mark — is listed
//     as overlapping. An idle main thread is reported as idle, cause unknown.
//   · Each document has its own performance.now(); each renderer process its
//     own sampler. Everything goes through performance.timeOrigin and that
//     process's mapping, and with no mapping there is no sampled evidence.
import { hotLines } from './runs.js';
import { slowIntervals, slowBar, localImprovement, fpsIn } from './slow-intervals.js';

/** The injected recorder's script name (attach.mjs sourceURL): its own time is counted apart. */
export const RECORDER_URL = 'sloptimize-recorder.js';
export const isGLWrapper = (f) => f?.url === RECORDER_URL && f.functionName === 'sloptimizeGLCall';
/** How long after a navigation attach keeps the raw timeline, by default. */
export const INCIDENT_WINDOW_MS = 120_000;
const BEFORE_MS = 2000, AFTER_MS = 3000;
/** A mark just outside an edge is about that edge ("terrain ready" lands a frame after the last slow one). */
const MARK_EDGE_MS = 50;
const MAX_BOOTS = 5, MAX_DOCS = 32, MAX_SAMPLES = 60_000, MAX_FRAMES = 40_000, MAX_ROWS = 2000;
const LEAF = { '(idle)': 'idleMs', '(program)': 'nativeMs', '(garbage collector)': 'gcMs' };

const r1 = (x) => +x.toFixed(1);
/** A URL without its query, hash or credentials: they carry tokens, and name nothing here. */
export function cleanUrl(u) {
  const s = String(u ?? '');
  if (/^data:/i.test(s)) return 'data:';
  return s.replace(/[?#].*$/s, '').replace(/^([a-z][\w+.-]*:\/\/)[^/@]*@/i, '$1').slice(0, 300);
}

/**
 * Where a thread's sampled time went in [lo, hi] (sampler clock, ms). A
 * sample covers the time since the one before it, clipped to the interval —
 * and never more than a few sampling periods: a hole is unsampled time.
 */
export function sampleWindow(profiles, lo, hi, intervalMs = 10, limit = 6, glSpans = []) {
  const cap = Math.max(50, 5 * intervalMs);
  const out = { jsMs: 0, nativeMs: 0, gcMs: 0, idleMs: 0, recorderMs: 0, wrappedGLMs: 0, unsampledMs: 0, top: [], functions: 0 };
  const rows = new Map();
  for (const p of profiles) {
    if (!p?.nodes || !(p.endTime / 1000 > lo) || !(p.startTime / 1000 < hi)) continue;
    const byId = new Map(p.nodes.map((n) => [n.id, n])), parent = new Map();
    for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n);
    const ms = new Map(), kept = new Map(), total = new Map();
    let t = p.startTime / 1000, last = t;
    for (let i = 0; i < p.samples.length; i++) {
      const id = p.samples[i];
      t += (p.timeDeltas[i] ?? 0) / 1000;
      total.set(id, (total.get(id) ?? 0) + 1);
      const a = Math.max(last, t - cap, lo), b = Math.min(t, hi);   // V8 may order two samples backwards: `last` only rises
      last = Math.max(last, t);
      let d = b - a;
      // Split only this leaf's covered interval. Never take wall time from
      // another sample, a recorder helper or an unsampled gap.
      if (d > 0 && glSpans.length && isGLWrapper(byId.get(id)?.callFrame)) {
        for (const [start, end] of glSpans) {
          if (start >= b) break;
          const inside = overlap(a, b, start, end);
          out.wrappedGLMs += inside;
          d -= inside;
        }
      }
      if (d > 0) { ms.set(id, (ms.get(id) ?? 0) + d); kept.set(id, (kept.get(id) ?? 0) + 1); }
    }
    for (const [id, d] of ms) {
      const n = byId.get(id), f = n?.callFrame;
      if (!f) continue;
      const other = LEAF[f.functionName] ?? (f.functionName === '(root)' || (!f.functionName && !f.url) ? 'nativeMs' : f.url === RECORDER_URL ? 'recorderMs' : null);
      if (other) { out[other] += d; continue; }
      out.jsMs += d;
      const line = (f.lineNumber ?? 0) + 1, col = f.columnNumber ?? 0, key = `${f.functionName}\t${f.url}\t${line}\t${col}`;
      const r = rows.get(key) ?? rows.set(key, { fn: f.functionName || '(anonymous)', url: cleanUrl(f.url), line, col, ms: 0, best: 0, via: [], ticks: new Map() }).get(key);
      r.ms += d;
      if (d > r.best) { r.best = d; r.via = callers(n, parent); }
      const share = kept.get(id) / total.get(id);
      for (const x of n.positionTicks ?? []) r.ticks.set(x.line, (r.ticks.get(x.line) ?? 0) + x.ticks * share);
    }
  }
  const known = out.jsMs + out.nativeMs + out.gcMs + out.idleMs + out.recorderMs + out.wrappedGLMs;
  out.unsampledMs = Math.max(0, hi - lo - known);
  for (const k of Object.keys(LEAF).map((n) => LEAF[n]).concat('jsMs', 'recorderMs', 'wrappedGLMs', 'unsampledMs')) out[k] = r1(out[k]);
  out.functions = rows.size;
  out.top = [...rows.values()].sort((a, b) => b.ms - a.ms).slice(0, limit).map(({ best, ticks, ...r }) => {
    const lines = hotLines(ticks, r.line);
    return { ...r, ms: r1(r.ms), share: +(r.ms / (hi - lo)).toFixed(3), ...(lines.length ? { lines } : {}) };
  });
  return out;
}
/** Who called it: the two nearest named callers, and the outermost — the callback the browser ran. */
function callers(node, parent) {
  const all = [];
  for (let n = parent.get(node.id); n; n = parent.get(n.id)) {
    const f = n.callFrame;
    if (f.functionName === '(root)' || f.url === RECORDER_URL) continue;
    all.push({ fn: f.functionName || '(anonymous)', url: cleanUrl(f.url), line: (f.lineNumber ?? 0) + 1, col: f.columnNumber ?? 0 });
  }
  return all.length <= 3 ? all : [...all.slice(0, 2), { ...all.at(-1), skipped: all.length - 3 }];
}

const overlap = (a, b, lo, hi) => Math.max(0, Math.min(b, hi) - Math.max(a, lo));

/** Direct synchronous calls on the document clock, independent of sampling. */
export function glOverlaps(doc, from, to) {
  const hits = [];
  for (const [at, ms, fn, stack] of doc.gpu) {
    if (!stack) continue;
    const overlapMs = overlap(at, at + ms, from, to);
    if (overlapMs > 0) hits.push({ fn, at: r1(at), ms: r1(ms), overlapMs: r1(overlapMs), stack });
  }
  return hits.sort((a, b) => b.overlapMs - a.overlapMs);
}

// Union on the selected renderer's sampler clock. Nested calls count once.
function glIntervals(doc, off) {
  const spans = [];
  for (const [at, ms] of doc.gpu.filter((r) => r[3]).sort((a, b) => a[0] - b[0])) {
    const last = spans.at(-1), start = at + off;
    if (last && start <= last[1]) last[1] = Math.max(last[1], start + ms);
    else spans.push([start, start + ms]);
  }
  return spans;
}

/** Everything that overlaps [from, to] of one document's clock. */
function evidenceFor(boot, doc, from, to, opts, sampleMain) {
  const abs = opts.light ? undefined : boot.clocks.get(doc.sid);
  const span = to - from, off = abs === undefined ? null : abs + doc.timeOrigin;
  const sampled = sampleMain(from, to);
  const workers = [];
  if (off !== null) {
    const names = new Map();
    for (const c of boot.chunks) if (c.kind === 'worker') (names.get(c.name) ?? names.set(c.name, []).get(c.name)).push(c.profile);
    for (const [name, ps] of names) {
      const w = sampleWindow(ps, from + off, to + off, opts.intervalMs, 1);
      const busyMs = r1(w.jsMs + w.nativeMs + w.gcMs);
      if (busyMs >= 0.05 * span) workers.push({ name, busyMs, top: w.top[0] });
    }
  }
  // Measured: long animation frames. Scripts in one frame run one after another.
  const scripts = new Map();
  let longFrameMs = 0, scriptMs = 0, forcedLayoutMs = 0;
  // An iframe sharing the page's thread gets no entries of its own: the
  // page's list covers the thread. One list only — two would count twice.
  const teller = doc.loaf.length ? doc : boot.docs.filter((d) => d.sid === doc.sid).sort((a, b) => b.loaf.length - a.loaf.length)[0];
  const by = teller.timeOrigin - doc.timeOrigin;
  for (const [t0, d, , , , list] of teller.loaf) {
    const t = t0 + by;
    if (!overlap(t, t + d, from, to)) continue;
    longFrameMs += overlap(t, t + d, from, to);
    for (const [s0, sd, invoker, type, url, fn, char, layout] of list) {
      const st = s0 + by;
      const ms = overlap(st, st + sd, from, to);
      if (!ms) continue;
      scriptMs += ms; forcedLayoutMs += Math.min(layout, ms);
      const key = `${url}\t${fn}\t${char}\t${fn || url ? '' : invoker}`;
      const at = positionOf(boot, doc, url, fn, char, opts.positions);
      const r = scripts.get(key) ?? scripts.set(key, { fn: fn || (/-script$/.test(type) ? '(script top level)' : '(anonymous)'), url: cleanUrl(url), char, ...at, invoker: /^(data|blob):|:\/\//.test(invoker) ? cleanUrl(invoker) : String(invoker).slice(0, 120), type, ms: 0, count: 0, longestMs: 0 }).get(key);
      if (!r.window || ms > r.window.to - r.window.from) r.window = { from: Math.max(st, from), to: Math.min(st + sd, to) };
      r.ms += ms; r.count++; r.longestMs = Math.max(r.longestMs, sd);
    }
  }
  // Only re-slice the largest overlapping invocation per displayed entry.
  const entries = [...scripts.values()].sort((a, b) => b.ms - a.ms).slice(0, 5).map((r) => {
    const { from: a, to: b } = r.window;
    const overlappingSamples = sampleMain(a, b, 3);
    return { ...r, role: 'entry-point', overlappingSamples, ms: r1(r.ms), longestMs: r1(r.longestMs) };
  });
  const calls = new Map();
  for (const [t, d, fn, stack] of doc.gpu) {
    if (t >= to || t + d <= from) continue;
    const g = calls.get(fn) ?? calls.set(fn, { fn, count: 0, ms: 0, longestMs: 0 }).get(fn);
    if (stack && d > g.longestMs) Object.assign(g, { at: r1(t), stack, timing: 'synchronous-wall' });
    g.count++; g.ms += overlap(t, t + d, from, to); g.longestMs = Math.max(g.longestMs, d);
  }
  const queue = calls.get('queue'); calls.delete('queue');
  const measured = {
    source: doc.loafSupported ? 'long-animation-frame' : 'longtask', longFrameMs: r1(longFrameMs), otherMs: r1(Math.max(0, longFrameMs - scriptMs)), forcedLayoutMs: r1(forcedLayoutMs),
    scripts: entries, scriptMs: r1(scriptMs),
    longTaskMs: r1(doc.longs.reduce((n, [t, d]) => n + overlap(t, t + d, from, to), 0)),
    marks: doc.marks.filter(([, , t, d]) => t <= to + MARK_EDGE_MS && t + d >= from - MARK_EDGE_MS).slice(0, 12).map(([type, name, t, d]) => ({ type, name, at: r1(t), ...(d ? { ms: r1(d) } : {}) })),
    gpuCalls: [...calls.values()].map((g) => ({ ...g, ms: r1(g.ms), longestMs: r1(g.longestMs) })),
    ...(queue ? { gpuQueue: { count: queue.count, longestMs: r1(queue.longestMs) } } : {}),
  };
  return { sampled, measured, workers, verdict: verdictOf(sampled, measured, span, opts.light) };
}
/** The line a long-animation-frame script starts at: from the sampler's own
 *  name for it when that is unambiguous, else from its character offset. */
function positionOf(boot, doc, url, fn, char, positions) {
  boot.places ??= new Map();
  if (!boot.places.size) for (const { profile } of boot.chunks) for (const { callFrame: f } of profile.nodes ?? []) {
    if (!f.url || !f.functionName) continue;
    const k = `${f.url}\t${f.functionName}`, at = `${f.lineNumber}:${f.columnNumber}`;
    const e = boot.places.get(k);
    if (!e) boot.places.set(k, { at, line: f.lineNumber + 1, col: f.columnNumber }); else if (e.at !== at) e.line = null;
  }
  const hit = fn ? boot.places.get(`${url}\t${fn}`) : null;
  if (hit?.line) return { line: hit.line, col: hit.col };
  return positions?.get(`${url}\t${char}`) ?? {};
}

function verdictOf(s, m, span, light) {
  if (light) return { kind: 'unknown', text: 'light capture, CPU sampling disabled' };
  const pct = (x) => `${Math.round(100 * x / span)}%`;
  if (!s || s.unsampledMs > 0.5 * span) {
    const why = !s ? 'the sampler\'s clock was never mapped onto this frame\'s' : `${pct(s.unsampledMs)} of it was never sampled`;
    if (m.scriptMs >= 0.5 * span) return { kind: 'unknown', text: `inclusive script wall time, inner work unknown (${pct(m.scriptMs)}); ${why}` };
    return { kind: 'unknown', text: `cause not established: ${why}` };
  }
  if (s.wrappedGLMs >= 0.5 * span) return { kind: 'wrapped-gl', text: `~${pct(s.wrappedGLMs)} in wrapper samples overlapping synchronous WebGL. Includes possible waits, GPU cause unknown` };
  if (s.jsMs >= 0.5 * span) {
    // `lead`: the reader names the function (verdictText), through a map if it has one.
    return s.top[0].share >= 0.1 ? { kind: 'main-thread-js', text: `main-thread JavaScript (~${pct(s.jsMs)})`, lead: true }
      : { kind: 'main-thread-js', text: `main-thread JavaScript (~${pct(s.jsMs)}) spread over ${s.functions} functions, none above ${pct(0.1 * span)}` };
  }
  if (s.idleMs >= 0.5 * span) return { kind: 'idle', text: `the main thread was idle ~${pct(s.idleMs)} of it, not blocked by script during those samples. What it waited for (a timer, the network, a worker, the GPU or compositor) is not measured here` };
  if (s.nativeMs >= 0.5 * span) return { kind: 'native', text: `native or unnamed samples (~${pct(s.nativeMs)}: layout, paint, compile or a synchronous graphics call), which the sampler cannot name` };
  if (s.recorderMs >= 0.25 * span) return { kind: 'recorder', text: `recorder samples outside measured GL wrapper overlap cover ~${pct(s.recorderMs)}. Compare cadence with --light` };
  return { kind: 'mixed', text: `no single kind of work holds half of it (JS ~${pct(s.jsMs)}, native ~${pct(s.nativeMs)}, GC ~${pct(s.gcMs)}, recorder ~${pct(s.recorderMs)}, wrapped GL ~${pct(s.wrappedGLMs)}, idle ~${pct(s.idleMs)}, unsampled ${pct(s.unsampledMs)})` };
}

const drew = (d) => d.frames.reduce((n, f) => n + (f[1] > 0 ? 1 : 0), 0);
/** Which document is the game: the one that draws, else one with a canvas, else the page. */
function pickDoc(docs, want, notes) {
  const real = docs.filter((d) => !/^about:/.test(d.url));
  const all = real.length ? real : docs;
  if (want) {
    const hit = all.filter((d) => cleanUrl(d.url).includes(want)).sort((a, b) => b.frames.length - a.frames.length)[0];
    if (hit) return [hit, `--frame ${want}`];
    notes.push(`no frame matches --frame ${want} — frames seen: ${all.map((d) => cleanUrl(d.url)).join(', ')}`);
  }
  const by = [...all].sort((a, b) => drew(b) - drew(a) || (b.canvases > 0) - (a.canvases > 0) || (b.top === true) - (a.top === true) || b.frames.length - a.frames.length);
  const d = by[0], n = drew(d);
  if (by[1] && drew(by[1]) > 0.5 * n && n) notes.push(`two frames draw (${cleanUrl(d.url)}, ${cleanUrl(by[1].url)}) — this is the busier one; --frame <part of its URL> picks the other`);
  return [d, n ? 'it draws the most frames' : d.canvases > 0 ? 'no frame drew through WebGL/WebGPU; it has a canvas' : 'no frame drew or has a canvas; it is the page'];
}

/** Hidden spans of a document, from its visibility changes. */
function hiddenSpans(vis, end) {
  const out = [];
  let from = null;
  for (const [t, s] of vis) { if (s === 'hidden') from ??= t; else if (from !== null) { out.push([from, t]); from = null; } }
  if (from !== null) out.push([from, end]);
  return out;
}

/**
 * One navigation, analysed.
 * @param {object} boot   `{windowMs, docs, chunks, clocks}` as createIncidentLog holds it; `clocks`: per
 *   CDP session, sampler ms − epoch ms
 * @param {{frame?:string, belowFps?:number, intervalMs?:number, now?:number, positions?:Map}} [opts]
 */
export function analyzeBoot(boot, opts = {}) {
  const diagnostics = [];
  boot.places = undefined;
  const [doc, why] = pickDoc(boot.docs, opts.frame, diagnostics);
  const rows = doc.frames, lastT = rows.at(-1)?.[0] ?? 0;
  const end = Math.max(lastT, Math.min(doc.end ?? (opts.now !== undefined ? opts.now - doc.timeOrigin : lastT), boot.windowMs));
  const hidden = hiddenSpans(doc.vis, end), hiddenMs = r1(hidden.reduce((n, [a, b]) => n + b - a, 0));
  const isHidden = (a, b) => hidden.some(([x, y]) => a < y && b > x);
  // Contiguous visible stretches of `ts`; a frame that never ended is `open`.
  const segmentsOf = (ts) => {
    const segs = [[]];
    const push = (from, to, open) => { if (isHidden(from, to)) { if (segs.at(-1).length) segs.push([]); } else if (to > from) segs.at(-1).push({ from, to, ...(open ? { open: true } : {}) }); };
    for (let i = 1; i < ts.length; i++) push(ts[i - 1], ts[i]);
    if (ts.length && end - ts.at(-1) > 100) push(ts.at(-1), end, true);
    return segs.filter((s) => s.length);
  };
  const segs = segmentsOf(rows.map((r) => r[0])), iv = segs.flat();
  const auto = slowBar(segs), barFps = opts.belowFps > 0 ? opts.belowFps : auto.barFps;
  const clock = boot.clocks.get(doc.sid);
  const main = boot.chunks.filter((c) => c.kind === 'main' && c.sid === doc.sid).map((c) => c.profile);
  const off = Number.isFinite(clock) ? clock + doc.timeOrigin : NaN;
  const glSpans = Number.isFinite(off) ? glIntervals(doc, off) : [];
  const sampleMain = (a, b, limit) => {
    if (opts.light || !Number.isFinite(off)) return null;
    return sampleWindow(main, a + off, b + off, opts.intervalMs, limit, glSpans);
  };
  const evidence = (a, b) => evidenceFor(boot, doc, a, b, opts, sampleMain);
  const incidents = [];
  for (const seg of segs) for (const x of slowIntervals(seg, barFps)) {
    const cut = !x.recovered && isHidden(x.to, x.to + 100) && x.to < end - 1;
    incidents.push({ kind: 'slow', status: x.recovered ? 'recovered' : cut ? 'interrupted' : 'unresolved', seg, ...x });
  }
  incidents.forEach((x, i) => {
    const prev = incidents[i - 1], next = incidents[i + 1];
    const a = Math.max(x.seg[0].from, x.from - BEFORE_MS, prev?.seg === x.seg ? prev.to : 0), b = Math.min(x.seg.at(-1).to, x.to + AFTER_MS, next?.seg === x.seg ? next.from : Infinity);
    x.fps = { before: x.from > a ? fpsIn(x.seg, a, x.from) : null, during: r1(x.frames * 1000 / (x.to - x.from)), after: x.recovered ? fpsIn(x.seg, x.to, b) : null };
    if (x.status !== 'recovered') x.localImprovement = localImprovement(x.seg, x.worst, x.to);
    x.evidence = evidence(x.from, x.to);
    x.worst.sampled = x.evidence.sampled ? sampledLead(sampleMain(x.worst.from, x.worst.to)) : null;
    x.phases = phasesIn(doc.phases, x.from, x.to);
    delete x.seg; delete x.recovered;
  });
  // Navigation → first frame is a wait, not a rate.
  const first = rows[0]?.[0] ?? null;
  const visibleAtStart = !isHidden(0, first ?? end);
  let bootGap = null;
  if (first !== null) bootGap = { from: 0, to: first, ...(visibleAtStart ? { evidence: evidence(0, first) } : { hidden: true }) };
  else if (visibleAtStart && end > 0) {
    incidents.unshift({ kind: 'no-first-frame', status: 'unresolved', from: 0, to: end, frames: 0, worst: { from: 0, to: end, ms: r1(end), open: true, sampled: null },
      fps: { before: null, during: 0, after: null }, evidence: evidence(0, end), phases: phasesIn(doc.phases, 0, end) });
  }
  for (const { worst } of incidents) worst.slowWebGL = glOverlaps(doc, worst.from, worst.to);
  // The page could animate and the game did not draw: its own pacing, not a blocked thread.
  const drawn = rows.filter((r) => r[1] > 0).map((r) => r[0]), drawGaps = [];
  if (drawn.length >= 10) for (const seg of segmentsOf(drawn)) for (const x of slowIntervals(seg, barFps)) {
    if (incidents.some((i) => overlap(i.from, i.to, x.from, x.to) > 0.3 * (x.to - x.from))) continue;
    const s = sampleMain(x.from, x.to);
    drawGaps.push({ from: x.from, to: x.to, recovered: x.recovered, drawnFps: r1(x.frames * 1000 / (x.to - x.from)), rafFps: fpsIn(iv, x.from, x.to), idleShare: s ? +(s.idleMs / (x.to - x.from)).toFixed(2) : null });
  }
  if (!rows.length && hiddenMs >= end - 1 && end > 0) diagnostics.push('the document was hidden for the whole recording, so the browser drew no frames — keep the window visible, or use --headless');
  else if (!rows.length && end > 0) diagnostics.push('no frame was ever drawn: the main thread stayed blocked, or this frame is display:none, zero-sized or off-screen');
  if (rows.length && !drawn.length) diagnostics.push(`no WebGL/WebGPU draw was seen in this frame${doc.canvases ? ' (a 2D canvas, or a renderer in a worker, is not counted)' : ' and it has no canvas'} — these fps are how often the browser COULD animate, not what a game drew`);
  diagnostics.push('Recorder and browser launch settings can affect cadence. Static or sparse draws cannot establish game FPS or presentation.');
  if (opts.light) diagnostics.push('Light capture skips CPU sampling and slow WebGL probes.');
  else if (!boot.clocks.has(doc.sid)) diagnostics.push('sampled evidence is missing: this frame\'s clock was never mapped onto the sampler\'s (a very short run, or a page that never answered)');
  if (!doc.loafSupported) diagnostics.push('this browser has no long-animation-frame timing (Chromium 123+), so scripts have no measured durations');
  if (doc.dropped) diagnostics.push(`${doc.dropped} log rows were over the recorder's limits and dropped`);
  const perSecond = [];
  // Whole seconds only: the last, partial one would read as a drop.
  for (let s = 0; (s + 1) * 1000 <= end && s < 60; s++) perSecond.push(isHidden(s * 1000, Math.min(end, s * 1000 + 1000)) ? null : rows.reduce((n, [t]) => n + (t >= s * 1000 && t < s * 1000 + 1000 ? 1 : 0), 0));
  return {
    viewport: Array.isArray(doc.viewport) && doc.viewport.length === 2 && doc.viewport.every((n) => Number.isFinite(n) && n > 0) ? doc.viewport : null, webdriver: doc.webdriver,
    captureMode: opts.light ? 'light' : 'full', drawFrames: drawn.length,
    thresholdSource: opts.belowFps > 0 ? 'explicit' : 'automatic-24-to-30',
    confidence: { cadence: 'rAF timestamps', samples: opts.light ? 'disabled' : clock === undefined ? 'unmapped' : main.length ? 'estimated' : 'missing', cause: 'unproven' },
    limitations: ['Callback locations are entry points. Overlap alone does not establish call ancestry.',
      'Synchronous WebGL wall time includes waits. GPU execution and cause are unknown. Timings overlap and must not be added.'],
    slowWebGL: doc.gpu.filter((r) => r[3]).map(([at, ms, fn, stack]) => ({ at: r1(at), ms: r1(ms), fn, stack })),
    doc: { url: cleanUrl(doc.url), frame: doc.top ? 'page' : doc.sid ? 'iframe (own process)' : 'iframe', why },
    others: boot.docs.filter((d) => d !== doc && !/^about:/.test(d.url)).map((d) => ({ url: cleanUrl(d.url), frame: d.top ? 'page' : 'iframe', frames: d.frames.length, drew: drew(d) })),
    endMs: r1(end), windowed: end >= boot.windowMs - 50, hiddenMs, barFps, referenceFps: auto.referenceFps, perSecond, boot: bootGap, incidents, drawGaps, diagnostics,
  };
}
const sampledLead = (s) => (s?.top[0] ? { fn: s.top[0].fn, url: s.top[0].url, line: s.top[0].line, col: s.top[0].col, ms: s.top[0].ms } : null);
function phasesIn(phases, from, to) {
  const by = new Map();
  phases.forEach(([t, name], i) => { const ms = overlap(t, phases[i + 1]?.[0] ?? Infinity, from, to); if (name && ms) by.set(name, (by.get(name) ?? 0) + ms); });
  return [...by].sort((a, b) => b[1] - a[1]).map(([phase, ms]) => ({ phase, ms: r1(ms) }));
}

// ── The log: what the pipeline collects, bounded by construction ───────────
/** Raw rows for the current and the previous navigation; older ones are kept analysed. */
export function createIncidentLog({ windowMs = INCIDENT_WINDOW_MS, ...opts } = {}) {
  const raw = [], done = [];
  const LISTS = { frames: MAX_FRAMES, phases: 200, vis: 200, loaf: MAX_ROWS, longs: MAX_ROWS, marks: MAX_ROWS, gpu: MAX_ROWS };
  const newBoot = (at) => {
    raw.push({ at, windowMs, docs: [], chunks: [], clocks: new Map(), samples: 0 });
    if (raw.length > 2) { const old = raw.shift(); if (old.docs.length) done.push(analyzeBoot(old, opts)); if (done.length > MAX_BOOTS - 2) done.shift(); }
    return raw.at(-1);
  };
  const find = (test) => raw.at(-1)?.docs.find(test) ?? raw.at(-2)?.docs.find(test);
  return {
    armed(rec, { sid = '', ctx } = {}) {
      if (typeof rec.timeOrigin !== 'number') return;
      const top = rec.top !== false && !sid;
      const boot = top || !raw.length ? newBoot(rec.timeOrigin) : raw.at(-1);
      if (boot.docs.length >= MAX_DOCS) return;
      boot.docs.push({ id: rec.doc, sid, ctx, top, viewport: rec.viewport, webdriver: rec.webdriver, url: String(rec.url ?? ''), timeOrigin: rec.timeOrigin, frames: [], phases: [], vis: [], loaf: [], longs: [], marks: [], gpu: [], canvases: 0, loafSupported: rec.loaf !== false, dropped: 0 });
    },
    add(rec) {
      const d = find((x) => x.id === rec.doc);
      if (!d) return;
      for (const [k, max] of Object.entries(LISTS)) for (const row of rec[k] ?? []) { if (d[k].length < max) d[k].push(row); else d.dropped++; }
      if (rec.viewport !== undefined) d.viewport = rec.viewport;
      if (rec.canvases !== undefined) d.canvases = rec.canvases;
      if (rec.dropped) d.dropped += rec.dropped;
      if (typeof rec.end === 'number') d.end = rec.end;
    },
    /** A sampler chunk; it may have begun before the navigation that is current. */
    chunk(profile, { sid = '', kind = 'main', name = 'main' } = {}) {
      if (!profile?.samples?.length) return;
      for (const b of raw) {
        if (b.samples + profile.samples.length > MAX_SAMPLES / 2) continue;
        const clock = b.clocks.get(sid);
        if (clock !== undefined && profile.startTime / 1000 - clock > b.at + windowMs) continue;
        b.samples += profile.samples.length; b.chunks.push({ sid, kind, name, profile });
      }
    },
    clock(sid, offsetMs) { if (raw.length && !raw.at(-1).clocks.has(sid)) raw.at(-1).clocks.set(sid, offsetMs); },
    /** The document a record came from, by its execution context. */
    docAt: (sid = '', ctx) => (ctx === undefined ? undefined : find((d) => d.sid === sid && d.ctx === ctx)),
    get top() { return raw.at(-1)?.docs.find((d) => d.top); },
    get docs() { return raw.at(-1)?.docs ?? []; },
    /** Its context is gone (an iframe removed or navigated): it ends at its last frame. */
    gone(sid = '', ctx) { for (const b of raw) for (const d of b.docs) if (d.sid === sid && (ctx === undefined || d.ctx === ctx)) d.end ??= d.frames.at(-1)?.[0] ?? 0; },
    draws: (d) => d.frames.some((f) => f[1] > 0),
    get samplesHeld() { return raw.reduce((n, b) => n + b.samples, 0); },
    result({ now, positions } = {}) {
      const live = raw.filter((b) => b.docs.length);
      const boots = [...done, ...live.map((b) => analyzeBoot(b, { ...opts, positions, ...(b === raw.at(-1) ? { now } : {}) }))];
      return { boots, diagnostics: boots.length ? [] : ['the recorder never armed in any page: the target never navigated under attach. With --port, check it is the tab the game is in (the first page target is used); with --launch, that the URL loads'] };
    },
  };
}

// ── Text ────────────────────────────────────────────────────────────────────
const sec = (ms) => `${(ms / 1000).toFixed(2)} s`;
const dur = (ms) => (ms >= 1000 ? sec(ms) : `${Math.round(ms)} ms`);
const fps = (x) => (x === null ? '—' : `${x}`);

/** An interval's verdict, naming the function that leads it. */
export function verdictText(e, nameOf = (f) => f.fn) {
  if (!e.verdict.lead) {
    const entry = e.measured?.scripts?.[0];
    return entry && e.verdict.kind === 'unknown' ? `${e.verdict.text}. Long frame entry point: ${nameOf(entry)}` : e.verdict.text;
  }
  const t = e.sampled.top[0], cb = t.via.at(-1);
  return `${e.verdict.text}, ${t.share >= 0.5 ? 'most of it in' : 'largest sampled leaf'} ${nameOf(t)}${t.fn === '(anonymous)' && t.url ? ` at ${t.url.split('/').pop()}:${t.line}` : ''}${cb ? ` under ${nameOf(cb)}` : ''}`;
}
/** One line per incident, for `report`. */
export function incidentSummary(x) {
  const state = { recovered: `recovered at ${sec(x.to)}`, unresolved: `UNRESOLVED when the recording ended at ${sec(x.to)}`, interrupted: `cut short at ${sec(x.to)}: the tab was hidden` }[x.status];
  const gl = x.worst?.slowWebGL?.[0];
  return `${sec(x.from)} → ${state} (${dur(x.to - x.from)})${gl ? `, worst gap overlaps ${gl.fn} for ${dur(gl.overlapMs)} wall` : ''}`;
}

/**
 * The timeline as text.
 * @param {{boots:object[], diagnostics?:string[]}} result
 * @param {{maps?:{file:string, sm:{original:Function}}[]}} [opts]
 */
export function incidentLines(result, { maps = [] } = {}) {
  const out = [];
  let bundled = false;
  const base = (u) => u.split('/').pop() || u;
  const source = (f) => (f.url && f.line ? maps.find((m) => m.file === base(f.url))?.sm.original(f.line, f.col ?? 0) : null);
  /** A minifier's name gives way to the map's. */
  const nameOf = (f) => ((f.fn === '(anonymous)' || f.fn.length <= 2) && source(f)?.name) || f.fn;
  const where = (f) => {
    if (!f.url) return '(browser API)';
    const o = source(f);
    if (o) return `${o.file}:${o.line}`;
    // Many functions on one line: the line alone names none of them.
    const packed = (f.line === 1 && f.col > 0) || f.col > 300;
    if (packed) bundled = true;
    return f.line ? `${base(f.url)}:${f.line}${packed ? `:${f.col}` : ''}` : `${base(f.url)}${f.char >= 0 ? ` (char ${f.char})` : ''}`;
  };
  const mapped = (f) => maps.some((m) => f.url && m.file === base(f.url));
  const share = (ms, span) => `${Math.round(100 * ms / span)}%`;
  const show = (e, span) => {
    const s = e.sampled, m = e.measured;
    out.push(`     → ${verdictText(e, nameOf)}`);
    if (s) {
      out.push('     main thread, SAMPLED (an estimate; these rows add up to the interval):');
      s.top.filter((f) => f.share >= 0.02).forEach((f, i) => {
        const hot = f.lines?.length && !mapped(f) ? `  hot ${f.lines.map((l) => `:${l.line} ${Math.round(100 * l.share)}%`).join(' ')}` : '';
        out.push(`       ${i + 1}. ~${dur(f.ms)} ${share(f.ms, span)}  ${where(f)} ${nameOf(f)}${f.via.map((v) => ` ${v.skipped ? '← … ' : ''}← ${nameOf(v)} ${where(v)}`).join('')}${hot}`);
      });
      const listed = s.top.filter((f) => f.share >= 0.02).reduce((n, f) => n + f.ms, 0);
      out.push(`       other JS ~${dur(Math.max(0, s.jsMs - listed))} · native/unnamed ~${dur(s.nativeMs)} · GC ~${dur(s.gcMs)} · idle ~${dur(s.idleMs)} · wrapped GL overlap ~${dur(s.wrappedGLMs ?? 0)} · recorder ~${dur(s.recorderMs)} · unsampled ${dur(s.unsampledMs)}`);
    }
    if (m.scripts.length || m.longFrameMs || m.longTaskMs) {
      out.push(`     MEASURED (the same time seen again — do not add to the above): ${m.source === 'longtask' ? `long tasks ${dur(m.longTaskMs)}` : `long frames ${dur(m.longFrameMs)}, of it scripts ${dur(m.scriptMs)}, style/layout/paint/other ${dur(m.otherMs)}`}${m.forcedLayoutMs >= 1 ? ` (forced layout inside scripts ${dur(m.forcedLayoutMs)})` : ''}`);
      for (const r of m.scripts) {
        out.push(`       entry point, inclusive ${dur(r.ms)} ×${r.count} (longest ${dur(r.longestMs)})  ${where(r)} ${nameOf(r)}${r.invoker && r.invoker !== r.url ? `  [${r.invoker}]` : ''}`);
        const w = r.overlappingSamples;
        out.push(`         largest overlap: ${w?.top.length ? w.top.map((f) => nameOf(f) + ' ' + where(f) + ' ~' + dur(f.ms)).join(', ') : 'inner work unknown'}${w ? ' · wrapped GL overlap ~' + dur(w.wrappedGLMs ?? 0) + ' · native/unnamed ~' + dur(w.nativeMs) + ' · unsampled ' + dur(w.unsampledMs) : ''}`);
      }
    }
    if (m.gpuCalls.length) out.push(`     graphics calls (inside script time): ${m.gpuCalls.map((g) => `${g.fn} ×${g.count} ${dur(g.ms)}`).join(' · ')}`);
    if (m.gpuQueue) out.push(`     overlapping: WebGPU submit→done took up to ${dur(m.gpuQueue.longestMs)} (×${m.gpuQueue.count} over 50 ms) — a latency, not a cause`);
    for (const w of e.workers) out.push(`     overlapping: ${w.name} busy ~${dur(w.busyMs)} in parallel${w.top ? ` (${where(w.top)} ${nameOf(w.top)})` : ''} — its own thread, not counted above`);
    if (m.marks.length) out.push(`     marks: ${m.marks.map((k) => `${k.name} @ ${sec(k.at)}${k.ms ? ` (${dur(k.ms)})` : ''}`).join(' · ')}`);
  };
  result.boots.forEach((b, i) => {
    out.push(`${result.boots.length > 1 ? `navigation ${i + 1} of ${result.boots.length}: ` : ''}${b.doc.url} — ${b.doc.frame}, chosen because ${b.doc.why}`);
    out.push(`  ${sec(b.endMs)} recorded from navigation${b.windowed ? ' (the timeline\'s window; later frames are not in it)' : ''} · slow = under ${b.barFps} fps${b.referenceFps ? ` (this run's good seconds reach ${b.referenceFps})` : ''}${b.hiddenMs ? ` · hidden ${dur(b.hiddenMs)}, excluded` : ''}`);
    if (b.captureMode) out.push(`  ${b.captureMode} · ${b.drawFrames} frames with draws · ${b.limitations.join(' ')}`);
    for (const g of [...(b.slowWebGL ?? [])].sort((a, b) => b.ms - a.ms).slice(0, 6))
      out.push(`  synchronous WebGL ${g.fn} @ ${sec(g.at)}: ${dur(g.ms)} wall · ${g.stack.join(' ← ') || 'location unavailable'}`);
    if (b.perSecond.length) out.push(`  fps by second: ${b.perSecond.map((n) => (n === null ? 'hidden' : n)).join(' ')}`);
    if (b.boot && !b.boot.hidden) {
      out.push(`  navigation → first frame: ${dur(b.boot.to)}`);
      if (b.boot.to >= 500) show(b.boot.evidence, b.boot.to);
    }
    if (!b.incidents.length) out.push('  no sustained low-fps interval (single long frames are hitches: sloptimize report)');
    b.incidents.forEach((x, n) => {
      out.push(`  INCIDENT ${n + 1}  ${x.kind === 'no-first-frame' ? 'NO FIRST FRAME  ' : ''}${incidentSummary(x)}${x.phases.length ? `  phase ${x.phases.map((p) => p.phase).slice(0, 3).join(', ')}` : ''}`);
      out.push(`     fps: before ${fps(x.fps.before)} · during ${fps(x.fps.during)} · after ${fps(x.fps.after)}`);
      const gain = x.localImprovement;
      if (gain) out.push(`     local improvement at ${sec(gain.from)}: ${gain.beforeFps} → ≥${gain.sustainedFps} fps for ≥1s, threshold recovery unconfirmed`);
      const w = x.worst;
      out.push(`     worst gap: ${dur(w.ms)}${w.open ? ' and still open' : ''} at ${sec(w.from)}–${sec(w.to)}${w.sampled ? `, leading sampled leaf ${nameOf(w.sampled)} ${where(w.sampled)} (~${dur(w.sampled.ms)})` : ''}`);
      for (const g of (w.slowWebGL ?? []).slice(0, 3)) out.push(`       ${g.fn}: ${dur(g.overlapMs)} of ${dur(g.ms)} wall overlaps gap · ${g.stack[0] || 'entry location unavailable'}`);
      show(x.evidence, x.to - x.from);
    });
    for (const g of b.drawGaps.slice(0, 3)) out.push(`  NOT DRAWING  ${sec(g.from)} → ${sec(g.to)}: the page could animate (${fps(g.rafFps)} fps) but the game drew ${g.drawnFps} frames/s${g.idleShare !== null ? `, main thread ~${Math.round(100 * g.idleShare)}% idle` : ''} — possible pacing, a wait or rendering on demand, cause unknown`);
    for (const o of b.others.slice(0, 6)) out.push(`  also seen, not measured above: ${o.url} (${o.frame}, ${o.frames} frames, drew in ${o.drew})`);
    for (const d of b.diagnostics) out.push(`  note: ${d}`);
  });
  for (const d of result.diagnostics ?? []) out.push(`note: ${d}`);
  if (bundled) out.push('note: these positions are in a bundle — add --map <bundle>.js.map for source files');
  return out;
}
