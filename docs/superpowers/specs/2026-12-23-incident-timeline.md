# The incident timeline (ticket c4591f65)

A game embedded in another page ran at 0–8 fps for its first ~5 s and then
recovered, and it took a separate Chrome trace to say why. Design: SPEC
§3.22. This is what was missing, measured on
`test/fixtures/startup-incident.html` (~7 fps for 3 s, one 450 ms frame
inside, then 60 fps), headless Chromium 156, software GL.

| | before | after |
|---|---|---|
| the page itself | 3 s at 7 fps read as "1 hitch, 450 ms", median 16.7 ms | one interval, start and end within 60 ms of the page's own marks |
| iframe, same process | each stall written twice, most `cooldown`; "armed 2×" (a reload that never happened); the child's clock reset the page's | one interval, one set of hitches |
| iframe, own process | nothing: "median 16.7 ms, 0 calls" — the iframe was released with no recorder | the same interval and evidence |
| tier-1 recorder | 3 of 25 slow frames, no interval | `recorder.incidents()` |

None of this is about the SDK not being armed in the host game: that is
activation, and attach needs none.

Learned on the way:
- Same-process iframes get no `long-animation-frame` entries of their own;
  the page's observer has them.
- The injected recorder's rAF keeps ticking at 60 when a game paces itself
  with a timer, so rAF rate alone hides a game that is not drawing.
- A cold `getContext('webgl2')` on SwiftShader blocked 0.4–1.2 s. Attach's
  usual load-then-reload hides it; the verb navigates once, cold.

Overhead (`node test/incidents-e2e.mjs --overhead`; main-thread ms per frame,
median of 5 interleaved runs, shared machine at load ~9): no recorder 3.95
(3.52–4.48), attach `--no-incidents` 3.32 (3.25–3.60), attach 3.27
(2.97–5.00). The difference is under the noise; this does not show that it
is zero.
