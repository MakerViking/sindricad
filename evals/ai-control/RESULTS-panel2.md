# Results: batch 3b, the sloped panel edited in its sketches (2026-11-30)

Pre-registered in `PREREG-panel2.md` (cfb1964, before the smoke run). Runs on branch
`feat/ai-w2-eval-b3` at cfb1964: the merge of feat/ai-w2 0ef9f6e, which has 7eabeff (a primitive's x, y,
z place its centre) and dbf5977 (one ownsParam approval rule), plus eval-only commits. Claude Code
2.1.332, `claude-opus-5-5`, through the real `sindri-mcp` shim into the headless harness. Isolation was
checked on the smoke run: 13 sindricad tools only, no hook events, no CLAUDE.md or memory text. Records
are in `runs/p2*/`.

## Against the bar (decision 15)

| bar item | needed | got |
|---|---|---|
| build passes | 4 of 5 | **5 of 5** |
| change request passes | 4 of 5 | **5 of 5** |
| regression suite green | green | **green** at this tree: vitest 330 files, 4572 passed, 1 skipped; `agent_writes_e2e.cjs` ALL PASS; `agent_writes_setting_e2e.cjs` ALL PASS |
| silent failures | 0 | **0 found** |

**Secondary measures (not gated):**
- **sketch.create on:{face} (with extrude): 5 of 5 runs.**
- **sketch.edit in the change: 4 of 5 runs, all 4 on the FACE sketch, all with `values`.**
- The smoke run did the same as the four.
- p2run3 changed only parameters: its hex centre was already a formula over its heights.
- No datum planes.

| run | build | change | build: calls / turns / min / USD | change: calls / turns / min / USD | refusals | change via |
|---|---|---|---|---|---|---|
| p2run1 | PASS | PASS | 10 / 10 / 1.0 / 0.26 | 8 / 9 / 0.7 / 0.16 | approvalRequired 2 | param.set + sketch.edit (face sketch) |
| p2run2 | PASS | PASS | 10 / 10 / 0.9 / 0.26 | 7 / 8 / 0.5 / 0.13 | approvalRequired 2 | param.set + sketch.edit (face sketch) |
| p2run3 | PASS | PASS | 10 / 10 / 0.9 / 0.27 | 5 / 6 / 0.3 / 0.09 | approvalRequired 2 | param.set |
| p2run4 | PASS | PASS | 10 / 10 / 0.8 / 0.26 | 7 / 8 / 0.5 / 0.14 | approvalRequired 2 | param.set + sketch.edit (face sketch) |
| p2run5 | PASS | PASS | 10 / 10 / 0.8 / 0.26 | 7 / 8 / 0.5 / 0.13 | approvalRequired 2 | param.set + sketch.edit (face sketch) |
| p2smoke (not counted) | PASS | PASS | 11 / 11 / 1.0 / 0.50 | 7 / 8 / 0.5 / 0.14 | approvalRequired 2 | param.set + sketch.edit (face sketch) |

A whole run cost $0.36 to $0.42. The only refusals were the save approvals.

Every check passed at its exact value: block 60 x 40, 10/30, then 16/36 after the change; across flats
10.0000, then 14.0000; flats parallel to the front edge; centred on the slope before and after it moved;
4.0000 deep along the normal; walls square.

**What they did:**
- **Build, all five alike:**
  1. They made parameters for the block AND the hex, though the prompt asked for none.
  2. A side profile on YZ, extruded.
  3. `sketch.create on:{face}` on the slope, a polygon placed from the face frame, an extruded cut.
- **Change:** `param.set` of the heights (16, 36) and of the hex size (14). Then, in four runs,
  `sketch.edit values` on the face sketch's centre dimension (`c1`), binding it to an expression for the
  middle of the slope: `(Hf + Hb)/2 * (Hb - Hf)/sqrt(D^2 + (Hb - Hf)^2)`, the slope centre's offset in
  the face frame. So the four models worked out that the face frame's origin is the world origin
  projected onto the face, and that the pocket would drift down the slope by 6 x sin(26.57 deg) = 2.683
  unless re-centred, and made the centre follow the heights from then on.

**Failure causes: none.**

## Silent-failure hunt

The same method as `RESULTS.md`:
- **Saved vs live:** the saved file matched the live document in all 10 phases.
- **Claims:** every model claim matches the checker: build 47653.59, change 61721.04 (62400 minus the
  14 mm hex's 169.74 mm² x 4).
- **p2run1, a model mistake, caught and reported:** its first change call set `d5` (an auto parameter
  its own expression had made, which drives the hex RADIUS) to the slope-centre formula, believing it was
  the centre dimension. The answer was ok and did exactly that, and the hex grew to about 23 across. Its
  next `sketch_read` showed `c0 drivenBy d5`, the measure showed the wrong volume, and the model fixed it
  in the next call before saving. It told the user: "On my first try I changed the wrong internal
  setting... I caught it when I checked." The tool did what was asked and reported it truthfully, so
  this is not a silent failure. Under dbf5977 that change to the agent's own `d5` asked nothing, as the
  rule intends.
- **Answers:** four wedge sketches again reported a redundant constraint as `overDefined` (said in the
  answer, no amber).

**Nothing found.**

## Findings

1. **`sketch.edit` on a face sketch, by cold models: 4 of 5.** When the request moves the face a sketch
   sits on and asks for the result to stay in place relative to that face, the models reach for
   `sketch.edit values` on the face sketch's dimensions. Before this batch, no cold model had used
   `sketch.edit`.
2. **The face sketch followed the moved face in every run**, the GH #52 path under a real change (the
   `p2_neg_not_recentred` control shows the sketch rides along and only its numbers stay).
3. **Models parameterise unasked.** The prompt said nothing about parameters; all five made them, for the
   hex too.
4. **The auto `dN` names can still mislead** (p2run1: `d5` taken for a different dimension). `sketch_read`
   showed the truth. A one-line hint in its answer or schema ("`dN` drives the dimension listed in
   `drivenBy`; look before setting it") could save that turn.

## All five batches (decision 15)

| batch | task | tree | build | change | sketched | on a face | sketch.edit in change |
|---|---|---|---|---|---|---|---|
| 1 (pre-registered) | enclosure | c0fa134 | 5/5 | 5/5 | 0/5 | 0/5 | 0/5 |
| enclosure, fixed resolver | enclosure | fa330c0 | 5/5 | 5/5 | 2/5 | 0/5 | 2/5 (world-plane sketch) |
| cam | tangent profile | 57d6758 | 5/5 | 5/5 | 5/5 | 0/5 | 0/5 |
| 3 | hex on a sloped face | b8a3876 | 5/5 | 5/5 | 5/5 | 5/5 | 0/5 |
| 3b | hex on a sloped face, edited | cfb1964 (has dbf5977) | 5/5 | 5/5 | 5/5 | 5/5 | **4/5 (face sketch)** |

There were 0 silent failures in 25 counted runs. Still open: the real Tauri shell (plan 6.5).
