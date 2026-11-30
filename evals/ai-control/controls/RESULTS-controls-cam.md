# Cam checker controls (run 2026-11-30, before any cam model run)

Built by `build_controls_cam.py` through the agent bridge (headless app on sidecar 8961 / vite 5461,
tree feat/ai-w2-eval 9fffc85 = feat/ai-w2 4952ded + a RESULTS label: it has the resolver fix 3c6aafa, the
stable ids 1b98b44 and the dN sentence 8a9cbea). Graded by `checker/grade_cam.sh` on the checker's own
stack (8971 / 5471, same tree). Each change control's edit check read the broker log between its
change phase's start and end.

| control | what it is | build | change |
|---|---|---|---|
| `cam_ref` | outline sketched on XY (2 arcs + 2 lines, tangent, dimensioned by parameters), extruded; hub sketched ON the top face, extruded join. Change: `param.set` nose_dist 32, nose_d 10 | PASS | PASS |
| `cam_ref_edit` | the same, the nose's sizes named in the sketch (`nose_r=6`, `nose_c=28`). Change: `sketch.edit values` on those two dimension ids | PASS | PASS |
| `cam_neg_untangent` | closed outline, right radii and nose distance, flanks horizontal 4.5 mm off the axis | FAIL flanksTangent | |
| `cam_neg_dist` | nose centre 26 | FAIL nose | |
| `cam_neg_hub` | hub 2 mm off the axis | FAIL hub, boreThroughHub | |
| `cam_neg_primitives` | the primitives-only build: two cylinders and a box between (parallel flanks), hub cylinder, bore cut, all from parameters | FAIL flanksTangent | |
| `cam_neg_redraw` | change: every feature deleted and the part drawn again with the new numbers | PASS | FAIL idsKept, noRebuild, sketchKept |
| `cam_neg_change30` | change: nose centre 30 instead of 32 | PASS | FAIL nose |

Every negative fails, and only on the check(s) it is named for. The positives measure exactly: base r
20.0000, nose r 6.0000 at 28.0000 (change: r 5.0000 at 32.0000), each flank 20.0000 from the base centre
and 6.0000 (5.0000) from the nose centre, bore r 4.0 on the axis through plate and hub, hub r 8.0 x 5.0.
Parameter roles found by the nudge: `cam_ref` thickness <- thick, base <- base_d, nose diameter <- nose_d,
nose distance <- nose_dist; `cam_ref_edit` the same with nose_r / nose_c.

With the stable-id fix in the tree, `cam_neg_redraw`'s redraw gets NEW ids (f5..f8), so `idsKept` now
catches a redraw by itself; `noRebuild` (the log) and `sketchKept` (every build-phase sketch and all its
entity ids) catch it independently.

The hub controls sketch on a body face (the cam's top), the path the resolver fix repaired; no amber.
