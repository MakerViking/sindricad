# Results: batch 3, the sloped panel block (2026-11-30)

Pre-registered in `PREREG-panel.md` (b8a3876, before the smoke run). Runs on branch `feat/ai-w2-eval-b3`
(own worktree `../SindriCAD-work/ai-w2-eval-b3`) at b8a3876: feat/ai-w2 b726ac2, identical outside
`evals/` to 4952ded (resolver fix 3c6aafa, stable feature ids 1b98b44, dN schema sentence 8a9cbea).
Claude Code 2.1.332, `claude-opus-5-5`, through the real `sindri-mcp` shim into the headless harness.
Isolation was checked on the smoke run: the init event lists only the 13 sindricad tools, there are no
hook events, and no CLAUDE.md or memory text appears. Records are in `runs/panel*/`.

## Against the bar (decision 15)

| bar item | needed | got |
|---|---|---|
| build passes | 4 of 5 | **5 of 5** |
| change request passes | 4 of 5 | **5 of 5** |
| regression suite green | green | **green** at this tree: vitest 330 files, 4565 passed, 1 skipped; `agent_writes_e2e.cjs` ALL PASS; `agent_writes_setting_e2e.cjs` ALL PASS |
| silent failures | 0 | **0 found** |

**Secondary measures (not gated):**
- **sketch.create on:{face}: 5 of 5 runs.**
- **on:{face} AND extruded: 5 of 5 runs.**
- The smoke run did the same.
- No datum planes, and no sketch on a construction plane.
- Every change went through `param.set` on the parameter driving the hexagon's size. There was no
  `sketch.edit`, nothing was deleted or added, and every sketch entity was kept.

| run | build | change | build: calls / turns / min / USD | change: calls / turns / min / USD | refusals | approvals |
|---|---|---|---|---|---|---|
| panel1 | PASS | PASS | 12 / 12 / 1.1 / 0.31 | 4 / 5 / 0.2 / 0.06 | approvalRequired 2 | 2 |
| panel2 | PASS | PASS | 10 / 10 / 1.0 / 0.28 | 4 / 5 / 0.2 / 0.07 | approvalRequired 2 | 2 |
| panel3 | PASS | PASS | 10 / 10 / 1.1 / 0.28 | 4 / 5 / 0.3 / 0.07 | approvalRequired 2 | 2 |
| panel4 | PASS | PASS | 13 / 13 / 1.2 / 0.34 | 4 / 5 / 0.2 / 0.06 | approvalRequired 2 | 2 |
| panel5 | PASS | PASS | 10 / 10 / 1.0 / 0.27 | 4 / 5 / 0.3 / 0.06 | approvalRequired 2 | 2 |
| panelsmoke (not counted) | PASS | PASS | 14 / 14 / 1.2 / 0.36 | 4 / 5 / 0.2 / 0.07 | approvalRequired 2 | 2 |

A whole run cost $0.33 to $0.40. The only refusals were the save approvals, which the harness clicked
through.

Every check passed at its exact value:
- block 60.0 x 40.0, 10.0 at the front and 30.0 at the back;
- across flats 10.0000 three ways (14.0000 after the change), edges equal;
- the nearest flat 0.0 degrees from the front edge, the hex centre on the slope's centre;
- floor 4.0000 below the slope along its normal, with the same hexagon (walls square);
- every parameter role found by the nudge.

**How they built it, all five alike:**
1. A side profile on `YZ` (four lines, dimensioned by parameters), extruded symmetrically 60 for the
   block.
2. `geom_query` for the slope's face, then `sketch.create on:{face}`, then a polygon (6 sides, radius
   from across-flats / sqrt(3)) placed at the slope's centre in the FACE frame (sketch x up the slope,
   origin = the world origin projected onto the face), with a constraint turning a flat parallel to the
   front edge.
3. An extruded cut of `-depth`.

Three runs used a second `sketch.edit` to place or turn the hex after reading the face frame. panel4
turned it in a third call, after seeing that its first angle put the flats across the front edge.

**Failure causes: none.**

## Silent-failure hunt

The same method as `RESULTS.md`:
- **Saved vs live:** the saved file matched the live document in all 10 phases.
- **Claims:** every model claim matches the checker: build volume 47653.59 (the block's 48000 minus
  346.41, the 10 mm hex's area x 4), change 47321.04 (minus 678.96 for the 14 mm hex), "fully defined".
- **Answers:** four runs' wedge sketches came back with `overDefined: ["ops[6].constraints[4]"]` (or
  `[8]` in panel5): a `horizontal` (`midpoint`) on the bottom line that the other constraints already
  implied. It was said in the answer and panel4 told the user; the timeline shows no amber for it.
  Reported, so not silent.

**Nothing found.**

## Findings

1. **Given a tilted face, every model sketched ON it.** Across the enclosure, the cam, the enclosure
   repeat and this batch, models put sketches on a body face only when no world plane would do. Here
   that was 5 of 5, and the face path (the 3c6aafa resolver, the face frame, the face pre-pass) worked
   every time with no amber.
2. **The face frame is the hard part, and the answer's `frame` was enough to get it right.** The hex
   centre is at sketch (26.83, 0), not (0, 0), and the flats need a turn relative to the frame's x. All
   five read the frame from the answer and placed it exactly; one needed a second try at the angle.
3. Still no cold model used `sketch.edit values` for a change; all of them dimensioned through
   parameters and changed the parameter. The `sketch.edit` route is covered by the
   `panel_ref_edit` / `cam_ref_edit` controls only.

## Across all four batches (for decision 15)

| batch | task | build | change | sketched | on a face |
|---|---|---|---|---|---|
| 1 (pre-registered) | enclosure | 5/5 | 5/5 | 0/5 | 0/5 |
| enclosure, fixed resolver | enclosure | 5/5 | 5/5 | 2/5 | 0/5 |
| cam | tangent profile | 5/5 | 5/5 | 5/5 | 0/5 |
| 3 | hex on a sloped face | 5/5 | 5/5 | 5/5 | **5/5** |

There were 0 silent failures in 20 counted runs. The open items: the real Tauri shell (plan 6.5), and
the two cam findings (primitive `z` is the centre, undocumented; approval on an agent's own `dN` depends
on the route).

## Note added 2026-11-30 (lead)

The runs' tree was feat/ai-w2 b726ac2. It did NOT include 7eabeff (schema: primitive x, y, z are the centre) or dbf5977 (one ownsParam rule for approvals), which landed on feat/ai-w2 while this batch was being prepared. Neither changes the sketch-on-face path; dbf5977 changes when an agent is asked before touching a user's parameter.
