# Edge-case sweep — geometry sidecar

Findings from a systematic sweep of degenerate and boundary-condition documents
driven straight at `builder.rebuild()`, 2026-07-29. **Every defect below is fixed
unless marked OPEN.**

**Harness:** `sidecar/tools/sweep_cases.py` (case definitions) +
`sidecar/tools/sweep_run.py` (runner). Each case runs in its OWN SUBPROCESS,
because the failure mode that matters most — an OCCT segfault — kills the
interpreter and would otherwise end the sweep at the first crash. Exit 139 is
recorded as a result, not an accident.

```
cd sidecar && python3 tools/sweep_run.py . 90      # results -> /tmp/sweep-results.json
```

**63 cases** across two rounds. Round 1 (44 cases): 22 built / 22 errored → 19 / 25.
Round 2 (+19, covering loft, sweep, texture, deleteFace, removeBody and selector
survival): 26 built / 37 errored. No segfaults, no timeouts in either round.

Scope caveat: this drives the sidecar directly. It does not exercise the
frontend, so sketch solving (planegcs), region detection, selector minting and
every UI gesture are OUT of scope here and remain covered only by vitest and by
hand.

---

## 1. A zero-radius circle reported "wires not planar" — FIXED

Root cause of a field bug seen on 2026-07-29, where a ring sketch failed with
`Cannot build face(s): wires not planar` and the geometry looked perfectly flat.

| circle radius | before |
|---|---|
| exactly `0` | `Cannot build face(s): wires not planar` |
| `1e-9` | builds a solid |
| `0.0001` | builds a solid |

A zero-radius circle degenerates to a point, so build123d's `make_face` fails its
coplanarity probe (`build123d/topology/utils.py:229`) and reports the only thing
it checked — planarity. The wire is not non-planar; it is not a wire. Reproduced
with a normal outer circle plus a zero-radius inner one: a ring whose inner circle
had collapsed, which is what the user actually hit.

**Fix:** `_build_sketch` rejects degenerate primitives by name before the face
builder runs — *"a circle in this sketch has a radius of 0 — give it a radius
greater than 0, or delete it"*. Zero-size rectangles too.

**OPEN:** `r=1e-9` still builds a solid. That is below OCCT's linear tolerance
(1e-7 m) and the resulting geometry is not trustworthy. Left alone deliberately —
picking a minimum-feature threshold is a product decision, not a bug fix.

**2026-08-19, field report 88042d97:** that guard block named only circle and
rectangle, so a zero-length LINE still reached OCCT and came back as the bare
`sketch failed (StdFail_NotDone)` — killing a sketch, five revolves and an
extrude with seven errors, on an entity that draws nothing and so could not be
seen. Lines and splines now join the block, every message (including the circle
and rectangle ones) carries the entity's coordinates because that is the only
way to find geometry with no visible extent, and anything the kernel refuses
that no guard predicted is named by `_unbuildable_message` instead of surfacing
its class. Following each message in turn now takes the reporter's own document
from seven errors to four bodies.

The thresholds were re-measured after a first cut asserted three of them wrongly.
Each is now pinned by `sidecar/test_degenerate_entities.py`, against the kernel:

| shape | boundary | scales with size? |
|---|---|---|
| line | `1e-7` (OCCT `Precision::Confusion`) | no — same at x = 0.1 … 1000 |
| spline, consecutive points | `1e-6` (build123d's own default `make_spline` tol) | no — same at spans 0.1 … 1000 mm |
| arc, through-point off the chord | `3.7252903e-9 × chord` | **yes** — same ratio on 0.1, 1, 10, 100 and 1000 mm chords |

What the kernel actually does, which is not what the first cut claimed:

- A short **line** is not refused. Above `1e-7` OCCT builds it with its real
  length; below, it still builds but the edge has length exactly `0.0` down to
  `1e-14`; it raises at only two points in the range, exactly `1e-7` and exactly
  coincident (the reporter's case). So `<= 1e-7` is exactly the band the kernel
  gives no extent to, and refuses nothing it would have built with any.
- A **spline** with consecutive points under `1e-6` apart raises
  `Standard_ConstructionError` *with an empty message* — the worst of the three,
  and the `1e-7` the first cut used missed the whole `1e-7 → 1e-6` band.
- An **arc**'s boundary is a ratio, so no constant can express it: a fixed
  `1e-7` refused arcs OCCT builds happily on a 10 mm chord while still leaking
  `StdFail_NotDone` on a 1000 mm one. The guard therefore does not predict arcs
  at all — it lets the kernel refuse and names the refusal, which is exact at
  every size and cannot reject geometry that would have built.

None of this decides the OPEN item above: these thresholds are the kernel's own,
not a minimum-feature size.


## 2. Raw OCCT exception class names reached the user — FIXED

Nine operations surfaced an internal exception type as the whole explanation.
`Standard_DomainError` tells a user nothing about a box with zero height.

| case | before | now |
|---|---|---|
| box, zero/negative dim | `box failed (Standard_DomainError)` | `Box: height must be greater than 0 (got 0)` |
| cylinder, negative radius | `cylinder failed (Standard_ConstructionError)` | `Cylinder: radius must be greater than 0 (got -5)` |
| shell, zero thickness | `shell failed (RuntimeError)` | `Shell: thickness must not be 0` |
| shell, wall ≥ body | `shell failed (RuntimeError)` | `Shell failed with a wall of 30mm — usually thicker than the body's narrowest span` |
| extrude, zero distance | `extrude failed (Standard_ConstructionError)` | `Extrude: distance must not be 0` |
| scale, factor 0 | `scale failed (Standard_ConstructionError)` | `Scale: factor must not be 0 — it would collapse the body to a point` |
| revolve, profile crosses axis | `revolve failed (StdFail_NotDone)` | `Revolve failed — the profile probably crosses the axis of revolution (Z)` |
| draft, ≥90° | `draft failed (Standard_ConstructionError)` | `Draft: angle must be between -90 and 90 degrees (got 90)` |
| fillet/chamfer, size ≤ 0 | `Failed creating a fillet with radius of 0, try a smaller value` | `Fillet: size must be greater than 0 (got 0)` |

The fillet case was the worst of these: OCCT advised "try a smaller value" for a
radius of `0` and `-3`.

Where the failure genuinely depends on geometry rather than the input (shell wall
too thick, revolve profile crossing the axis) the OCCT exception type is kept in
brackets at the end, so the message helps a user without hiding evidence.

## 3. A self-subtracting `combine` left a zero-volume phantom body — FIXED

`combine` with `operation: "cut"` over two identical coincident boxes returned
**one body of volume 0.0 and no error**. The browser tree gained a body that is
not there, and nothing said the operation had annihilated its own input.

`_do_combine` already guarded the mirror-image case (a Cut that removes *nothing*)
but not a Cut that removes *everything*. It now raises
*"Combine (Cut) would remove the whole target body — the tools cover all of it."*

## 4. Silent successes

Fixed, because the feature reported success having done nothing:

- **`revolve` with `angle: 0`** → `Revolve: angle must not be 0 — nothing would be swept`
- **`patternRect`/`patternCircular` with `count: 0`** → `Pattern: countX must be greater than 0 (got 0)`

- **`revolve` about an axis square to the sketch, and a loft between areas in one
  plane**: refused (`revolveFlat`, `loftFlat`). Both left a body of volume 0.
- **A pattern whose copies land on each other** (angle 720, spacing 0): builds as
  before, in amber (`patternOverlap`). An angle of -360 is a full turn, like 360.

**OPEN, deliberately.** These are judgement calls, listed so the decision is
conscious rather than accidental:

- **`split` by a plane that misses the body**: no longer silent (decided since):
  a split that cuts nothing is an error that says why (`splitMissed`,
  `splitOnFace`, `splitDamaged`, `splitMissedAll`). When it cuts some of several
  bodies, the ones it missed are named in a warning, unless the choice was "All
  visible bodies".
- **Self-intersecting sketch profile** (figure-eight): decided since (round
  0101). "OCCT produces *a* result" turned out to be an area-0 or inside-out
  face, and for a spline a ruined edge. A closed wire that is not one simple
  loop (a bow tie of lines, a spline pulled into a loop, lines run back along
  each other) now gives the areas it really encloses, in the sketch and in the
  build alike, or none. See `_faces_from_edges` and `_loop_face` in
  `sidecar/builder.py`, `selfCuts` in `src/sketch/region.ts`. What the review
  of that round added, all of it only for a sketch that holds such a curve:
  - A figure 8 that crosses at a **shared corner** of its lines is its two
    lobes too (`_wire_pinched`). Wound the same way round it keeps the single
    face it always built.
  - The kernel can find a crossing and cut it on one edge only. That is looked
    for (`_arrangement_sound`, `_uncut_crossing`) and the arrangement is made
    again with the loops cut elsewhere; if it never comes out sound the sketch
    has no areas rather than wrong ones.
  - The whole-sketch profile and several areas picked at once are joins of
    cells, and a join can lose an area quietly. Both are checked against the
    exact areas of their cells (`_self_cut_profile`, `_self_cut_join`,
    `_exact_area`; `.area` is up to 1% off on a spline-bounded face) and
    refused with a message when nothing adds up.
  - An extrude or loft whose areas were picked before the curve was cut at its
    own crossings builds what its reference finds now and says so when that
    area touches a crossing (`regionRecut`, amber). Features written since
    carry `regionModel: 2` and are not second-guessed.
- **`revolve` with an angle past a full turn**: still builds (whole turns are
  left out, so 400 is 40 degrees and 720 a full ring), but says so in amber
  (`revolveOverTurn`).
- **`scale` with a negative factor** — mirrors through the origin. Probably
  intended; noted in case it is not.

## 5. The press/pull segfault is input-specific, not general — MITIGATED

The `f7` crash in the user's `test4.sindri` (cut of −1.001mm or deeper on a
filleted face, exactly at a 1.0mm material boundary) did NOT generalise: synthetic
through-cuts and cuts landing on a fillet tangency all built cleanly. The trigger
is a narrower tangency condition than "cut through a fillet", so a general
pre-flight guard cannot be written from what is known today.

What works is the existing worker-pool isolation in `server.py` — the worker dies,
`BrokenProcessPool` recycles the pool, the server survives — plus naming the
feature that died and writing it to the log (below).

---

## Logging and observability

Working:

- **`<app_data>/sidecar.log`** — every sidecar stdout/stderr line, mirrored and
  truncated per launch, with a self-identifying header (version, OS, arch). Since
  `rebuild()` prints a full traceback for any non-`ValueError`, field failures
  carry their traceback.
- **The bug reporter** (🐞) sends the last 100 kB of that log to
  `POST {BASE}/api/desktop/bug-report`, with user paths redacted in Rust first.
  Signed-out reports go anonymously. The current document is attached ONLY if the
  user ticks the box (off by default).
- **Worker-crash attribution** — an OCCT segfault leaves no traceback, so the
  crash branch reads the `_HB_IDX` heartbeat (the index of the feature the worker
  was building) and names that feature. Previously the app showed
  `: the geometry kernel crashed on this operation`, naming nothing.
- **Upstream-failure attribution** — a failed sketch yields *"the sketch this
  extrude depends on (f1) did not build"* instead of `extrude failed (KeyError)`,
  which pointed at the wrong feature. Same for revolve.

### FIXED: sticky breadcrumbs were truncated away before upload

`breadcrumbs.ts` keeps "sticky facts" (the HID device inventory) OUTSIDE the
20-slot ring so a startup capture survives later activity — but
`tinkeratlas.rs` then did `.rev().take(20).rev()`, keeping the LAST 20. Sticky
facts are PREPENDED, so they were dropped as soon as the session got busy: the
mechanism was defeated one layer down, costing the privacy exposure of collecting
the inventory while delivering none of its diagnostic value.

Keeping every sticky fact plus 20 ordinary crumbs was not enough either: the server
stores only the LAST 20 entries it is sent, so a full trail still pushed every fact
out. Now `trim_breadcrumbs()` sends at most 20 entries: the facts (bounded at 24)
packed several to a line, then as many of the latest ordinary crumbs as fit, never
fewer than 10 when there are that many. The HID interface list is placed last among
the facts, so it is cut first. The discriminator is `crumb()`'s `"HH:MM:SS "` prefix, which
sticky facts never carry — a **contract documented in both files**. Three Rust
tests pin it, including that a sticky fact survives 60 subsequent crumbs.

### FIXED: a worker crash never reached the log

Crash attribution went only into the WebSocket reply, so `sidecar.log` — the file
the bug reporter actually uploads — held no record that a worker had segfaulted.
The evidence lived solely in a toast the user had probably dismissed. It is now
printed to stderr as `[crash] worker died building feature <id> (<type>) at index
<n>: <feature json>`, so the failing input travels with the report.

### OPEN: no OCCT-level diagnostics

A segfault inside `OCP...so` leaves nothing of its own. Today's crash was only
identifiable via `coredumpctl` on the developer's machine (`SIGSEGV`,
`SEGV_MAPERR`, faulting frames in `OCP.cpython-312-x86_64-linux-gnu.so`). No field
report will carry that. The `[crash]` line above now records the feature and its
parameters, which is the actionable half; the native stack is not recoverable
without shipping a crash handler.

---

## Round 2 — families the first sweep missed

Nineteen more cases over loft, sweep, texture, deleteFace, removeBody, mirror and
selector survival. Four more defects, all the same two shapes as round 1.

**The upstream-sketch cascade had FOUR copies — FIXED by extraction.** `loft` and
`sweep` indexed `ctx.sketches[...]` raw, exactly as `extrude` and `revolve` had,
so a failed upstream sketch surfaced as `loft failed (KeyError)` /
`sweep failed (KeyError)`. All four now route through one `_require_sketch()`,
which names the sketch. Finding the same fault a third and fourth time is what
turned a local guard into a shared helper — route every sketch fetch through it.

**`loft` leaked `StdFail_NotDone`** when asked to blend coincident/identical
profiles. Now: *"Loft failed to blend these profiles. They may be coincident,
identical, or too dissimilar to connect."*

**`removeBody` ignored unknown ids in silence.** A Remove whose target had been
renumbered by an upstream edit reported success having deleted nothing. Now names
the missing ids and says why they might be gone.

**`offsetFace` with distance 0** reported success having moved nothing — the same
silent no-op class as `revolve angle:0` and `pattern count:0`.

### Round 2 behaviours confirmed CORRECT (do not "fix")

- **`deleteFace` on a body id that does not exist** re-targets globally and then
  fails at healing. That is by design: body ids are POSITIONAL, so an upstream
  split/combine renumbers them, and a saved deleteFace must survive that. The
  heal message is accurate for what actually failed (deleting a box's face is
  genuinely unhealable) — it is not a misleading error.
- **A nearest-selector 500mm from any face** correctly raises the ambiguity
  error rather than silently picking a far-away face. The gate working.
- **A nearest-selector on a cylinder's AXIS** resolves cleanly (every rim point
  is equidistant by construction, which is why `NEAREST_TIE_BAND` is separate
  from `TIE_BAND`; both are explained in `sidecar/geom_select.py`).
- **`removeBody` of the last body** leaves an empty document. Legitimate.

### Still OPEN after round 2

- **Texture displacement deeper than the solid** (`depth: 20` on a 2mm plate)
  builds a body with no complaint. Likely self-intersecting; not investigated.
- **Texture whose pattern period exceeds the face** builds silently too.
- Families still untouched: import/export round trips, projected geometry, text
  entities, multi-body selector survival under patterns, `cleanUp`,
  `projectGeometry`.
