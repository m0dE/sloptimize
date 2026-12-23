# sloptimize — founding specification

Status: **v0 draft, pre-implementation.** This is the buildable contract
derived from the strategy work in the slopjs repo
(`docs/performance-strategy.md`, branch `ticket-ebf515b9`), which carries the
full evidence base and citations. Where this document and that one disagree,
this one wins — it is newer and more specific.

The one-sentence product: **give a coding agent the three verbs it measurably
cannot perform alone — measure, attribute, verify — against a running
three.js game, and make the loop terminate.**

---

## 0. Design principles (the spec in miniature)

Every decision below derives from six principles. When a future feature
request conflicts with one, the principle wins or this section gets amended
first.

1. **The agent can never watch, so the game must remember.** Token cost and
   loop latency make live observation impossible at any price. All evidence
   is recorded before anyone asks, to disk, in schemas sized for a model's
   context.
2. **Verdicts, not dashboards.** Every agent-facing surface is
   non-interactive, machine-readable, and exit-code-meaningful. A number that
   requires a human glance to interpret is dead weight.
3. **Attribution over aggregation.** A global counter ("940 draw calls") is
   the starting point, never the answer. Every metric must resolve toward a
   `track()` entity id, and through it toward a construction site in source.
4. **Never conclude past the evidence.** Truth grades on every measurement,
   noise floors on every comparison, "no detectable change" as a first-class
   result, and stated limits instead of degraded guesses.
5. **The ruler is not the agent's to hold.** Measurement runs outside the
   agent's write path; what cannot be prevented (a local agent can edit
   anything) is made expensive and visible instead.
6. **Own the protocol, borrow everything else.** three.js counts
   (`renderer.info`), stats-gl times the GPU, Chromium runs the frames,
   Chrome DevTools profiles functions, Spector captures draw state. sloptimize
   owns identity-attached measurement and the loop — nothing else.

---

## 1. Architecture

Five components, one product:

```
game (browser) ──┐
                 │  in-page runtime: recorder, census, attribution
                 │  (src/, injected or imported; reads @slopjs/inspector ctx)
                 ▼
vite plugin  ────►  .sloptimize/  on disk  ◄──── CLI (bin/sloptimize.mjs)
(vite/plugin.js)    the agent's reading room     bench, check, attribute, doctor
                 ▲
                 │  MCP server (mcp/) — live tools against the paused world
                 └  launched Chromium (bench only, optional)
```

- **In-page runtime** — samples frames, maintains the ring buffer, detects
  hitches, walks the scene for the census, executes bisection while paused.
- **Vite plugin** (`sloptimize/vite`) — dev-only (`apply: 'serve'`), exposes
  `/__sloptimize/*` endpoints, lands payloads in `.sloptimize/`. Composes
  with `@slopjs/inspector/vite`; requires it in v0 (see §2).
- **CLI** — `sloptimize check|bench|attribute|report|doctor`. The commands an
  agent runs in its shell; also the hook's substrate.
- **MCP server** — optional, stdio, for the live paused-world tier.
- **Files** — the primary agent interface. File-first, tools-second, same as
  slopjs: a hook or a `Read` needs no protocol.

### 1.1 Directory layout on disk (in the game project)

```
.sloptimize/
  profile.json          rolling summary: current medians, p95, counters, regime
  perf.jsonl            hitch records, append-only
  census.json           per-entity cost census, from the last walk
  bench/<name>.json     one bench run, by snapshot name + timestamp
  bench-history.jsonl   the ledger: every bench comparison ever, append-only
  goldens/<name>.png    correctness-gate reference frames (gitignored)
budgets: in the game's source, via tune('perf.budget.*') — see §7
```

`perf.jsonl` and `bench-history.jsonl` are **not** gitignored (they are the
audit trail); `goldens/` and `bench/` are.

---

## 2. Platform contract with `@slopjs/inspector`

sloptimize peer-depends on the inspector and consumes only public or
to-be-published surfaces. v0 requires the inspector's vite plugin to be
present (it supplies the pause, the IDs, the bridge security model). The
**platform asks** — small additions the inspector must grow, to be proposed
as PRs there, listed here so the dependency is explicit:

| ask | why sloptimize needs it |
|---|---|
| `onFrame(cb)` hook on the render interception (`src/discover.js` wrap) | the recorder's sampling point; called once per `renderer.render` with `{ renderer, scene, camera, timestamp }`. Without it we would re-wrap `render` and fight the inspector's own wrapper. |
| camera state included in `snapshot.capture()` / restored by `restore()` | identical workload requires identical view; today snapshots omit the camera. |
| a documented `captureFrame()` that works while paused | the correctness gate's golden frames; the inspector already solves `preserveDrawingBuffer` timing — expose it. |
| read access to the tracked registry (`all()`, `idOf`, `pathOf` — already exported) | census attribution to entity ids. Already public; listed for completeness. |
| `applyOp` visibility ops honored while paused with a forced re-render | measured bisection = toggle, re-render, read `renderer.info`. |

Until an ask lands upstream, the corresponding sloptimize feature ships
degraded and says so in `sloptimize doctor` (principle 4) — it does not
monkey-patch around the inspector.

---

## 3. The flight recorder

### 3.1 Sampling

- Source: the `onFrame` hook (§2). Per frame, read `performance.now()` delta
  between render calls **and** the wall time spent inside the render call
  (wrap start/end), plus `renderer.info.render.{calls,triangles,points,lines}`,
  `renderer.info.memory.{geometries,textures}`, `renderer.info.programs.length`.
- Cost budget: **≤ 0.2ms per frame, zero allocations on the steady path**
  (pre-allocated ring slots; strings only at flush time). The recorder must
  never be the hitch it reports.
- Ring buffer: 600 frames (~10s at 60fps) of full samples, in memory, always
  on while the plugin is active — panel open or closed, paused or running.
  Pause state is recorded per sample (`paused: true` frames are excluded from
  budget checks but kept for continuity).
- Flush: every 2s (aligned with the inspector's refresh throttle), write
  `.sloptimize/profile.json` — the rolling summary, not the ring.
- Per-frame strings the host may pass and the recorder stamps at mint:
  `phase` (the host's moment axis — menu/boot/launch/match…) and `ctx` (the
  host's canonical situation, §3.7). Both are strings the host caches and
  hands along; the recorder allocates nothing for them.

### 3.2 `profile.json` (rolling summary)

```json
{
  "at": "2026-08-23T12:00:00.000Z",
  "regime": "hardware",            // "hardware" | "software" | "unknown" — see §6.4
  "window": { "frames": 600, "seconds": 10.4 },
  "frame": { "medianMs": 8.1, "p95Ms": 15.2, "insideRenderMs": 4.2, "fps": 60 },
  "render": { "calls": 940, "triangles": 1200000, "points": 0, "lines": 12 },
  "memory": { "geometries": 312, "textures": 48, "programs": 17 },
  "budgets": { "checked": 3, "breached": ["perf.budget.draw_calls"] },
  "paused": false
}
```

A field the runtime cannot measure is **absent**, never `0` (the inspector's
em-dash rule, inherited as JSON absence).

### 3.2b `profile` lines in the ledger — the host's own frame, unattended

`profile.json` is overwritten every two seconds and carries what the
recorder can measure from outside the loop. A host that profiles itself
(§7 of INTEGRATION) knows far more — where its loop spent the frame, by
named section, and what its counters read — and until 0.5 that knowledge
lived only in the host's own panel, so every "did the fix move it?" needed a
person to open the panel and paste. So the host may append a `profile`
record to `perf.jsonl` on a slow cadence (every ~10 s in play; the runtime
must never let this be the hitch it reports):

```json
{
  "type": "profile", "at": "2026-09-10T09:19:46.100Z",
  "build": "v1789060823926", "phase": "play", "ctx": "combat=yes,hull=elong-x,…",
  "regime": "hardware",
  "window": { "frames": 120, "seconds": 2.0 },
  "frame": { "medianMs": 16.7, "p95Ms": 25.0, "bodyMs": 18.2 },
  "sections": { "render": 4.47, "crowd.bodies": 3.38, "entitySync": 1.99, "…": 0 },
  "counts":   { "rig.posed": 154.9, "rig.moved.posed": 73.9, "net.delta.rows": 8.7, "…": 0 },
  "gauges":   { "rig.machines": 633, "corpses.live": 20 }
}
```

`sections` are mean ms per frame over the window, biggest first;
`counts` are mean per frame; `gauges` are the window's last value. Names
are the host's vocabulary and sloptimize never interprets them beyond
display and arithmetic. A window (`summarizeWindow`) folds every profile
line inside it by MEDIAN per name — one firefight is one sample, not the
build's number — and a fix (`buildFix`) carries `moved`: every section
before → after, and the counters whose relative change is a fifth or more.
`sloptimize report` prints the newest line; `sloptimize fix` prints
`moved`. Profile lines are evidence for build windows, like beats.

### 3.3 Hitch detection and `perf.jsonl`

A hitch is a non-paused frame whose delta exceeds
`max(2 × rolling median, budget frame ms × 1.5)` — relative and absolute
guards together, so a 30fps-by-design game does not report every frame. Per
hitch, append one record:

```json
{
  "type": "hitch",
  "at": "2026-08-23T12:00:01.100Z",
  "frame": 8412,
  "frameMs": 41.0,
  "medianMs": 8.1,
  "insideRenderMs": 6.0,
  "delta": {
    "calls": +12, "triangles": +48000, "programs": +3, "textures": +2,
    "geometries": 0
  },
  "world": {
    "spawned": ["enemy_17", "enemy_18", "auto:mesh_1f2a"],
    "removed": [],
    "camera": { "position": [4.1, 12.0, -30.2], "quaternion": [0,0.7,0,0.7] },
    "inputsHeld": ["KeyW", "Mouse0"]
  },
  "classification": {
    "guess": "shader-compile",
    "confidence": "medium",
    "evidence": "programs +3 in the hitch frame"
  },
  "snapshotRef": "hitch-8412"        // present iff auto-snapshot succeeded, §5
}
```

Classification vocabulary (closed set, extensible only by spec change):
`shader-compile` (programs delta > 0), `texture-upload` (textures delta > 0,
programs 0), `spawn-burst` (spawned length above threshold),
`gc-or-upload-by-elimination` (no counter moved), `long-render`
(insideRenderMs dominates), `gpu-bound` (`gpuMs` dominates), `long-script`
(frame delta dominates, insideRenderMs small, and the GPU did not take it),
`host-attributed` (a span the HOST's own instrument measured inside the gap
explains at least half of the frame's excess over its median — see below).
Multiple guesses allowed, ranked. `confidence` is `low | medium | high` and
the `evidence` string is mandatory — a guess without its reason is banned by
principle 4.

`gpuMs` is OPTIONAL and its absence is not zero. `insideRenderMs` is wall
time the CPU spent inside the render call, and on a GPU-bound frame that is
small — the CPU queues the commands and returns, and the cost lands
afterwards in the driver. A frame waiting on the GPU and a frame running a
long script are therefore the same shape from the CPU's side, and a host that
cannot measure the GPU sees both as `long-script`; that is the honest verdict
for it, and it keeps its old confidence. A host that CAN measure separates
them, and the same number sharpens the other side: a long frame whose GPU was
idle is `long-script` with confidence, not by elimination. `src/gpu.js`
(`createGpuClock`) is the reference collector —
`EXT_disjoint_timer_query_webgl2`, results a few frames late by design,
discarded on `GPU_DISJOINT_EXT`, null where the extension is absent. A record
carries `gpuMs` only when somebody counted, and `reclassify` keeps it in the
verdict when a host re-seals its attribution. This answers "was the GPU the
frame"; whether ANOTHER process held the GPU is a different question —
`compare` flags it across two sides (uniform change, unchanged composition),
and within one run it is not detected.

`host-attributed` ranks FIRST whenever it applies, ahead of every
counter-derived guess, and by-elimination is never appended behind it: a
name the host measured beats a shape inferred from deltas. It is normally
absent at mint time — a host seals its own attribution after the frame —
and is reached through `reclassify(rec, spans)` at drain, which stamps the
spans on the record (`attributed`, largest first, at most three) and re-runs
the verdict. Its evidence prints both numbers (`mesh:step 12.3ms of 14.1ms
excess, host-instrumented`); confidence is `high` at four fifths of the
excess, `medium` at half; a span under 2 ms is noise whatever its share. The
footprint (§3.7) keys such a hitch on the span (`span:<label>`), ahead of
mints and sections. The record that motivated this: a game stepping its
whole match server in a promise continuation between frames, ~10 ms a tick,
filed 4,338 times as `gc-or-upload-by-elimination` while the host's stall
recorder could have named it on every one.

Rate limit: at most 1 record per second and 500 per session. The second is
a WINDOW and its record is its WORST hitch: a hitch opens the window, a
bigger frame inside it takes the record over, and the hitches that lost are
counted onto that record's `droppedSinceLast`. The record leaves on the
first frame after the window closes; `drainRecords({ final: true })` — the
host is going away — closes it early. Past the session cap, hitches are
counted onto the next record through (silence must mean nothing was dropped
— the inspector's selection-block rule, inherited). Keeping the FIRST hitch
of a second instead would blind the instrument exactly when it matters: a
tab dropping one frame a second at a 120 Hz grade would swallow the 300 ms
freeze that landed 200 ms after one of them.

### 3.5 Usermarks — the human's half of hitch detection

The automatic threshold cannot see "it feels wrong": steady-but-low fps,
micro-stutter under the hitch bar, jitter that only a hand on the mouse
notices. So the recorder exposes one more verb:

- `usermark({ windowMs = 5000, note, inputsHeld, world })` — freeze the
  trailing window of the ring into one appended record: window frame count,
  median/p95 over the window, and the **five worst frames ranked**, each with
  its counter deltas and the same closed-vocabulary classification an
  automatic hitch gets.
- The host binds it to a chord (the reference integration uses
  **Ctrl+F11**) and shows a one-line confirmation. The press is the
  human's timestamp; the ring is the evidence; the record is the labeled
  training example an agent can read cold.
- Usermarks share `perf.jsonl` (type `"usermark"`), bypass the 1/s hitch
  rate limit (a human press is already rate-limited by a human), and count
  against the 500/session cap.

This section exists because the product's first field deployment asked for
exactly this, in the operator's words: "whenever a bottleneck or jitter is
detected, I can press a unique shortcut which will save the keyframe and use
all data recorded from the last 5 seconds to identify the bottleneck."

### 3.4 What the recorder does not do

No JS stack sampling (DevTools' job), no per-frame heap snapshots (cost), no
network waterfall. `performance.memory` (Chromium-only) is sampled at 1Hz
solely to support the `gc` classification, and its absence downgrades that
guess's confidence — it never blocks a record.

### 3.6 Coordinate continuity — jitter records

Hitches are about TIME. The second thing an operator feels is about SPACE:
"my player unit/camera's coordinate suddenly jumping instead of smoothly
transitioning at every frame". So the runtime ships a second detector,
`createMotionMonitor`, fed once per rendered frame with the world position
of each TRACK the host cares about — the reference integration feeds two:

- `unit` — the point the view is arranged around (the host's view pivot:
  the eye on foot, the hull aboard, the spectated subject). Rotation-
  invariant by construction, so a mouse flick cannot move it.
- `camera` — the eye itself, `follows: 'unit'`, with `reach` = its distance
  to the pivot (the boom length), and HELD on every frame that carried look
  or zoom input (a flick swings a boom metres in one frame — intended).

The test is a one-step constant-velocity prediction from the previous two
samples; the residual `r = p − p̂` is how far the point landed off its own
trajectory (½·a·dt² for smooth motion — millimetres). A residual is a
CANDIDATE when `|r| > max(floor, ratio × predicted travel)`; it becomes an
EVENT only when the next frame REVERSES it (compared as velocity anomalies,
so a jump landing in a 400ms stall frame is still confirmed by the 17ms
frame after it). A residual that is not reversed is a change of motion —
a dash, a boom easing back out — and is never reported. Consecutive events
(≤3 frames apart) fold into one burst: one event is a `snap`, two or more
an `oscillation`; the burst posts as ONE record when it closes (or every
2s while it continues).

```json
{
  "type": "jitter",
  "at": "2026-09-01T19:17:02.130Z",
  "track": "unit",
  "kind": "snap",                    // "snap" | "oscillation"
  "frame": 8412,
  "jump": [0.6, 0.3, 0],             // the off-trajectory displacement, host units
  "units": 0.671,
  "travelUnits": 0.133,              // what constant velocity predicted for this frame
  "speed": 8.0,                      // host units per second before the jump
  "dtMs": 16.7, "medianDtMs": 16.7,
  "from": [12.1, 3.0, -4.2], "to": [12.83, 3.3, -4.2],
  "frames": 41, "durationMs": 683, "amplitude": 0.3,   // oscillation only
  "coincident": ["camera"],          // other tracks that jumped in the same frame
  "reach": { "name": "boom", "before": 10.0, "after": 9.1 },   // if the host samples one
  "classification": [ { "guess": "snap", "confidence": "high", "evidence": "…" } ],
  "phase": "play", "build": "v1788289826333"
}
```

Classification vocabulary (closed): `snap`, `oscillation`,
`long-frame-catch-up` (the jump landed in a frame ≥ the host's `longFrameMs`
— its sim's dt clamp, default the 100ms hitch bar — or ≥2× the median and
≥50ms: past the clamp the point moves by the clamp while the prediction
scales with the clock, so the residual is the stall's, not a jump's),
`follows-track` (the track jumped in the same frame as the one it declares
it follows — the passenger, not the cause), `reach-change` (the point's
distance to its anchor changed by ≈ the jump — a boom clamp or a zoom, not
a teleport). Explanations rank ahead of the kind. Every guess carries
evidence.

Host contract: the host says which frames are HELD (input-driven, paused)
and when the view was CUT on purpose (camera mode flip, spectate target
change, respawn, session boundary) — the detector never guesses intent.
Rate limits: one record per second PER TRACK (a unit that teleports takes
its camera with it in the same frame, and the camera's record is the one
that says so), 200 per session. The second is a window and its record is
the track's BIGGEST jump in it, the losers counted onto that record (§3.3);
the session cap's drops ride the next record through.

Stated limits: a pure rotation pop (a yaw snap) moves no coordinate and is
not detected; a snap that coincides with an equal-and-opposite velocity
change reads as a change of motion; the camera is judged only on frames
without look input, so a pop under a moving mouse is missed (the unit
track still sees it if the pivot moved).

### 3.7 Footprints, situation, and the issue catalogue

A ledger line is an OCCURRENCE. Two lines a day apart, on two builds, on
two players' machines, are very often the same thing happening again, and
a log that cannot say so cannot answer "how often does this happen" or
"what did we do about it". So every incident record carries a
**footprint**: the identity of its cause, apart from its occurrence.

```json
"footprint": { "v": 1, "id": "a3f92c1d", "key": "jitter|unit|snap|play|snap|horizontal|ctx:hull=elong-x,squad=duo,stance=helm" }
```

- `key` is readable and is exactly what was hashed: the record type, the
  phase, the closed-vocabulary verdict, whatever identifies the SITE (a
  hitch's minted `material@object` pairs, sorted and deduped; a jitter's
  track, kind and dominant axis — vertical vs horizontal; a warm's tag and
  kind), and the host's situation (below). Never the timestamp, the frame
  number, the exact milliseconds or metres, the build, the machine.
- `id` is FNV-1a 32 of `v<version>:<key>`, 8 hex characters — a dedupe key
  over thousands of causes, stable across runtimes, no dependency.
- `v` versions the derivation. A change to what enters a key is a new
  version, never a silent reshuffle of old ids; a reader re-derives a
  record stamped with an older version and keeps one stamped with the
  current one (the writer's word stands).

**Situation.** Time is not a facet of the cause; the game's STATE is. A
hitch at the helm of a heavy machine with a copilot aboard in a firefight
is not the same issue as the same hitch on foot in an empty lobby, and no
profiler can know which facets matter for which game. So the host declares
them: `context()` returns a few LOW-CARDINALITY facets — categories, never
positions or counters — the runtime canonicalises them once a second
(`canonicalContext`: keys sorted, `k=v` pairs joined by `,`, separators
scrubbed) and hands the string to the recorder per frame (`frame({ ctx })`,
`usermark({ ctx })`, the motion monitor's `meta.ctx`), which stamps it on
the record as `ctx`; host-built records take the current one at post. The
reference integration's facets: `stance` (foot|helm|crew|dead), `hull`
(the frame's name), `squad` (solo|duo|trio), `view` (fp|tps), `combat`
(yes|no, a ten-second window after any hit).

**The catalogue.** `buildIssues(records, { fixes, from, to, now })` folds a
ledger by footprint: one row per id with `count`, `first`, `last`,
`lastAgoMs`, `builds` seen, `worst` (with its unit), the last verdict's
evidence, the parsed situation facets, and `fixes` — every fix record whose
`footprints` names the id. Robots' records (`automated: true`) are left out
unless asked for. A fix names what it addresses:
`sloptimize fix propose --footprints a3f92c1d,… --title "…"` (also on
`sloptimize fix`); the catalogue answers "which fixes were applied to this
issue" by that join, and the before/after windows of each say whether it
landed.

Surfaces: `sloptimize issues` (the catalogue; `--fp <id>` for one issue's
history), `sloptimize report` (the top five), every `watch` wake line
(`fp=a3f92c1d ×7` — the count is the ledger's, seeded at arm), and the
debugger's **Issues** tab: every incident type grouped by footprint, most
frequent first, with `×N` and `last 3h ago`; picking a row opens its
history — key, first and last seen, builds, worst, last verdict, and the
fixes applied to it, or the exact command that would record one.

**Tier 0's site.** An attach record carries no mints, sections or spans;
it carries what the sampler saw (`topFrames`) and the cluster attach put it
in (`cluster.key`, which already merged a cause seen from an inlined leaf
into its caller's). Its site is the cluster frame's FUNCTION, else the
heaviest top frame's: `fn:isTurnBanned` — by name, never `url:line`, since a
content-hashed bundle and its line numbers move with every build and the
same cause on the next build must be the same row. An anonymous function
keeps its file with the bundler's hash stripped (`fn:(anonymous)@worker.js`);
a shader-compile's cluster frame is its creation stack head
(`create:WebGLRenderer.compile`); a hitch the sampler's gate left
unattributed names no site. Until 0.8 no reader looked at `topFrames`, and
every tier-0 hitch of every project was the one id `hitch|?|long-script`.
The derivation's `v` stays 1: only keys that had no site gain one, a bump
would reshuffle every host-instrumented id and orphan every fix linked to
them, and the collapsed tier-0 id never named a cause a fix could address.
A tier-0 page may also stamp its phase — `window.__sloptimizePhase =
'steady'` — so a run with distinct workloads is keyed and filtered
(`sloptimize issues --phase steady`) one phase at a time.

**Recurrence.** A footprint that recurs on a timer carries `recurs:
{periodSec, jitterSec, occurrences, gaps, missed, sessions}` — three ~600 ms
frames at a 15 s interval is an autosave's signature, and "recurs every
15.0 s ± 0.2" says timer, not player action, which is most of the
diagnosis. Gaps are read only within one session and one page boot (an
`armed` record restarts every timer); a gap of two or three periods is a
missed occurrence (one under the detection bar; never more than three
periods), gaps are taken per session (two players' timers interleave), and
the longest period that explains ≥80% of the gaps with a spread under 10%
of it wins. Four
occurrences at least: three are two gaps, which any two events have.
`issues` and the panel's Issues tab say it. A backgrounded tab's throttled
timers are not modelled.

Cloud path: the footprint is computed by the writer, so a service that
ingests many clients' records dedupes on `footprint.id` from day one; the
fold is the same code. The service is specified in the sloptimize-cloud repo
(`docs/superpowers/specs/2026-09-02-sloptimize-cloud-design.md`).

### 3.8 Run conditions — what a run was measured under, and the refusal

Every false performance conclusion this tool has been party to was a
comparability failure: an in-app frame body (26.37 ms) set beside an
attached run's rAF interval (34.7 ms) read as "+27% attach overhead" — it
was the second vsync on a 60 Hz display; a dev build sharing the GPU read as
a +46% regression. So a run carries a **conditions block**, and every verb
that sets two measurements side by side diffs the blocks first
(`src/conditions.js`, one table for all of them).

```json
{ "type": "conditions", "at": "…", "session": "vmH2bFxdZhz8", "tier": 0,
  "conditions": {
    "v": 1, "instrument": "attach", "mode": "timing", "regime": "hardware",
    "sampler": { "intervalUs": 10000 }, "headless": false,
    "recorder": { "minHitchMs": 25, "slots": true }, "browser": "Chrome/131.0.6778.86",
    "display": { "refreshHz": 60, "periodMs": 16.667, "from": "raf-cadence", "confirmed": true },
    "gpu": "ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 …)",
    "device": { "platform": "Windows", "cores": 16, "vw": 1600, "vh": 900, "dpr": 1, "…": "…" } } }
```

Attach writes the block into `runs/<session>.json` from the start, and a
`conditions` ledger line when the page reports its half and on every change
after (never phase-stamped: a `--phase` read must not drop it). The page's
half: the **display refresh rate**, read off rAF intervals — timestamps are
vsync-aligned, so the lowest common rate that explains ≥90% of a 120-frame
window is the display's (`src/cadence.js`); a rate stands once two windows
agree, and only rises on evidence (a steady 33.3 ms game reads 30 Hz until
one frame lands on the single period). A variable-refresh display has no
fixed period and says `refreshHz: null, cadence: "variable"`. The **GPU** is
the renderer string of the game's own context (never a probe context), and
it settles an `unknown` regime: a software rasterizer's name is `software`,
anything else `hardware`. The **device** is `browserDevice()`, re-read each
window so a resized window lands in the block (the block holds the last
state; a mid-run resize is not itemised).

A tier-1 host may write the same line itself; `refreshFromIntervals` and
`createRefreshTracker` are exported for its frame ring. A run with no line
still has what its records imply: `instrument` from its tier, `regime` from
its profile lines, `phases` from what its records carry.

**Material** — the comparison is refused: instrument (attach vs in-app),
run mode (`timing` vs `coverage`), regime, display refresh, GPU (driver
build numbers ignored), platform, CPU cores, drawing size (device pixels,
beyond ±10%), headless, sampler interval, drive script, and the phase mix
(skipped when `--phase` scoped both sides alike). **Minor** — said, not
refused: browser version, hitch floor, instance-slot watch. A material
field one side never recorded is **unverified**: listed, not refused —
every ledger written before the block existed would otherwise be orphaned. A side whose
own runs disagree is refused as mixed.

`compare` exits **3** on a refusal (SPEC §6.3 gave 3 to "incomparable") and
names each difference with why it matters; `--allow-mismatch` reads the
deltas anyway under a banner. `check` refuses with 3 when `budgets.json`
declares what its numbers were set for and the measurement differs:
`"perf.conditions": { "refreshHz": 60, "regime": "hardware", "pixels":
"1600x900" }` (keys are the table's: `instrument mode regime refreshHz gpu
platform cores pixels headless samplerUs drive phases`). `report` prints
the session's conditions, and when the median interval spans more than one
period, the vsync note: which steps the interval is made of, and that an
in-app frame timer measures the work, not the interval.

---

### 3.9 Asking the tab — the agent's channel to a running game

Everything above flows one way: the tab writes, the agent reads. The day
that was not enough: an agent working a hitch needed the frame's sections
NOW, a ten-second capture, a CPU sample — and every one of them meant a
person at the keyboard. So the agent may ask, files-first:

```
sloptimize ask profile              # the host's frame by section, now
sloptimize ask capture 10           # the host's own ten-second capture
sloptimize ask cpuprofile 5         # JS self-profiling sample (Chromium, js-profiling document policy)
sloptimize ask eval "<js>"          # code delivery — dev switch only
```

`ask` appends `{id, kind, arg, at}` to `.sloptimize/ask.jsonl`. The host's
dev ingest, on the tab's next rolling-state post, answers with the pending
requests (`pendingAsks(askText, ledgerTail)`: written, not yet answered, not
older than two minutes) instead of an empty 204; the tab does the work and
posts one `answer` record — `{type:'answer', id, kind, ok, result | error,
ms}` — into perf.jsonl through the same records post; the CLI waits for it
by id. No new socket, no listener in the tab, and a request can be written
by anything that can write a file.

`eval` is the code-delivery lane: the agent puts a probe into the running
client — a counter it did not have, a walk of the scene, a one-off timer —
and reads the answer, so the shipped bundle need not carry every
instrument an investigation might want. It exists ONLY behind the host's
dev switch (the same one that arms the ingest); a production build has no
channel at all, and the host must refuse the kind wherever the switch is
off, not merely hide the CLI. Answers are truncated by the host to a sane
size (64 KB) — a probe that wants more writes a record and reads it back.

### 3.10 The incident ticker — seen when felt

A hitch that reaches the ledger a poll later and the panel on a chord is
still invisible at the moment it happened, which is the moment the person
at the keyboard can say what they were doing. So every record the tab
mints is also a line in a corner of the page as it is minted — the
recorder's hitch with the classifier's guess and evidence, the motion
monitor's jump with its track and distance, an error with its message, a
GPU stall with its wait, a host record with its type — for a few seconds,
newest last, a handful at a time.

```js
import { createTicker } from 'sloptimize';
const ticker = createTicker({ corner: 'bottom-left', offsetPx: 28 });
// wherever drained records are posted:
ticker.push(records);
```

The ticker is a sink, not a detector: it holds no threshold of its own.
Whether a frame is a hitch, a movement a jump or a wait a stall was decided
by the recorder, the motion monitor or the host with the ring in front of
them (§3.3, §3.6); the ticker would only be guessing the same thing with
less. `describeRecord(rec)` / `lineOf(rec)` are the pure half — the same
line for a console or a host overlay — and bookkeeping records (`profile`,
`heartbeat`, `armed`, `warm`, `answer`) are never lines.

### 3.11 Game counters — throughput over the game's own clock

Frame time is half a verdict. A field team shipped a frame-time win that
cost throughput, and only their own `deliveredPerSimMinute` caught it. Any
game has one: deliveries, requests served, entities processed, projectiles
simulated. Two page globals, defined by attach before any page script (a
tier-1 host puts the same fields on its `profile` lines):

```js
window.__sloptimizeCount('delivered', n);        // what the game did (default n = 1)
window.__sloptimizeClock('sim', simMs, 1000);    // how much GAME time passed: value, units per second
```

Every profile window carries `tally` (totals in the window — every name seen
so far, zero included: a counter that stopped is the finding), `clock:
{name, seconds}` (the game clock's advance) and `window.seconds` (visible
wall time). Rates divide by the **game clock** when one was supplied, and by
wall time only when not. Wall time over-credits a faster build: rendering
20% faster covers 20% more simulated world per wall second, so a fixed-
timestep game's deliveries per wall second rise with no throughput gained —
the frame win counted twice (the field team shipped this bug in their own
harness, then fixed it to "per minute of sim time"). Per frame is wrong the
other way. Pause, bullet time, a sim-speed control and a variable tick all
need the clock; a networked game's "entities synced per second" may want
wall time — the game decides by supplying a clock or not.

Clock-normalised totals are kept apart from wall ones (a window before the
game set its clock never enters a clock rate); a window whose clock went
backwards (a new game, a reload) is dropped whole; a run that reported two
clocks has no rate. The denominator joins the run's conditions
(`counters.denominator`: `clock:sim` or `wall`) and compare refuses a wall
side against a clock side (§3.8). `report` prints the rates and warns when
they are per wall second; `compare` reads one row per rate (`rate delivered
/sim-s`) against its noise floor — a significant FALL is a regression under
`--fail-on-regression` unless the rate's budget is `{max}`; `check` judges
`perf.budget.<phase>.rate.<name>: {min}` or `{max}` (§7.1).

### 3.12 Coverage runs — what the run never CALLED

`touched` asks whether a changed file ran, from samples. A field team's
worst miss was the inverse: a whole subsystem never ran because the bench
city contained none of it — and module granularity would have missed it as
well. `TrafficLight.js` LOADED: the class was defined, its manager was
constructed, and the manager's `tick()` ran every frame over an empty map.
The module reads as executed; `TrafficLight.prototype.update` had **0
calls**. The unit is the function.

`attach --coverage` is its own run mode: V8 precise coverage, function
granularity with call counts (`Profiler.startPreciseCoverage({callCount:
true, detailed: false})`), started before the attach's reload, with no
sampler. Precise coverage is not free (it keeps feedback vectors alive), so
the run's conditions say `mode: "coverage"` and compare and check refuse it
as a timing side (§3.8, §7.1); best-effort coverage is not a substitute — it
can report a called function as uncalled. The page's old document's scripts
(same URLs, a few frames of counts before the reload) are told apart by
execution context. At stop, `coverage/<session>.json` holds every function
of every script of the measured document: name, source line/column, end
line, call count, size.

`sloptimize coverage [--session|--build] [--map …]` reports, largest modules
first: modules that **loaded and sat idle** (functions never called; ≥ half
uncalled is marked IDLE — bench content missing?), modules loaded with
nothing run, and repo files that **never loaded** (beside the loaded code;
tests, tooling, declarations and dependencies excluded — a dead import, a
stripped feature, or a feature the run never reached). `--changed` /
`--since <rev>` is the exact `touched`: git's changed line ranges mapped to
the innermost function each line sits in, with its call count — exit 1 when
any changed function was never called or a changed file never loaded. A
build's runs are summed. A bundle needs its map.

### 3.13 Drive scripts — what the run DOES

A harness that holds the camera still cannot test what only a moving camera
shows: one field game's ghost instances (drawn at stale positions) survived
every automated check and only a person saw them. Every game's camera and
input are its own, so the script is the game's — a module run on the
recording's timeline:

```js
// drive.mjs
export default async function drive({ phase, at, eval: run, until, key, move, click, drag, wait, cdp, log }) {
  await until('window.game?.ready');
  await phase('orbit');
  await run('game.camera.orbit({ seconds: 20 })');
  await at(20, () => phase('steady'));
  await key('w', { holdMs: 2000 });
  await at(60);
}
```

`attach --drive drive.mjs` starts it once the reloaded document has armed
and loaded (never against the old one); the run ends when the script does,
`--duration` is then its time limit (a drive cut short in one of `--runs N`
stops the set — a partial run is not one of N equal runs), and a throw ends
the run with exit 1. `drive` ledger records mark start, end and error. The
script decides the workload, so its content hash (`sha256:…`, the name is
not identity) joins the run's conditions and runs of two scripts — or one
script against none — never compare (§3.8). MCP: `attach_start {drive}`.

### 3.14 Long sessions — live GPU objects and the heap, as trends

Players run long sessions, and a slow leak surfaces in reviews rather than
reports. For a three.js game the leak is usually not the JS heap: merged
static geometry rebuilt on every map edit, with a dispose that misses,
grows the GPU's live buffers monotonically and is invisible to every frame
metric. So the tier-0 heartbeat carries `gpuLive` — live objects per kind
(buffers, textures, programs, shaders, framebuffers, renderbuffers, vertex
arrays; WebGPU buffers and textures), counted at the graphics API as
created − deleted − collected (a `FinalizationRegistry` counts out wrappers
the page let go of) — and `three: {geometries, textures, programs}` from
`renderer.info` when three's devtools hook hands the renderer over (not
under `--no-slots`). The pipeline adds `heap: {usedMB, totalMB, source}`
from `Runtime.getHeapUsage` to every heartbeat.

A live heap reading is a sawtooth, so its trend is fit to the floor (the
minimum of each three readings) and says so; `attach --heap-gc` forces a
collection before each minute's reading (`source: "post-gc"` — the page
cannot force one itself without `--expose-gc`, but the CDP connection can).
`attach --heap-snapshots` writes `heap/<session>-start.heapsnapshot` (~30 s
in) and `-end` at stop, for DevTools' Comparison view. Both pause the page,
so both are conditions of the run (`soak`) and such a run never compares
with an ordinary one. `report` prints each series' trend once a session has
5 minutes and 5 beats: first → last, per hour, R², the share of rising
steps, and `GROWING` when the fit explains the series (R² ≥ 0.6), BOTH
halves of the session climb (a level load steps up once and holds — not a
leak), and the rise is at least a tenth of the start (and 2 MB / 5 objects).

### 3.15 Phases as spans — duration, cost per unit of work, sections with call counts

A one-off phase — a load, a level transition, shader warmup, asset
streaming — has a figure no frame metric carries: how long it took. And
that figure alone does not travel: a 1469-road city loading in 9 s and a
286-road one in 1.1 s are both healthy, and "load: 9 s" says neither. The
tier-0 recorder makes `window.__sloptimizePhase` an accessor, so every
assignment is timed where it happens (a load that sets `'load'`, runs 25 s
inside one frame and sets `'play'` is a 25 s span, though no rAF saw it).
Two optional calls hang figures on the span the page is in:

```js
window.__sloptimizeScale('roads', 1469);                 // what the phase worked on
window.__sloptimizeSection('createSidewalks', ms, calls); // named work, with its call count
```

A span closes on the phase change — a `phase-span` record: `phase` (the
one that ENDED), `span` (id), `ms` (exact), `scale`, `sections: {name:
[ms, calls]}`. The open span is snapshotted (`open: true`, `ms` so far — a
lower bound, never read as the phase's duration) with the profile window
and the heartbeat when something on it changed. Sections belong to the span
open when they arrive: report them before leaving the phase. A hitch is
filed under the phase that covered most of its frame (stamped at emit time
instead, a 2 s load whose last statement set `'play'` was a play hitch).

- `report` prints `phases: load 9000 ms · 1469 roads → 6.127 ms/road` and
  each phase's sections as `createSidewalks 23060 ms x3747 (6.154 ms/call)`.
- `compare` reads `phase <p> ms`, `phase <p> ms/<unit>`, and per section
  (named `<phase>/<name>`, so two runs' rows always line up)
  `total ms`, `calls`, `ms/call` as rows against their noise floors, and
  states which factor of each section moved: `same call count, 31x ms/call
  → the work PER CALL changed (look inside it)` versus `same ms/call, 32x
  calls → it is CALLED more (look at its callers)` — two bugs with two
  fixes that the total alone cannot tell apart (within 10% reads as the
  same). A phase whose sides worked on different sizes has its absolute
  rows marked `unlike` (never significant, never a regression), the
  per-unit row is the comparison, and the section verdict reads calls per
  unit. Per unit assumes cost linear in the unit; runs of one build at two
  sizes check that.
- `check` budgets `perf.budget.<phase>.phase_ms` and
  `perf.budget.<phase>.ms_per.<unit>` (§7.1) — the latter the one budget
  that holds across inputs.

A phase run twice in one run (a reload, a second level) reads as its mean
span; per unit is total ms over total units. A tier-1 host may write the
same `phase-span` records to its ledger.

### 3.16 Behavioural equivalence — the first tick two builds disagree

A many-agent game's biggest optimisations — staggering half the per-agent
update, moving the sim into a Worker — rest on "the simulation is
identical", and a field team's plan said in writing there was no way to
check it (an earlier refactor had shipped on an unverified claim). Seeding
is the game's; comparing is ours. The game pushes, per tick:

```js
window.__sloptimizeSim({ seed: 42, tickHz: 60, save: 'bench-city' }); // what the run simulates
window.__sloptimizeTick(tick, { agents: h1, signals: h2 }, { delivered, meanSpeed }); // digest (named parts) + summary values
```

The page batches ticks (120, the profile window, the heartbeat, a hidden
page, and attach's stop all flush) and attach writes them to
`ticks/<session>.jsonl` — never the ledger: one header line, then `{t, d,
v}` per tick. `createTickLog` (`sloptimize/ticks`) writes the same file
from a headless Node sim, faster than real time; a sim in a Worker posts its
digests to the page, which calls `__sloptimizeTick`.

`sloptimize equivalence <A> <B> [--ticks N]` (a build — its newest run —, a
session, or a tick-log path):
- **exact** (default when both sides carry digests): `identical through tick
  5000`, or `first divergence at tick 1841 (identical through 1840)` with
  both digests and, for named parts, which differ (`differs: agents
  (identical: rng)`).
- **`--tolerant`** — for changes that alter state ON PURPOSE (a stagger, a
  LOD sim, a reordered float sum; exact reports tick 1): windowed means of
  each summary value (`--window 60` ticks) within a relative `--tolerance`
  (0.02): `within`, or `meanSpeed drifts 13% from tick 1800`.
- **refused** (exit 3) when the runs simulated different things — seed,
  tick rate or save differ. Said, not refused: a seed or tick rate not
  declared on both sides (a sim stepped by frame time diverges whenever
  the frame rates differ), and a drive script on either side (its input is
  wall-clock timed; input that reaches the sim diverges whatever the code
  did — apply input by tick, or none).
- **cannot judge** (exit 5) when fewer than `--ticks` ticks are in both logs
  and nothing diverged — never "identical".

Exit codes: 0 identical/within · 1 diverged/drifted · 3 refused · 4 no tick
log · 5 too few common ticks. MCP: `check_equivalence`.

### 3.17 Scaling sweeps — cost against N, per phase, with a fitted exponent

One agent count says which phase is biggest, never which is worst BEHAVED:
a 2 ms quadratic phase beats a 20 ms linear one as soon as the player builds
a bigger city. The game registers a knob, `window.__sloptimizeKnob('cars',
(n) => sim.setCarCount(n))`, and `sloptimize sweep --knob cars --values
1000,3000,5000,9000 --launch <url> [--runs 2] [--settle 5] [--duration 20]`
measures each level, smallest first, in its own attached session (the page
reloads per level, so no pool or cache grown at 9k leaks into the 1k
reading): a drive waits for the knob, sets it, settles in `sweep-settle`,
then measures in phase `sweep` with N as the phase's scale (§3.15). Rows:

| row | from |
|---|---|
| `frame ms` | the measured span's mean frame (its ms / its frames) |
| `section <name> ms/call` | the host's `__sloptimizeSection` — called once a tick, ms per tick |
| `fn <name> ms/frame` | a function's sampled self time per frame of the span (the 8 heaviest at the largest level) |
| `thread <name> ms/task` | a worker's mean task — its own loop's tick (§3.18); `busy %` when its tasks are too short for the sampler, merge, or it never idles |

Each row gets the log-log least-squares exponent over every run with its
95% interval, the slope of every adjacent step (a fixed overhead flattens
the first; the last predicts the next size), and a shape only as strong as
the interval: `linear` (≤1.2), `SUPER-LINEAR`, `QUADRATIC or worse` (≥1.8 —
n·log n over a decade reads ~1.15), `bending upward`, or `noisy — more runs
a level` (interval wider than 0.6) / `two levels: …`. The frame row answers
"how many agents": holds the budget (`--frame-budget`, 16.7 ms) through N,
over at M, crossing interpolated only from a level clearly under it (a
vsync-locked frame sits AT the budget and gives no slope), extrapolated past
the last level only from the last step and labelled EXTRAPOLATED. Saved to
`sweeps/<id>.json`; `sweep --show [id]` re-reads; MCP `get_sweep`. Phase
edges rotate the sampler (their own 1 s cooldown), so a phase shorter than
the 10 s window still owns its samples.

A target that is not a URL — an Electron harness with a data dir and a
spec file — is started by `--exec "<cmd>"` (attach's launcher, §3.19's
too): `{port}`, `{tmp}` (a fresh data dir, removed after) and `{value}`, the
level's N. With `{value}` in the command the launcher sets the level and no
page knob is needed.

An exponent BUDGET (`perf.budget.exponent.<metric>`) is deliberately not
built yet: it needs real sweeps to show how wide the interval runs.

### 3.18 Worker threads — profiling where the simulation went

A game that moves its sim into a Worker took the work out of the page's
sampler: the report showed a healthy 6 ms main thread and nothing of the 16
ms of sim beside it. With a child-session transport (attach over CDP, and
`attachInApp` in Electron), the pipeline sends `Target.setAutoAttach
{waitForDebuggerOnStart, flatten}`; each dedicated or shared worker arrives
PAUSED, gets a sampler at the page's interval, and is released
(`Runtime.runIfWaitingForDebugger` always, even when its sampler failed — a
paused worker is a hung game; an out-of-process iframe is released
untouched). Workers roll on their own chain every window and at stop, never
on the record chain — a worker's stop waits for ITS current task — and each
stop is given 3 s. Each folds into the run file as a thread of its phase
(`phases.<p>.threads["worker[sim]"]`: samples, busy and wall ms, functions
with hot lines); the worker's name is its `new Worker(url, {name})`, else
its script's file name. The workers sampled join the conditions
(`sampler.workers`): a worker-profiled run does not compare with a
page-only one. `attach --no-workers` turns it off.

`report` prints `threads: frame 16.7 ms · main 3.6 ms/frame (22% busy) ·
worker[sim] 57 ms/task (p95 64) × 13/s (78% busy)` — busy is sampled
non-idle time over the chunks' wall time; main's ms/frame is busy × the
frame median. A worker is read by its TASKS instead: a worker that runs its
own loop has no frame to be "per", and a field report read "worker 6.2
ms/frame (78% busy) → no thread saturated" for a sim spending 57 ms a tick
and falling behind its clock. A task is a run of busy samples between idle
ones (the run file keeps them per thread as a histogram by length; a run a
chunk edge cuts is counted apart, as `open`). Read honestly: tasks of ≤2
samples are only `tasks ≤20 ms`; a saturated worker's idle gaps are mostly
shorter than one sample, so its tasks merge — said as `back-to-back tasks`,
never as one long task; a worker with only cut runs `never idle`.

A task is still not a TICK: one worker task can run several sim ticks (a
field run read 84 ms/task × 5.6/s for a sim stepping 57 ms × ~17/s). So
the attach defines `__sloptimizeTickMs(ms)` in every worker it samples,
before the worker's first instruction, and on the page: the sim calls it
once per tick with what the tick took. The marks ride each worker
rotation's batch, fold into the run file as the thread's `ticks` (a
histogram, 1 ms buckets to 200 ms), and every reader prefers them:
`worker[sim] 58 ms/tick (p95 72) × 13.2/s (the game's marks)`, `compare`'s
`thread <name> ms/tick`, the sweep row, and the `over-tick` verdict.

Each worker's heaviest functions follow, and a verdict:
- `sim-behind` — the game clock (`__sloptimizeClock`, §3.11) runs under
  0.95× real time, at ANY busy share: a tick that outgrew its budget falls
  behind with idle time between ticks;
- `worker-bound` — a worker ≥85% busy while main is under 60%;
- `main-bound`;
- with a clock that keeps real time, `headroom`;
- with no clock, `over-tick` when a declared `__sloptimizeSim({tickHz})`
  budget is shorter than the worker's median task, else `unjudged`: "cannot
  judge sim-behind: no __sloptimizeClock" — idle time is not headroom for a
  decoupled sim.

`compare` reads `thread <name> busy %`, main's `ms/frame`, a worker's
`ms/task`, and each worker function's share of its own thread (`fn
worker[sim]:step@sim.js %thread`).

### 3.19 Timelines — a metric across commits, a cliff or a staircase

A 12-day regression was found by hand: check out, build, launch, attach,
write the number down, next commit. `sloptimize timeline --commits a,b,c |
--range A..B [--every N] [--build-cmd "<cmd {commit}>"] --launch <url> |
--exec "<cmd {port} {tmp} {commit}>" [--runs 1] [--settle 5] [--duration
20] [--metric <name>] [--repo <dir>]` does the loop: a dirty working tree is
refused, each commit is checked out detached, built (output to
`timelines/<id>/<sha>.build.log`; a failed build is a step marked
`build-failed` and skipped over), launched and attached with the commit as
its build id, settled in `timeline-settle` and measured in phase
`timeline` — the same window every time — and HEAD is restored whatever
happens, signals included. `--drive <script> [--phase p]` measures a
scripted workload instead.

The default metric is the app's own frame body (`__sloptimizeFrame`,
§3.20) when every step has it, else `main busy ms/frame` — sampled
main-thread work per frame of the span: a tier-0 frame interval is
vsync-quantized, and 2 ms and 8 ms of work both present at 16.7. The noise
floor is measured: twice the spread of a commit's own runs (`--runs ≥2`),
else three times the typical step of a range of ≥5 commits (most commits
change nothing), else an assumed 10% of the median, said as assumed. Then:
`CLIFF at <sha>` (one step ≥60% of the change: that commit is the
regression), `STAIRCASE` (≥2 steps above the floor, none dominant: no single
revert brings it back), one step plus drift, `DRIFT` (no step above the
floor), or `flat`. Each step that moved gets its profile diff: functions in
ms/frame, self AND inclusive (a cost inside a shared helper shows only as
its caller's inclusive time), plus sections and threads. Saved to
`timelines/<id>.json`; `timeline --show [id]` re-reads; MCP `get_timeline`.
Exit 0 measured, 2 bad usage or a dirty tree, 4 fewer than two commits
measured.

### 3.20 Frame pacing, the host's frame timer, and what three compiles under

**Pacing.** A reduced-rate sim alternates short and long frames — tier 1 on
a field build read 5 ms / 60 ms, one long in two: a 15.4 ms median and 205
"hitches" for one steady pattern. Both recorders judge every 60 frames over
the last 120 (`framePacing`, cadence.js): two clusters at least 2.5× apart,
the long one ≥25 ms and tight (p90/p10 ≤1.5), the long frames on a stride
(≥80% of the gaps within one frame of the median gap). A change is said
only when two windows agree, as one `pacing` record (`state: on|off`,
`lowMs`, `highMs`, `every`, `meanMs`, `p95Ms`, `bandMs`); while it holds, a
frame inside the long band is PACED, not a hitch — a stall past the band
still is. Profiles and summaries carry `frame.meanMs` beside the median;
`report` prints the pacing line once.

**The host's frame timer.** An attached run's frame is a rAF interval, never
comparable with the app's own timer. `window.__sloptimizeFrame(bodyMs)`,
once a frame, hands it over: each profile carries `frame.bodyMs`
(median), `bodyP95Ms`, `bodyMeanMs`, `bodyFrames`; the run file and
`compare` read it as `frame body ms`; `report` prints it as the number to
set beside the app's unattached measurements.

**checkShaderErrors.** three.js's `renderer.debug.checkShaderErrors` is on
by default and makes every program link wait on a synchronous status read.
The recorder reads it (and three's revision) off the renderer three hands
the devtools hook; it joins the conditions (a mention) and `report` warns,
counting the shader-compile hitches it inflates — measure with it off
before reading compile hitches as the shipped cost.

### 3.21 Function identity — which `update`

V8 names a class method by its own name: Car.update, CarManager.update and
TrainConsist.update all sample as `update`. The run file keeps them apart by
position, but `compare` and `sweep` key functions by name and hash-stripped
file — positions move between builds — so in a bundle the three were one
row. At stop, for every name several functions of one script answer to, the
script's source is read once (through the page, else file:// or HTTP) and
each is named by its innermost enclosing class (`Car.update`) or, outside
one, by line (`update:812`) — a single linear scan aware of strings,
templates, comments and regex literals (qualify.js). Unshared names stay as
V8 gave them. The source is read with `Debugger.getScriptSource` through
the session the script ran in (the page's, or a worker's — app:// bundles
and blob: workers a fetch cannot reach), pauses skipped and the debugger
disabled after, an inline script padded to where it starts in its
document; fetch is the fallback. A script that stays unreadable is kept in
the run file (`qualify.unread`) and `report` says its rows are named by
line. Hitch and pattern lines, written mid-run with V8's bare name, are
named from the run file's qualified rows when `report` prints them. A run qualified this way compares against an older one by
the old bare name only where the name was not shared.

### 3.22 The incident timeline — sustained low fps from navigation

A hitch is one frame out of line with its neighbours, so a slow startup can
hold none (§3.1's relative arm needs a fast median, its absolute arm a
200 ms frame). The timeline has its own rule (slow-intervals.js):

- **Slow** is under a bar in fps: half of the run's own good rate (the upper
  quartile of its seconds), held between 24 and 30; `--below-fps` replaces
  it. An interval opens where the rate over the next 500 ms is under the
  bar, at a slow frame (a lone hitch before the stretch is not its start).
- **Recovered** is the end of the last slow frame after which the rate holds
  for 1 s, with no slow stretch in it and no frame over 250 ms. Otherwise it
  is `unresolved` when the recording ends, or `interrupted` when the tab is
  hidden. A frame still open at the end counts, as open.
- **Navigation → first frame** is a wait, reported apart; it is never fps.
- **Before / after** are up to 2 s and 3 s beside the interval; none is `—`.

**Evidence**, all of it cut to the interval:

| | what it is | how it may be read |
|---|---|---|
| sampled | the 10 ms sampler, clipped at both ends; a sample stands for at most 50 ms | an ESTIMATE; JS + native + GC + idle + recorder + wrapped GL + unsampled = the interval |
| measured | long-animation-frame scripts (Chromium 123+; long tasks before), `linkProgram`/pipeline calls, marks and measures | durations of the SAME time: never added to the sampled rows |
| overlapping | worker threads' busy time, WebGPU submit→done over 50 ms | in parallel; never named as the cause |

The automatic threshold retains its 24 fps floor. For an unresolved or
interrupted interval, `localImprovement` reports a separate observation.
After the worst completed gap, two successive windows of at least 500 ms
each must both reach 1.5× the previous rate and gain at least 4 fps over
the second ending at that gap, with no frame over 250 ms. This leaves
threshold status unchanged. An open worst gap has no improvement.

Full captures time selected synchronous WebGL calls on the calling thread.
`slowWebGL` retains up to 64 calls per document taking at least 8 ms,
with up to five sanitized HTTP(S) or file locations. Context creation,
queries, texture and buffer transfers, waits and readbacks require no extra
GL work or argument capture. Only the outer timed call is recorded.
`gpuCalls.ms` clips to the incident, while `longestMs` spans the whole call.
Wall time can include driver waits or descheduling. GPU cause remains unknown.

`worst.slowWebGL` lists direct calls intersecting the worst gap even when
CPU samples are absent. Each row gives full wall `ms`, clipped `overlapMs`
and the available call site. `sampled.wrappedGLMs` counts only the part of
a GL timer leaf sample within the union of measured slow calls on the
selected document's mapped clock. The rest of that leaf and recorder helpers
remain in `recorderMs`. Neither bucket establishes instrumentation overhead.
Never add wall durations to samples or fill unsampled gaps with them.

`viewport` reports the selected document's inner width and height in CSS
pixels at the last timeline flush. It is `null` if unavailable or zero.

Long animation frame locations identify entry points. For each of the five
leading entries, the largest clipped invocation gets a separate sample
breakdown when clocks align. Check the caller chain for nesting. Native,
idle and missing samples leave gaps. Inclusive script duration alone cannot
identify JavaScript self time. With `--light`, all targets skip profiling
and CPU evidence is unavailable.

**Which document.** The recorder runs in every frame. The one that drew the
most (WebGL/WebGPU) is the game; the rest are listed. An iframe in another
process gets the recorder before its first script and a sampler of its own
(at most 8). Each document's clock goes through `performance.timeOrigin` and
its own process's sampler mapping; unmapped, it has no sampled evidence and
the output says so. In the ledger, a child frame's hitches carry the page's
clock, and once a child frame draws, the page's duplicates of the same
stalls are not written. A hitch in another process is written as
`unattributed: 'other-process'` — its evidence is in the timeline.

**Not drawing.** The browser can animate while a game draws rarely (its own
timer, a wait, rendering on demand). That is a separate line with the main
thread's idle share. A page with no draw calls is told its fps are the
browser's, not a game's.

**Bounds.** Raw rows are kept for one window after each navigation (120 s
under attach, the `--duration` for the verb, at most 600 s), for the current
and previous navigation, with caps on every list; past it the page's cost is
one comparison a frame. URLs in the file carry no query, hash or
credentials. It is written first when the stop begins, so a page blocked for
good still leaves its timeline.

**Limits.** Chromium only. A page blocked for good cannot be sampled: the
interval is right and the cause is `not established`. Draws from a worker or
a 2D canvas are not counted. A same-thread iframe's scripts come from the
page's list. The Electron in-app attach has no timeline yet. Tier 1 has
`recorder.incidents()`: the same intervals off its ring (~600 frames), asked
for and never sent, without causes.

## 4. Census and attribution

### 4.1 Static census (`census.json`)

Produced by a full scene walk on demand (`sloptimize attribute --static`, an
MCP call, or the panel) and after every `inspector check`-style scan; never
per-frame. Per tracked entity (and per auto-tracked node, flagged):

```json
{
  "at": "2026-08-23T12:00:00.000Z",
  "totals": { "calls": null, "meshes": 1240, "triangles": 1200000,
              "uniqueMaterials": 41, "uniqueGeometries": 220,
              "textureBytesEstimate": 182000000 },
  "entities": [
    {
      "id": "gltf_town",
      "meshes": 611,
      "triangles": 604000,
      "uniqueMaterials": 9,
      "uniqueGeometries": 34,
      "sharedGeometryGroups": [
        { "geometry": "auto:geo_a91c", "material": "auto:mat_2210",
          "count": 500, "instanced": false }
      ],
      "textureBytesEstimate": 96000000,
      "castShadow": 611,
      "visible": true,
      "persistent": true
    }
  ],
  "hints": [
    {
      "kind": "instancing-candidate",
      "entity": "gltf_town",
      "detail": "500 meshes share one geometry+material and are not instanced",
      "estimate": { "callsBefore": 940, "callsAfter": 441 },
      "fix": "merge into one InstancedMesh at the construction site of gltf_town"
    }
  ]
}
```

`totals.calls` is `null` in the static census — draw calls are a runtime
fact, and the census does not pretend to know it (principle 4); `profile.json`
carries the measured number.

Hint vocabulary (closed set): `instancing-candidate`,
`material-dedup-candidate` (N materials with identical parameters),
`shadow-caster-light` (shadow-casting point/spot lights, with their map
cost), `undisposed-suspect` (geometries/textures count monotonically growing
across censuses), `oversized-texture` (dimension threshold),
`uncapped-pixel-ratio`, `instanced-stale-slots` (between two censuses, an
InstancedMesh where some drawn slots' matrices changed and others did not —
static instances or ghosts: slots inside `.count` the code stopped writing,
which no counter and no GL wrap can see; "changed", not "written", so a
rewrite of the same matrix reads as unchanged — tier-0 attach watches the
same thing continuously, `setMatrixAt` writes included, as `instance-slots`
records; see src/instance-slots.js). Texture bytes are labeled `Estimate` in the field
name because that is what they are (width×height×format guess, no VRAM
introspection in WebGL).

### 4.2 Measured bisection (`attribute_cost`)

Protocol, executed by the in-page runtime while **paused** (requires the
inspector's pause; refuses to run otherwise with a structured error):

1. Render K frames (default 5), record baseline `renderer.info` counters and
   median inside-render ms.
2. For each candidate (default: top 20 census entities by triangles, or an
   explicit id list): set the entity's root `visible = false` via the
   inspector's own `applyOp`, render K frames, record, restore visibility.
3. Emit per-entity deltas: `calls`, `triangles`, `insideRenderMs` (the last
   marked `noisy: true` when below the measured per-run spread).
4. Restore the world exactly (ops applied through the same `applyOp` path
   means undo history stays coherent; the run ends with a verification that
   post-state === pre-state, and reports if not).

Output ranks entities by measured contribution and carries the caveat as
data, not prose: `"sumsToBaseline": false` — hiding a shadow caster changes
shadow-map cost, batching state shifts; this is a **ranking instrument, not
an accounting identity**, and every consumer (skill, panel) must render that
caveat.

### 4.3 Attribution to source

Every census/bisection row carries the entity id; ids resolve to construction
sites through the inspector's existing writeback tooling (`locate`). The
hint's `fix` string names the site when `locate` finds one, and says
`site: unknown` when it does not — auto-tracked (`auto:`) entities always
say so, with the standing advice to `track()` them.

---

## 5. Hitch reproduction

On a hitch, the recorder requests `snapshot.capture()` (with camera, per the
§2 ask) for the frame `k = 30` frames before the spike, using the snapshot
system's HMR-carry machinery, and saves it as `hitch-<frame>`. The record's
`snapshotRef` names it. Reproduction is then:

```
sloptimize repro hitch-8412          # CLI wrapper, or the MCP equivalent:
  snapshot.load('hitch-8412'); clock.step(35);   # step across the hitch, reading counters
```

**Scope, stated as data:** the repro record carries
`"fidelity": "workload"` — snapshots hold tracked transforms, visibility,
tunables, camera; not physics internals, mixer time, RNG, or spawn queues. A
restore *looks* identical and *evolves* differently. This is strong for
draw/material/fill workloads and weak for simulation-CPU spikes, and the
skill says exactly that. Trajectory-fidelity replay (seeded RNG, fixed
timestep, keyframe chains) is **out of scope for v1** and enters the spec
only if workload repro is demonstrated insufficient on real cases.

---

## 6. The bench

### 6.1 Contract

```
sloptimize bench --snapshot town-square [--frames 600] [--launch] [--json]
sloptimize bench --compare A B [--json]      # or --compare last
```

A bench run: restore the named snapshot (camera included), pin `clock` to a
fixed 1/60s tick, run N frames, discard the first 120 (warmup: shader
compiles, JIT), record per-frame deltas and counters, repeat the whole run R
times (default 3), report per-metric median and p95 across runs plus the
inter-run spread — the **noise floor**.

Load comes from the snapshot, **never from a spawn ramp**. A flood that
spawns N entities before measuring can't be timed reliably near map
saturation. Spawns trickle through, so a zero-spawn stall guard never fires,
yet the queue drains too slowly to beat a timeout. The same request then
finishes in 262 s on one run and fails outright at 800 s on the next. If
bench ever grows a population-ramp scenario, three rules apply. Stop the ramp
once the current rate can't drain the queue before the deadline. Treat a
timeout as a result: measure the entities actually placed and record
`requested`/`placed`/`stopReason`. Put `placed` in `configHash`, so a short
run is never compared as the full load. The reference guard is in slopjs
`docs/research/stress-spawn-stall.md`.

### 6.2 Output (`bench/<name>.json`)

```json
{
  "name": "town-square",
  "at": "2026-08-23T12:05:00.000Z",
  "regime": "hardware",
  "environment": { "launched": true, "headless": "new", "gpu": "ANGLE (Apple M2)",
                   "configHash": "sha256:9f2c…" },
  "frames": 600, "runs": 3,
  "frame": { "medianMs": 9.1, "p95Ms": 14.8, "noiseFloorMs": 0.9 },
  "render": { "calls": 24, "triangles": 1200000, "programs": 14 },
  "grade": { "counters": "exact", "timing": "hardware" }
}
```

`configHash` covers snapshot content, frame count, runs, viewport, and
pixelRatio — two reports compare only if hashes match, and `--compare`
refuses otherwise (exit 3).

### 6.3 Comparison verdicts

`--compare` emits exactly one verdict per metric and one overall:

- `improved` / `regressed`: the delta exceeds the pooled noise floor.
- `no-detectable-change`: inside the noise floor. **This is a result**, not a
  failure, and the skill maps it to "revert".
- Counters compare exactly (no noise floor — they are deterministic).
- Overall verdict additionally reports **distance-to-budget** for every
  breached budget: `"frame p95 14.8ms; budget 16.7ms: inside"` — because
  agents satisfice, and "improved" without "are we there" invites stopping
  early.

Exit codes: `0` improved-or-inside-budgets, `1` regressed, `2`
no-detectable-change, `3` incomparable, `4` environment failure (no browser,
no snapshot). The codes are API; the skill depends on them.

### 6.4 Truth grades and regimes

- `counters` grade — draw calls, triangles, programs, census: **exact on any
  renderer including SwiftShader.** CI-safe.
- `timing` grade — frame ms, inside-render ms, GPU ms: meaningful only in
  `regime: "hardware"`. Regime detection: `WEBGL_debug_renderer_info`
  unmasked renderer string matched against software rasterizers (SwiftShader,
  llvmpipe); unknown → `"unknown"` and timing is reported but flagged. A
  timing comparison across regimes is refused (exit 3). **An unlabeled
  number is a lie waiting for a model to believe it.**
- GPU ms (optional): via `stats-gl`'s timer-query mechanism when the optional
  peer is installed and the extension exists — Chromium-only, and reported as
  absent elsewhere, never estimated.

### 6.5 The launched browser (`--launch`)

- Default: bench against the already-open dev tab through the plugin bridge
  (the developer's real GPU, zero new dependencies).
- `--launch`: spawn Chromium for an unattended run — required for `/loop`
  and CI. Binary discovery order: `SLOPTIMIZE_BROWSER` env var →
  `playwright-core`'s managed Chromium if the optional peer is installed →
  well-known system paths (the inspector's `verify-zero-config.mjs` CDP
  approach, productized). No browser found → exit 4 with the install hint.
- A launched browser uses a fresh profile, fixed 1280×720 viewport,
  `--disable-extensions`, pinned `devicePixelRatio: 1` — reproducibility
  beats realism for verdicts.
- The whole launcher is **Chromium-only by design**, stated in `doctor`.

### 6.6 The ledger (`bench-history.jsonl`)

Every `--compare` appends one line, machine-written only:

```json
{
  "at": "2026-08-23T12:06:00.000Z",
  "snapshot": "town-square",
  "change": { "ref": "git:1a2b3c4", "description": "instance gltf_town rocks" },
  "before": { "calls": 940, "p95Ms": 21.4 },
  "after": { "calls": 24, "p95Ms": 9.1 },
  "verdict": "improved",
  "budgets": { "perf.budget.draw_calls": "inside", "perf.budget.frame_ms_p95": "inside" },
  "configHash": "sha256:9f2c…"
}
```

The ledger is the loop's memory (§8): an iteration reads it before acting,
so a reverted strategy is never retried and progress is auditable after the
fact. It is append-only by contract; the CLI has no delete/edit verb.

---

## 7. Budgets and `sloptimize check`

Budgets are declared in game source through the inspector's own `tune()`:

```js
tune('perf.budget.draw_calls', 300, { min: 1, max: 10000 });
tune('perf.budget.frame_ms_p95', 16.7, { min: 1, max: 100 });
tune('perf.budget.triangles', 2_000_000, { min: 1, max: 100_000_000 });
```

Rationale: budgets live in **reviewed source** (a diff to a budget is loud in
a PR — the anti-gaming posture, §9), are visible in the inspector's Tunables
panel like any other tunable, and need no new config format.

```
sloptimize check                # reads profile.json (or runs a bench with --bench)
  budgets: 3 checked, 1 breached
    perf.budget.draw_calls   940 / 300   ← over by 3.1×
  exit 1
```

Exit `0` when all budgets pass, `1` on any breach, `3` when budgets.json's
`perf.conditions` do not match what the measurement was taken under (§3.8),
`4` when no measurement exists to check against (never a silent pass). `--counters-only` restricts to
the exact grade for CI on GPU-less machines. In a project with no
`perf.budget.*` tunables, `check` reports "no budgets declared" and exits 0
with a warning — budgets are opt-in, but their absence is said out loud.

### 7.1 The gate — per-phase budgets over whole runs, and "cannot judge"

A snapshot of the last 120 frames cannot see a load-phase stall, and a
global p95 dilutes a steady-state regression; both of one field week's real
findings were phase ceilings. So a budget may name its phase —
`perf.budget.<phase>.<metric>`, `*` for every phase the run carried — and
`check --session <id>` / `--build <id>` (or any phased budget, which then
judges profile.json's session) reads EVERY record of the run in that phase:

| metric | read as | ceiling |
|---|---|---|
| `median_ms`, `p95_ms` | median of the phase's window medians / p95s | `n` or `{max}` |
| `worst_ms` | exact from each window's longest frame (`frame.maxMs`); for older runs an interval — between the highest bar passed and the next — breach on the lower bound, pass on the upper, "cannot tell" between | |
| `frames_over_<N>ms_per_min` | frames over a FIXED bar (50/100/200/500/1000 ms, counted in the page per window) per minute of visible phase time | |
| `draw_calls`, `triangles`, `programs` | median / median / max | |
| `section.<name>` | the host's loop section, median ms per frame (§3.2b) | |
| `rate.<name>` | a counter's rate (§3.11) — `{min}` or `{max}`, never a bare number | |
| `phase_ms` | the phase's duration — mean closed span (§3.15) | |
| `ms_per.<unit>` | the phase's ms per unit of work the page declared (`__sloptimizeScale`; the unit singular or as declared) | |
| `hitches_per_h` | RELATIVE hitches per hour — only beside a `median_ms`/`p95_ms` budget for the phase | |

Hitch detection is relative (a frame over twice the rolling median), so a
build uniformly 20% slower lifts its own bar and reports FEWER hitches; a
relative hitch budget alone would pass while the game got worse — refused
as a bad budgets.json (exit 2). `frames_over_<N>ms_per_min` counts against
the absolute bar, and every row says which rule produced it.

A build is several runs: each metric is read per run, the build's value is
the median, the range is printed. `--min-runs N` declares how many it needs
— of the build, and of EACH budget (a phase only one run reached is a
reading of that run); fewer, or a budget nothing measured (`--allow-unmeasured` passes those),
is **exit 5 — cannot judge**, never a pass: a gate that passes because it
could not measure converts "unknown" into "fine" on every CI run. A
coverage-mode run (§3.8) is refused as a timing measurement (exit 3), as
are runs of one build measured under different conditions. Timing budgets
are skipped, not judged, for a software renderer or under `--counters-only`.
A runtime that stamps no session has its lines of a build cut into runs at
5-minute silences, as `compare` does. Per-phase frame figures come from the
run file's windows where it has them, from heartbeats otherwise.

`compare <base> <new> --fail-on-regression` is the relative gate: exit 1
when any directional metric moved significantly the worse way (frame ms,
draw calls, triangles, hitches/h, sections, frames over a bar, a phase's
duration, ms per unit and a section's ms/call — not a phase that worked on
a different size, which is `unlike`; a rate
falling, unless its budget is `{max}`; function shares are composition,
never a regression); exit 5 with fewer than `--min-runs` (default 3) runs a
side, or with any directional metric measured by fewer runs than that;
exit 3 when every timing regression is part of a uniform SLOWDOWN with
unchanged composition and equal draw calls — the machine, not the code (a
draw-call, triangle or rate regression beside it, or a timing row that moved
well beyond the uniform scale, still exits 1; a uniform speedup never
fails). The gate never judges sides measured under different conditions,
`--allow-mismatch` or not. A coverage run recorded under the build's id
is left out of the build's runs (named by `--session`, it is refused).
An unknown `perf.*` key in budgets.json is exit 2 (a typo is not "no
budget"); a file with no `perf.budget.*` row passes with the no-budgets
warning, as an absent file does. `attach --runs N --duration <s>` records the N runs
of one build in one command.

Exit codes, `check`: 0 pass · 1 breach · 2 bad budgets.json · 3 incomparable
· 4 no measurement · 5 cannot judge. `compare --fail-on-regression`: 0 pass ·
1 regressed · 3 incomparable · 4 unmeasured · 5 too few runs.

---

## 8. Agent integration — the whole point

### 8.1 Surfaces, in order of preference

1. **Files** (`.sloptimize/*`) — read with the agent's own Read tool. No
   protocol, no server needed. The primary interface.
2. **CLI** — every command supports `--json` and meaningful exits. What the
   agent runs in Bash, what hooks wrap, what CI calls.
3. **Hook** — `sloptimize hook-status` prints a ≤5-line block for
   `UserPromptSubmit`: current regime, p95 vs budget, breached budgets, last
   hitch classification. Installed alongside the inspector's selection hook;
   silent (exit 0, no output) when nothing is running or nothing is breached
   — ambient perf the way selection is ambient, and only when it matters.
4. **MCP** (optional) — the live tier: `get_profile`, `get_census`,
   `attribute_cost`, `run_bench`, `get_ledger`, `repro_hitch`. Same
   structured-error-never-hang contract as the inspector's server.

### 8.1.1 The push channel — auto mode

The surfaces above are pull: the agent reads when it acts or when a prompt
hook fires. The first field deployment closed the loop the other direction
— "auto identifies bottleneck, sends signal to claude code, I just play":

- The RECORDER is already the auto-detector (§3.3); no keypress is involved
  in a hitch record existing.
- A session-side WATCHER (Claude Code's Monitor primitive, a 20s poll over
  `perf.jsonl` with a byte cursor) turns each new meaningful record — an
  auto hitch ≥100ms, any usermark, a coordinate jitter (§3.6) — into an
  agent wake event carrying the classification line. The agent starts the
  §8.2 playbook unprompted.
- `perf.jsonl`'s record schema is therefore a PUSH CONTRACT, not just an
  audit trail: fields added to records surface directly in wake events.

Usermarks (§3.5) become the OPTIONAL manual channel of the same pipe:
auto mode covers everything over the threshold; Ctrl+F11 covers what only a
human can feel below it. Both arrive the same way and neither requires the
operator to type anything.

### 8.2 Doctrine (SKILL.md + CLAUDE.md fragment)

Ships in-package (`skills/sloptimize/SKILL.md`) and is scaffolded into
projects the same way the inspector's skill is. The rules it must contain,
verbatim in spirit:

1. **Never claim a performance fix without a bench comparison.** A fix
   without a `bench --compare` verdict is a hypothesis.
2. The playbook: read `perf.jsonl` → classify → `attribute` → **one change**
   → `bench --compare` → report the verdict *and* distance-to-budget.
3. Map verdicts mechanically: improved → commit; no-detectable-change →
   revert; regressed → revert. No exceptions without the human.
4. Read the ledger before optimizing — do not retry a reverted strategy.
5. Trust grades: never quote a `timing` number from a `software` regime;
   never present census estimates as measurements.
6. Escalation seams: CPU-bound in script → Chrome DevTools MCP trace (which
   function); need per-draw GL state → Spector capture (which command).
   sloptimize answers *which entity, which frame, which workload* — only.

### 8.3 The `/loop` iteration contract

The self-iteration mode this product exists for. One iteration:

```
1. sloptimize check --json           → all inside? stop: done.
2. read .sloptimize/bench-history.jsonl (ledger) + perf.jsonl + census.json
3. pick ONE change, excluding strategies the ledger shows reverted
4. apply the change (ordinary code edit)
5. sloptimize bench --snapshot <canonical> --launch --compare last --json
6. correctness gate (§8.4): fails → revert, record, count a strike
7. verdict improved → commit (message carries the ledger line)
   otherwise → revert
8. stop conditions: budgets pass | 3 consecutive no-detectable-change |
   2 correctness strikes | iteration cap reached. Else loop.
```

Every step is a command or a file read; no step requires judgment about
*whether* to proceed — only step 3 requires intelligence, which is the
division of labor: **the tool decides what is true; the agent decides what
to try.** The canonical bench snapshot is chosen by the human once (a
representative heavy scene) and named in the skill — the agent must not
invent its own benchmark workload (LM-generated perf tests miss the real
regression roughly half the time in the literature).

### 8.4 The correctness gate

`sloptimize gate --snapshot <name>`: restore snapshot, `clock.step(1)`,
capture the frame, perceptual-diff (SSIM, threshold configurable, default
0.98) against `goldens/<name>.png`. Exit 0 pass / 1 fail / 4 no golden.
Goldens are created **only** by an explicit `sloptimize gate --record`,
which the doctrine reserves for the human (or a human-approved step); the
skill forbids the agent from re-recording a golden to make a failure pass,
and a re-recorded golden is a loud artifact in any review of `.sloptimize/`
timestamps. The gate complements — never replaces — the project's own tests.

### 8.5 The timeline and the fix ledger — showing the work

The ledger already holds the whole history of a deployment (every line
self-sufficient: `build`, `phase`, timestamp), so "has sloptimize actually
made the game faster" must be answerable by FOLDING it, never by a number
someone typed. Three surfaces, one fold (`src/history.js`, pure, shared by
node and the page):

- **Timeline** — `perf.jsonl` in equal time buckets: frame p95 and median,
  draw calls / triangles / programs (medians of the heartbeats, which carry
  the counters for this reason), hitch count and worst frame per bucket,
  and the build that ran. Plus one measured window per build. CLI:
  `sloptimize history [--json] [--buckets N]`; MCP: `get_history`.
  A window's hitch RATE is over the minutes the feed was recording when
  its records say so: heartbeats land once a minute while armed, so a
  window that carries them is cut into **runs** — its evidence grouped by
  `session` (tier 0 mints one per attach; the cloud sink one per tab),
  each cut where a beating feed went silent for five minutes, each
  spanning its first record to its last — and `hitchesPerHour` is hitches
  over their summed span (`recordedMin`). A window with no beats cannot
  tell silence from a quiet session and keeps its whole length. A window
  holding several runs — one build measured more than once — carries
  `runs` (each run's minutes, hitches and rate) and `spread: {n, lo, hi}`;
  the Optimizations strip draws the spread as a whisker on the build's bar
  and the CLI prints it beside the rate. The first field report measured
  byte-identical bundles 27% apart in hitch count: a single run is one
  noisy sample, and the number never again travels without its range.
- **Fix ledger** — `.sloptimize/fixes.jsonl`, append-only, one record per
  verified fix: `title`, `issue`, `solution`, `commit`, `files`, `at`, and
  `before`/`after` — each a **measured window** of the ledger (the previous
  build vs the latest build with evidence by default; or any build name or
  `<ISO>..<ISO>` range) carrying the window summary and a p95 series. CLI:
  `sloptimize fix --title … [--issue … --solution … --commit … --before …
  --after …]`; MCP: `record_fix`. The doctrine's last step.
- **The in-game debugger** (`src/panel.js`, `createPanel`) — the human's
  Ctrl+F12 modal, four tabs: **Current Session** (this tab's incidents, each
  with its footprint id, + the note box), **Issues** (§3.7: every incident
  type grouped by footprint, `×N`, last seen, the situation as chips; a row
  opens its history and the fixes applied), **Optimizations** (the strips
  above side by side on one row, ONE X PER BUILD with evidence — the
  sequence of optimizations, not the calendar: a session is minutes inside
  days, and a time axis was mostly gap — the builds that shipped a fix
  hairlined, a shared crosshair; the range is "the last N builds" (default
  20, a cut the ledger picks) inside an optional date range; and one card
  per fix: date, commit, was → now, before/after sparklines and deltas,
  merge/reject for proposals), **Settings** (the fix loop's automation
  level). The host serves the ledger back over a dev-gated GET
  (the reference: `/api/sloptimize/ledger`, the 2MB tail of `perf.jsonl` +
  `fixes.jsonl`); the page folds it, so the Issues tab covers that tail and
  the CLI covers the whole file.

Honesty rules, inherited: a bucket with no evidence draws a gap, never a
zero; a spike past a strip's ceiling (1.5 × p90) is drawn at the ceiling
with a caret and read out at its real value; one series per strip, never a
dual axis; every metric shown is lower-is-better and the delta is colored
by direction only.

---

## 9. Anti-gaming posture

A local agent with write access can edit budgets, goldens, this package, or
the ledger file itself. That cannot be prevented and this spec does not
pretend otherwise. It can be priced and exposed:

- Budgets in reviewed source (§7): moving a goalpost is a visible diff.
- The ledger is append-only by contract and machine-written; the CLI offers
  no edit verb, and each entry carries the `configHash` — a comparison
  against a mutated config self-identifies.
- Goldens regenerate only via the explicit human-reserved command (§8.4).
- Bench numbers are produced by this package's harness, not by
  agent-authored probe code; the skill forbids hand-rolled measurement
  scripts when the harness exists.
- The final backstop is unchanged from all agent work: a human reads the PR,
  where the ledger lines in commit messages make the claimed trajectory
  checkable in minutes.

---

## 10. Stated limits (what sloptimize will say it cannot do)

Printed by `sloptimize doctor`, documented in the README, never silently
degraded:

- **No per-draw GPU timing.** WebGL's timer extension allows one non-nested
  query scope, results arrive frames late, and pipelined draws do not sum to
  frame time. GPU ms is frame-level, Chromium-only, via stats-gl, or absent.
- **Fill-rate/overdraw attribution is heuristic only** (pixel-ratio
  experiment: fps recovers when resolution drops → fill-bound), and the
  verdict says "heuristic".
- **Costs from bisection do not sum** (§4.2) — ranking, not accounting.
- **Timing from software renderers is flagged and never compared** (§6.4).
- **Workload repro, not trajectory repro** (§5).
- **Simulation-CPU spikes attribute poorly** — the classification will say
  `long-script` and the escalation seam points at Chrome DevTools MCP.
- **EffectComposer/custom-pipeline hosts** inherit the inspector's
  interception gap; the recorder degrades to rAF-delta-only sampling there
  and `doctor` names it.
- **Hot lines need line structure and survive no inlining.** A minified
  one-line bundle puts every tick on line 1 (no lines printed); a function
  V8 inlined samples as its caller, its line the call site (SPEC-attach §2).
- **Equivalence needs a deterministic sim.** sloptimize compares digests;
  seeding the RNG and stepping at a fixed rate are the game's (§3.16).
- **A scaling exponent from four levels is a local shape**, printed with its
  interval; past the largest level it is an extrapolation and says so (§3.17).
- **Worker attribution is per run, not per hitch.** A main-thread hitch is
  attributed from the page's samples; the worker's share of that frame is
  not cut out of its chunks (§3.18).
- **Cost per unit assumes linear cost.** `ms/road` compares two saves only
  if load is linear in roads; runs of one build at two sizes check it (§3.15).
- **Multiplayer** is out of scope for the same reason it is out of scope for
  the inspector's pause: you cannot pause or restore the server.

---

## 11. Dependency policy

Hard runtime dependencies: **none** (the slopjs posture). Peers:
`@slopjs/inspector` (required), `three` (required),
`playwright-core` (optional — managed browser for `--launch`),
`stats-gl` (optional — GPU ms). Dev-only tooling may use whatever it needs.
The vite plugin activates only under `serve`; a production build contains
nothing of this package.

---

## 12. Milestones

- **M0 — recorder.** In-page runtime + vite plugin + `profile.json` +
  `perf.jsonl` + hitch classification + `sloptimize doctor`. The platform
  ask: `onFrame`. *Exit criterion: a hitch that happened before the panel was
  ever opened is explained from the file alone.*
- **M1 — census + hints.** `census.json`, hint vocabulary, `sloptimize
  attribute --static`, id→site resolution via `locate`. *Exit: the
  instancing-candidate hint names a real site in a real vibe-coded game.*
- **M2 — budgets + check + hook.** `tune('perf.budget.*')` convention,
  `sloptimize check` exit codes, `hook-status`. *Exit: CI fails a PR that
  doubles draw calls, on a GPU-less runner, counters-only.*
- **M3 — bench + ledger + gate.** Snapshot-pinned bench, `--launch`,
  compare verdicts, noise floors, `bench-history.jsonl`, the SSIM gate.
  Platform asks: snapshot camera, `captureFrame`. *Exit: the same fix
  benched twice yields the same verdict; a no-op change yields
  no-detectable-change.*
- **M4 — bisection + MCP + doctrine.** `attribute_cost`, the MCP server, the
  skill, the `/loop` contract end to end. *Exit: a `/loop` session takes a
  seeded 2,000-draw-call scene inside budgets unattended, with a clean
  ledger and zero gate failures.*

M0 is independently shippable and useful; each milestone is a publishable
release.

---

## 13. Open questions (tracked, not blocking M0)

1. Should `hook-status` and the inspector's selection hook merge into one
   block to save prompt tokens, or stay separable products? (Leaning:
   separable, one line each.)
2. Census texture-byte estimation for compressed formats (KTX2/basis) —
   estimate decoded or on-disk size? (Leaning: decoded, labeled.)
3. Does the bench restore path need `loadLayout` awareness for scenes built
   from layout files, or does snapshot restore subsume it? (Needs a real
   test scene.)
4. WebGPU (`WebGPURenderer`): `renderer.info` parity is partial and the
   interception point differs. Deferred until the inspector takes a position
   on WebGPU; tracked here so it is not forgotten.
5. Whether `attribute_cost` should also bisect **lights** (visibility
   toggling a light changes compiled program count — measurable, but slow).

---

*Derived from: the slopjs performance strategy (`docs/performance-strategy.md`
in the slopjs repo — audit of the inspector's current perf surface, two
research sweeps with citations, and the spin-out decision). August 2026.*
