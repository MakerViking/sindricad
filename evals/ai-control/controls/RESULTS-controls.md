# Checker controls (run 2026-11-30, before any model run)

Built by `build_controls.py` through the agent bridge (headless app on sidecar 8961 / vite 5461),
graded by `checker/grade.sh` on the checker's own stack (sidecar 8971 / vite 5471). Each change
control's edit check read the broker log from its change phase's start.

| control | what is wrong with it | build | change |
|---|---|---|---|
| `ref_yz` | nothing (cutout sketched on the world YZ plane) | PASS | PASS |
| `ref` | nothing, but the cutout is sketched on the wall's outer face | FAIL noAmber | FAIL noAmber |
| `neg_cavity` | clearance 2: cavity 64 x 44 (plan 6.2's own number) | FAIL cavity | |
| `neg_offcentre` | cutout 3 mm off centre | FAIL cutout | |
| `neg_interfere` | lip 0.1 bigger than the cavity | FAIL lipClearance, noInterference (62.5 mm^3) | |
| `neg_nofillet` | no fillets | FAIL fillets | |
| `neg_literal_wall` | a `wall` parameter exists, the shell's thickness is typed as 2 | FAIL param:wall | |
| `neg_redraw` | change: cutout deleted and drawn again | PASS | FAIL idsKept, noRebuild |
| `neg_redraw_last` | the same, the cutout last in the timeline | PASS | FAIL noRebuild (idsKept PASSES) |
| `neg_taller5` | change: 5 mm taller | PASS | FAIL taller8 |
| `neg_moved_up` | change: cutout moved 10 up instead of along the wall | PASS | FAIL cutout, cutoutMoved10 |

Every negative fails, and only on the check it is named for. The positive passes every check in both
phases; the measured numbers are exact (cavity 62.000 x 42.000, walls 2.000, holes on position to 0.000,
cutout 9.000 x 3.500 at 5.000 above the board, lip gap 0.200, common volume 0.0, fillets r1.000, height
25.600 -> 33.600, cutout +10.000 along the wall).

After the resolver fix (ec6ce22), regraded on the fixed tree: `ref` PASSES build and change (`noAmber`
clean). The change regrade needed `--until`: the controls share one broker log, and without an end bound
the later `neg_redraw` deletes of the same reused ids f6/f7 were read as `ref`'s.

Two findings the controls produced:

1. **`ref` goes amber.** Sketched on the +X wall's outer face, the sketch's stored anchor
   (`{by:"nearest", point:[33,0,0]}`, exactly what a click stores) reopens as `ambiguousReference`: "a face
   at (-31,0,1) and a face at (33,0,0)". The point projects onto the opposite wall's inner face too
   (in-plane distance 0 for both), and `geom_select.resolve_face_on_plane`'s unmoved-face override only
   runs when the first-sorted winner moved, so the verdict depends on face order. In the live session the
   same sketch answered `newDiagnostics: []` (an earlier sketch with the same id had carried the same
   diagnostic, so it was not "new"); it shows on reopening.
2. **Feature ids are reused.** Deleting the last features and adding new ones hands out the same ids
   (`neg_redraw_last`: f9 and f10 deleted, the redraw is f9 and f10 again). "The set of feature ids is
   unchanged" (plan 6.2) cannot tell that redraw from an edit; `noRebuild` reads the broker's log instead.

Parameter roles found by the nudge on `ref_yz`: height <- pcb_t, comp_h, wall, boss_h, height; wall <-
wall; clearance <- clearance; cutout position <- pcb_t, usb_above, usb_shift.
