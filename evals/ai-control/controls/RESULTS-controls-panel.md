# Sloped-panel checker controls (run 2026-11-30, before any panel model run)

Built by `build_controls_panel.py` through the agent bridge (headless app on sidecar 8961 / vite 5461),
graded by `checker/grade_panel.sh` on the checker's own stack (8971 / 5471). Both served the worktree
`ai-w2-eval-b3` on branch `feat/ai-w2-eval-b3` (= feat/ai-w2 b726ac2, which is 4952ded outside `evals/`).
Each change control's edit check read the broker log between its change phase's start and end.

| control | what it is | build | change |
|---|---|---|---|
| `panel_ref` | wedge: a side profile on YZ extruded both ways; hex: `sketch.create on:{face}` on the slope, polygon at the slope's centre in the face frame, flats parallel to the front edge, extruded cut `-pocket_d`. Change: `param.set hex_af 14` | PASS | PASS |
| `panel_ref_edit` | the same, the hex's radius named in the sketch (`hex_r=…`). Change: `sketch.edit values` on that dimension | PASS | PASS |
| `panel_neg_offcentre` | hex 3 mm down the slope from the centre | FAIL hexCentred | |
| `panel_neg_rotated` | hex turned 30 degrees (flats across the front edge) | FAIL hexOrientation | |
| `panel_neg_af12` | hex 12 across flats | FAIL hexOpening, pocketSquare | |
| `panel_neg_shallow` | pocket 3 deep | FAIL pocketDepth | |
| `panel_neg_worldplane` | the naive way around the face: a hex on XY under the slope's centre, cut straight up | FAIL hexOpening, pocketDepth, pocketSquare, param:pocketDepth | |
| `panel_neg_redraw` | change: the hex sketch and its cut deleted, drawn again at 14 | PASS | FAIL idsKept, noRebuild, sketchKept, sketchValueEdited |
| `panel_neg_additive` | change: a SECOND, bigger hex pocket cut over the first, which is left in place | PASS | FAIL sketchValueEdited (only) |
| `panel_neg_change12` | change: 12 across flats instead of 14 | PASS | FAIL hexOpening, pocketSquare |

Every negative fails, and only on the check(s) it is named for. The positives measure exactly: block
60.0 x 40.0, front 10.0, back 30.0; across flats 10.0000 three ways (change: 14.0000), edges equal, the
nearest flat 0.0 degrees from the front edge, the hex centre on the slope's centre to 1e-8, floor 4.0000
below the slope with the same hexagon (walls square). Parameter roles found by the nudge: across flats <-
hex_af (`panel_ref_edit`: hex_r), depth <- pocket_d, front <- front_h, back <- back_h.

`panel_neg_additive` is why the change needs `sketchValueEdited`: the geometry is identical to a correct
edit (a 14 hex pocket, 4 deep), ids are a superset, nothing was deleted.

The face frame the positives met (worth knowing when reading runs): on the slope, the sketch x runs UP
the slope (0, 0.894, 0.447), y runs along the front edge (-1, 0, 0), origin = the world origin projected
onto the slope, so the slope's centre is at sketch (26.83, 0), not (0, 0).
