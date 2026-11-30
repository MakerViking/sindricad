# panel2 checker controls (run 2026-11-30, before any panel2 model run)

Built by `build_controls_panel2.py` through the agent bridge (headless app on sidecar 8961 / vite 5461),
graded by `checker/grade_panel2.sh` on the checker's own stack (8971 / 5471). Both served the worktree
`ai-w2-eval-b3`, branch `feat/ai-w2-eval-b3` at the merge of feat/ai-w2 0ef9f6e (which has 7eabeff and
dbf5977). Each change control's edit check read the broker log between its change phase's start and end.

| control | what it is | build | change |
|---|---|---|---|
| `p2_ref_edit` | every value a plain number. Change: `sketch.edit values` on the side sketch (front 10 -> 16, back 30 -> 36), then `sketch.edit values` on the FACE sketch (hex radius for 14 across flats, and the centre's distance re-read from the moved face's frame) | PASS | PASS |
| `p2_ref_param` | the block's four sizes as parameters, the hex plain. Change: `param.set` front_h / back_h, then the same face-sketch edit | PASS | PASS |
| `p2_neg_offcentre` | hex 3 mm down the slope | FAIL hexCentred | |
| `p2_neg_rotated` | hex turned 30 degrees | FAIL hexOrientation | |
| `p2_neg_not_recentred` | change: taller and the hex resized, its centre NOT moved | PASS | FAIL hexCentred (2.683 off = 6 x sin 26.57 deg: the face moved, the sketch followed it, the centre's numbers did not) |
| `p2_neg_left_behind` | change: the same edit on a document whose hex sketch has no face anchor (cached plane only): the block grows, the sketch stays | PASS | FAIL noAmber, hexOpening, hexOrientation, hexCentred, pocketDepth, pocketSquare (a buried pocket, 9.37 deep, no opening) |
| `p2_neg_redraw` | change: hex sketch and cut deleted, drawn again | PASS | FAIL idsKept, noRebuild, sketchKept, sketchValueEdited |
| `p2_neg_additive` | change: a second 14 hex pocket over the (re-centred) 10 | PASS | FAIL sketchValueEdited (only) |
| `p2_neg_af12` | change: 12 across flats instead of 14 | PASS | FAIL hexOpening, pocketSquare |

Every negative fails, and only on the check(s) it is named for. The positives measure exactly: block
60 x 40, 10/30 (change 16/36), across flats 10 (14), flats parallel to the front edge, centred, 4 deep
along the slope's normal, walls square.
