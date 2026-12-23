// ============================================================
// slow-intervals.js — sustained low fps: when it began, when it ended (SPEC §3.22)
// ============================================================
// A hitch is one frame out of line with its neighbours. A startup that runs
// at 7 fps for three seconds has no such frame: each is 130 ms, under the
// absolute hitch arm, and once they fill the ring they ARE the median. So a
// sustained interval is found by its own rule — frames per second over a
// window — and it ends when the rate has HELD, not at the first fast frame.
// Pure and browser-safe: the attach analysis and a tier-1 host both use it.

/** Below this a game is slow whatever it does later. */
export const FLOOR_FPS = 24;
/** …and up to here when the run itself shows it can go twice as fast. */
export const CAP_FPS = 30;
/** Slow over this much opens an interval (one frame this long is enough). */
export const ENTER_MS = 500;
/** The rate must hold this long to count as recovered. */
export const RECOVER_MS = 1000;
/** …with no single frame longer than this. */
const RECOVER_MAX_FRAME_MS = 250;

/** The rate over the intervals from `i` until `ms` have passed. */
function windowAt(iv, i, ms) {
  let total = 0, n = 0, max = 0;
  for (; i < iv.length && total < ms; i++) {
    const d = iv[i].to - iv[i].from;
    total += d; if (!iv[i].open) n++; if (d > max) max = d;
  }
  return { full: total >= ms - 0.5, fps: total > 0 ? n * 1000 / total : 0, max };
}

/** The bar for a run: its own good rate (the upper quartile of its seconds) halved, held to [floor, cap]. */
export function slowBar(segments) {
  const rates = [];
  for (const iv of segments) for (let i = 0; i < iv.length;) {
    let total = 0, n = 0;
    while (i < iv.length && total < 1000) { total += iv[i].to - iv[i].from; if (!iv[i].open) n++; i++; }
    if (total >= 1000) rates.push(n * 1000 / total);
  }
  rates.sort((a, b) => a - b);
  const referenceFps = rates.length ? +rates[Math.min(rates.length - 1, Math.floor(0.75 * rates.length))].toFixed(1) : null;
  return { referenceFps, barFps: +Math.min(CAP_FPS, Math.max(FLOOR_FPS, (referenceFps ?? 0) / 2)).toFixed(1) };
}

/**
 * @param {{from:number, to:number, open?:boolean}[]} iv  contiguous frame intervals, in order; `open`: a
 *   frame that had not ended when the recording did
 * @param {number} barFps
 * @returns {{from:number, to:number, recovered:boolean, frames:number, worst:{from:number, to:number, ms:number, open?:boolean}}[]}
 */
export function slowIntervals(iv, barFps) {
  const slowMs = 1000 / barFps, out = [];
  const slow = (x) => x.to - x.from > slowMs;
  // Held from `k`: fast at once, over the whole window, and with no slow
  // stretch inside it — a second can average 40 fps with three 130 ms
  // frames at its start, and those still belong to the interval.
  const held = (k) => {
    const r = windowAt(iv, k, RECOVER_MS);
    if (!r.full || r.fps < barFps || r.max > RECOVER_MAX_FRAME_MS || slow(iv[k])) return false;
    for (let i = k; i < iv.length && iv[i].from - iv[k].from < RECOVER_MS; i++) if (slow(iv[i]) && windowAt(iv, i, ENTER_MS).fps < barFps) return false;
    return true;
  };
  for (let i = 0; i < iv.length; i++) {
    if (!slow(iv[i])) continue;
    const w = windowAt(iv, i, ENTER_MS);
    if (!w.full || w.fps >= barFps) continue;
    // A lone hitch, then good frames, then the slow stretch: it starts at the stretch.
    let next = i + 1;
    while (next < iv.length && !slow(iv[next])) next++;
    if (next < iv.length && (next - i) * 1000 / (iv[next].from - iv[i].from) >= barFps) continue;
    let last = iv.length - 1, recovered = false;
    for (let j = i; j < iv.length; j++) {
      // Recovery starts where a slow frame ended and the rate then held.
      if (!slow(iv[j])) continue;
      if (held(j + 1)) { last = j; recovered = true; break; }
    }
    let worst = iv[i], frames = 0;
    for (let j = i; j <= last; j++) { if (!iv[j].open) frames++; if (iv[j].to - iv[j].from > worst.to - worst.from) worst = iv[j]; }
    out.push({ from: +iv[i].from.toFixed(1), to: +iv[last].to.toFixed(1), recovered, frames,
      worst: { from: worst.from, to: worst.to, ms: +(worst.to - worst.from).toFixed(1), ...(worst.open ? { open: true } : {}) } });
    i = last;
  }
  return out;
}

/** Frames per second over [from, to], from the frames that ended inside it; null when nothing did. */
export function fpsIn(iv, from, to) {
  let n = 0, a = Infinity, b = -Infinity;
  for (const x of iv) if (!x.open && x.from >= from - 0.01 && x.to <= to + 0.01) { n++; if (x.from < a) a = x.from; if (x.to > b) b = x.to; }
  return n && b > a ? +(n * 1000 / (b - a)).toFixed(1) : null;
}
