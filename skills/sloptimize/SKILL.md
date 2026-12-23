---
name: sloptimize
description: Use when investigating or fixing rendering performance in a three.js game instrumented with sloptimize — reading .sloptimize/ evidence, classifying hitches, attributing cost, and verifying fixes by measurement.
---

# The sloptimize loop

**Never claim a performance fix without a measured before/after.** A fix
without one is a hypothesis.

The playbook, in order:
1. `sloptimize report --dir <game>/.sloptimize` — the current profile,
   recorded hitches (each classified WITH evidence), usermarks (the human's
   Ctrl+F11 "it felt wrong here" captures), and census hints.
2. Classify before touching code: shader-compile / texture-upload /
   spawn-burst / long-render / long-script / gc-or-upload-by-elimination /
   host-attributed (the host's own instrument named the span — `attributed`
   on the record says which; that name IS the workload, go straight to it).
   The record's `evidence` string says why the guess exists.
   "It is slow to start" / "low fps, then fine" is not a hitch: run
   `sloptimize incidents --launch <url> --headless` — start, worst gap,
   recovery, and the ranked file:line evidence inside it. SAMPLED rows are
   estimates that sum to the interval; MEASURED rows are the same time
   again, never added. `idle`, `cause not established` and `overlapping`
   lines name no culprit: do not turn them into one.
   Verify cadence with `--light --json` before and after under identical
   launch conditions. Check viewport, webdriver, draw counts and threshold.
   Local improvement can coexist with unresolved threshold status. Use full
   capture for `slowWebGL` caller locations and sampled work overlapping
   callback entry points. Wall waits alone cannot prove GPU causation.
3. `sloptimize census` — per-entity meshes/triangles/materials/shadow
   casters, plus the closed hint vocabulary (instancing-candidate,
   material-dedup-candidate, oversized-texture, undisposed-suspect,
   instanced-stale-slots — call census twice a few seconds apart; drawn
   slots that never changed in a moving InstancedMesh are static
   instances or ghosts, and only you can tell which). Under attach the
   same finding arrives on its own as ◫ `instance-slots` records: N drawn,
   M written, K untouched for Ns. Ghosts are usually `count` left at a
   high-water mark while fewer slots are written — look at who sets count.
4. ONE change at a time.
5. Verify: counters (draw calls, triangles, programs) compare EXACTLY on any
   renderer, including software rasterizers. Timing numbers only count in
   `regime: hardware`; never quote a timing from a `software` regime.
   Before trusting ANY before/after, `sloptimize touched` (MCP:
   `check_touched`): if the changed files got 0 samples, the benchmark never
   ran your change and its verdict is about something else — change the
   scene, not the conclusion. Then `sloptimize compare <before> <after>`
   (MCP: `compare_runs`) with ≥2 runs a side: quote only rows marked
   `significant`; `within noise` is not "no regression", it is "not
   provable"; and a `suspect the machine` warning means re-measure. Tier-0
   (attach) timings compare only with other attached runs.
   A hitch line that reads `unattributed (heaviest JS … = 2% of the frame)`
   is NOT a lead on that function — the stall was GC, native work or
   unsampled; do not go optimise the name it printed.
   A top frame followed by `— :84931 61% · :84944 22%` names the LINES its
   self time went to: read that statement before the rest of the function
   (a big update() has one hot loop, and guessing which from the code
   around it is how fixes go wrong twice). A line that is the function's
   caller's call site means V8 inlined the callee there.
   For a regression in a named phase of work, have the game report
   `__sloptimizeSection(name, ms, calls)` and read compare's verdict: same
   call count with more ms/call means look INSIDE the function; more calls
   at the same ms/call means look at its CALLERS. Compare loads of different
   sizes per unit (`__sloptimizeScale('roads', n)` → `ms/road`), never in
   absolute ms — those rows read `unlike`.
   Before claiming a sim change is "identical" (a refactor, a move into a
   Worker), `sloptimize equivalence <before> <after>` (MCP:
   `check_equivalence`) over the game's per-tick digests: only `identical`
   through the ticks you asked for is proof; a stagger or LOD change is
   checked with `--tolerant`. A `threads:` line reading `worker-bound` means
   the main thread is no longer the ceiling — work the worker's heaviest
   function, not the frame. For which phase to optimise in a many-agent
   game, `sloptimize sweep` (MCP: `get_sweep`): a SUPER-LINEAR phase beats a
   bigger linear one as N grows; never quote a `noisy` exponent. A worker on
   its own loop is read per TASK (`57 ms/task × 14/s`), and `cannot judge
   sim-behind` means the game reports no `__sloptimizeClock` — not headroom.
   For "when did this get slow?", `sloptimize timeline --range A..B
   --build-cmd "<cmd>" --launch <url>` (MCP: `get_timeline`): a CLIFF names
   the commit; a STAIRCASE means no single revert brings it back. A launcher
   that is not a URL (Electron with a data dir): `--exec "<cmd {port}
   {tmp}>"` on attach, sweep and timeline.
6. `sloptimize check` against `.sloptimize/budgets.json` — "fast enough" is
   an exit code, and distance-to-budget is part of every verdict you report.
7. Record the fix once the new build has ledger evidence:
   `sloptimize fix --title "…" --issue "…" --solution "…" --commit <sha>`
   (MCP: `record_fix`). The before/after are measured windows of the
   ledger — previous build vs new build by default — never numbers you
   type. `sloptimize history` and the debugger's Fixes tab show it; that is
   how the human sees what the loop bought.

The fix loop (git only): a verified fix is PROPOSED, never pushed to main —
`sloptimize fix propose --title "…" --issue "…" --solution "…"` turns the
working tree (or the current branch) into a `sloptimize/<slug>` branch plus
a ledger entry the debugger's Fixes tab lists with merge/reject. Read
`sloptimize policy` first: `propose` means stop there; `merge` means
`sloptimize fix merge <id>` yourself once the tests are green. A repo
without git says so — nothing to do until `git init`.

↯ jitter records (SPEC §3.6) are the OTHER incident: the unit or the camera
landed off its own trajectory — a `snap` (one displacement, motion resumed
from the new place) or an `oscillation` (frame-to-frame reversals: a
fixed-step sim drawn without interpolation, or two writers on one
transform). This is a correctness incident, not a timing one — census and
counters will not explain it. Read the record: `track`, `jump` per axis (a
vertical-only jump is a step or a ground snap; horizontal is a correction
or a teleport), `speed`, `dtMs`, `coincident`, `reach`. `reach-change` =
the camera's boom clamped or zoomed; `follows-track` = the camera was a
passenger — work the unit's record; `long-frame-catch-up` = the stall it
rode is the incident (already woke as a hitch). Find the writer of that
transform in that phase and fix the discontinuity at its source. Verify
with `sloptimize history` (jitters/h before → after) and a played session
— never by raising the floor.

Every wake line ends with the record's FOOTPRINT — `fp=<id> ×N` (SPEC §3.7):
the identity of the cause (kind · phase · verdict · site · the game's
situation: hull, stance, squad, combat), and how many times this ledger has
seen it. ×1 is new; ×40 is the same issue again — read
`sloptimize issues --fp <id>` FIRST: its history, and every fix already
applied to it (do not re-propose one). When you record a fix, name the
footprints it addresses: `sloptimize fix propose --footprints <id>,<id> …`
— that is how the Issues tab and the catalogue show "which fixes were
applied", and how the before/after says whether yours landed.

Push channel: if a `sloptimize watch` Monitor is armed in this session,
its lines (★ usermark / ⚡ hitch / ⏳ gpu / ◌ feed quiet) arrive as
notifications; each one starts this playbook unprompted at step 1.

Trust rules: census estimates are estimates (the field names say so); an
absent field means unmeasured, never zero; `long-script` hitches escalate to
a CPU profiler (Chrome DevTools), per-draw GL state to Spector — sloptimize
answers WHICH entity, WHICH frame, WHICH workload, only.
