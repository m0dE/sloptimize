// Real Chromium: `sloptimize incidents` over a game-like startup that runs at
// ~7 fps for 3 s and recovers — as the page, and embedded in a host page on
// the same and on another process. The page marks its own truth. Then: no
// recovery, a page frozen for good, an idle main thread, a page that never
// draws, a hidden tab. Run: node test/incidents-e2e.mjs [--overhead] (~2 min).
import http from 'node:http';
import { readFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { attach } from '../src/attach.mjs';

const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const DIR = '/tmp/sloptimize-e2e-incidents', PORT = 9346;
const server = http.createServer((q, r) => {
  try { const b = readFileSync(at('./fixtures' + new URL(q.url, 'http://x').pathname)); r.setHeader('content-type', 'text/html'); r.end(b); } catch { r.statusCode = 404; r.end(); }
}).listen(0);
await new Promise((r) => server.once('listening', r));
const H = server.address().port;
const GAME = (mode = 'recover') => `http://127.0.0.1:${H}/startup-incident.html?mode=${mode}`;
let fail = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); if (!ok) fail++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function run(url, seconds, extra = []) {
  rmSync(DIR, { recursive: true, force: true });
  return new Promise((res) => {
    const t0 = Date.now();
    const c = spawn(process.execPath, [at('../bin/sloptimize.mjs'), 'incidents', '--launch', url, '--headless', '--port', String(PORT), '--duration', String(seconds), '--dir', DIR, '--json', ...extra]);
    let out = '', err = '';
    c.stdout.on('data', (b) => { out += b; }); c.stderr.on('data', (b) => { err += b; });
    c.on('exit', (code) => { let j = null; try { j = JSON.parse(out); } catch { console.log(err); } res({ code, boot: j?.boots.at(-1), j, ms: Date.now() - t0 }); });
  });
}
/** A CDP client of the test's own on the game's page. */
async function client() {
  const t = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((x) => /startup/.test(x.url));
  const ws = new WebSocket(t.webSocketDebuggerUrl), waiting = new Map();
  let n = 0;
  await new Promise((r) => { ws.onopen = r; });
  ws.onmessage = (e) => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m.result); };
  return { close: () => ws.close(), send: (method, params = {}) => new Promise((r) => { waiting.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); }) };
}
/** The scripted incident: the last one (a cold browser may add its own before it). */
const scripted = (b) => b?.incidents.at(-1);
const line = (x) => (x ? `${x.status} ${x.from}–${x.to} ms, fps ${x.fps.before}/${x.fps.during}/${x.fps.after}, worst ${x.worst.ms}, ${x.evidence.verdict.kind}: ${x.evidence.sampled?.top.slice(0, 2).map((f) => `${f.fn}@${f.line} ${f.ms}`).join(', ')}` : 'no incident');

if (process.argv.includes('--overhead')) { await overhead(); server.close(); process.exit(0); }

for (const [name, url, frame] of [
  ['the page itself', GAME(), 'page'],
  ['embedded, same process', `http://127.0.0.1:${H}/startup-host.html?game=${encodeURIComponent(GAME())}`, 'iframe'],
  ['embedded, own process', `http://localhost:${H}/startup-host.html?game=${encodeURIComponent(GAME())}`, 'iframe (own process)'],
]) {
  const { boot, code } = await run(url, 11);
  const x = scripted(boot), e = x?.evidence;
  console.log(`— ${name}\n  ${line(x)}`);
  check(code === 0 && boot?.doc.frame === frame && /startup-incident/.test(boot.doc.url), `measured the game: ${boot?.doc.frame} ${boot?.doc.url}`);
  if (frame !== 'page') check(boot?.viewport?.[0] === 640 && boot.viewport[1] === 360, 'iframe viewport after layout');
  const mark = (n) => e?.measured.marks.find((m) => m.name === n)?.at;
  check(x?.status === 'recovered', 'it recovered');
  check(Math.abs(x?.from - mark('handoff-start')) < 60, `it begins where the page says (${x?.from} vs ${mark('handoff-start')})`);
  check(Math.abs(x?.to - mark('handoff-end')) < 60, `and ends there (${x?.to} vs ${mark('handoff-end')})`);
  check(x?.worst.ms >= 440 && x.worst.ms < 560, `the worst gap is the 450 ms frame (${x?.worst.ms})`);
  check(x?.fps.during < 9 && x.fps.before > 20 && x.fps.after > 24, 'before / during / after fps');
  const s = e?.sampled, top = s?.top[0];
  check(top?.fn === 'terrainHandoff' && top.share > 0.6, `the blocker leads (${top?.fn} ${top?.share})`);
  check(top?.via.at(-1)?.fn === 'gameLoop' && top.line > 1, 'with its line and its callback');
  const all = [...(s?.top ?? []), ...(s?.top ?? []).flatMap((f) => f.via)].map((f) => f.fn);
  check(!all.includes('earlyDistractor') && !all.includes('lateDistractor'), 'neither distractor outside the interval is in the evidence');
  const sum = s ? s.jsMs + s.nativeMs + s.gcMs + s.idleMs + s.recorderMs + s.wrappedGLMs + s.unsampledMs : 0;
  check(Math.abs(sum - (x?.to - x?.from)) < 2, `sampled parts sum to the interval (${sum.toFixed(1)})`);
  const m = e?.measured;
  check(m?.scripts[0]?.fn === 'gameLoop' && m.scriptMs > 0.8 * (x.to - x.from) && m.scriptMs <= x.to - x.from + 1, `measured script time, never over the interval (${m?.scripts[0]?.fn} ${m?.scriptMs})`);
}

const stuck = scripted((await run(GAME('stuck'), 6)).boot);
console.log(`— no recovery\n  ${line(stuck)}`);
check(stuck?.status === 'unresolved' && stuck.fps.after === null, 'unresolved, with no after');

const frozen = await run(GAME('frozen'), 6);
const fz = scripted(frozen.boot);
console.log(`— frozen for good (${frozen.ms} ms)\n  ${line(fz)}`);
check(fz?.status === 'unresolved' && fz.worst.open === true && fz.worst.ms > 2000, 'the frame that never ended is the worst gap');
check(fz?.evidence.verdict.kind === 'unknown', 'and with no samples to read, no cause is named');

const idle = (await run(GAME('idle'), 8)).boot;
const gap = idle?.drawGaps.at(-1);
console.log(`— slow with an idle main thread\n  ${JSON.stringify(gap)}`);
check(gap?.drawnFps < 10 && gap.idleShare > 0.6, 'said as not drawing, main thread idle');

const still = (await run(GAME('static'), 5)).boot;
check(!still?.incidents.length && /no WebGL\/WebGPU draw/.test(still?.diagnostics.join(' ')), 'a page that never draws: no incident, and what its fps mean');

const lost = await run('http://127.0.0.1:1/', 3);
check(lost.code === 4, `a page that does not load exits 4 (${lost.code})`);

{ // The window is minimized for 2 s.
  rmSync(DIR, { recursive: true, force: true });
  const s = await attach({ launch: GAME('healthy'), cold: true, headless: true, port: PORT, dir: DIR, log: () => {} });
  await wait(4000);
  const cdp = await client();
  const { windowId } = await cdp.send('Browser.getWindowForTarget');
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
  await wait(2000);
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  cdp.close();
  await wait(3000);
  await s.close();
  const b = JSON.parse(readFileSync(s.incidentPath, 'utf8')).boots.at(-1);
  console.log(`— hidden\n  hidden ${b.hiddenMs} ms, by second ${b.perSecond.join(' ')}`);
  check(b.hiddenMs > 1000, 'the hidden time is measured as hidden');
  check(!b.incidents.some((x) => x.to > 3500), 'and is not an incident');
}
server.close();
process.exit(fail ? 1 : 0);

// ── What the timeline costs ─────────────────────────────────────────────────
// Main-thread time per frame (the browser's own TaskDuration counter) of the
// healthy page over 6 s: with no recorder at all, attached with
// --no-incidents, attached as shipped. Read once before and once after.
async function overhead() {
  const rows = new Map();
  for (let i = 0; i < 6; i++) for (const mode of ['none', 'attach --no-incidents', 'attach']) {
    let stop;
    if (mode === 'none') {
      const c = spawn(process.env.SLOPTIMIZE_BROWSER ?? '/usr/bin/chromium', [`--remote-debugging-port=${PORT}`, '--no-first-run', '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', GAME('healthy')], { stdio: 'ignore' });
      stop = async () => { const gone = new Promise((r) => c.once('exit', r)); c.kill(); await gone; };
    } else { rmSync(DIR, { recursive: true, force: true }); const s = await attach({ launch: GAME('healthy'), cold: true, headless: true, port: PORT, dir: DIR, log: () => {}, incidents: mode === 'attach' ? undefined : false }); stop = () => s.close(); }
    await wait(4000);
    const cdp = await client();
    await cdp.send('Performance.enable');
    const read = async () => [(await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'TaskDuration').value * 1000,
      (await cdp.send('Runtime.evaluate', { expression: '__ticks.length', returnByValue: true })).result.value];
    const a = await read(); await wait(6000); const b = await read();
    cdp.close(); await stop();
    if (i) (rows.get(mode) ?? rows.set(mode, []).get(mode)).push({ task: (b[0] - a[0]) / (b[1] - a[1]), fps: (b[1] - a[1]) / 6 });   // round 0 warms the disk cache
    await wait(500);
  }
  const med = (v) => [...v].sort((x, y) => x - y)[v.length >> 1].toFixed(2);
  for (const [k, v] of rows) console.log(`${k.padEnd(24)} main thread ${med(v.map((x) => x.task))} ms/frame · ${med(v.map((x) => x.fps))} fps   (each: ${v.map((x) => x.task.toFixed(2)).join(', ')})`);
}
