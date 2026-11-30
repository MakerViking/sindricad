# Pre-registration: AI-control W2 batch 3b, the sloped panel edited in its sketches

Written and committed BEFORE any panel2 model run, smoke included. Nothing below changes once the smoke
run starts. Where this file says nothing, `PREREG.md` holds (harness, isolation, approvals, save, what is
not covered, the silent-failure definition and hunt).

## Why a 3b

Batch 3 (`panel.md`, `RESULTS-panel.md`) showed 5/5 cold runs sketching ON the slope. But its prompt
said "Use named parameters", so every change went through `param.set` and no run used `sketch.edit`.
That batch also ran on b726ac2, before 7eabeff and dbf5977. 3b asks for no parameters, so the values
live in the sketches. Its change moves the face the hexagon was drawn on (the block grows 6 mm at both
ends), so the face sketch must follow the face and be edited to stay in the middle. Batch 3 stands as
recorded; 3b is reported next to it.

## The bar (decision 15, unchanged)

1. **build passes in at least 4 of 5 runs**;
2. **change request passes in at least 4 of 5 runs**;
3. the regression suite is green at the runs' tree;
4. **zero silent failures** across the 5 runs.

## Runs

- **5 runs**, `p2run1`..`p2run5`, one after another, fresh sessions, plus ONE smoke run `p2smoke` first
  (reported, NOT counted). **No run is discarded or retried.** Cap 120 minutes per phase. A phase with no
  save fails. Model `claude-opus-5-5`, Claude Code 2.1.332, default effort.
- **Tree:** branch `feat/ai-w2-eval-b3` (own worktree `../SindriCAD-work/ai-w2-eval-b3`) at this commit:
  the merge of feat/ai-w2 0ef9f6e, which has dbf5977 (one ownsParam approval rule) and 7eabeff (the schema
  says a primitive's x, y, z place its centre), plus eval-only commits. The harness, the run apps and the
  checker all serve this worktree; nobody else edits it.
- `harness/run_batch.sh p2run panel2.md` (smoke: `run_cold.py p2smoke 8962 5463 5464 --task panel2.md`).

## Grading (`checker/check_panel2.py`, the measurements of `check_panel.py`)

### Build checks (all must pass)

oneValidSolid; noErrors; noAmber; **block** 60 x 40, front 10, back 30 (+/-0.05); **hexOpening** one
6-edged opening in the slope, across-flats 10 three ways, equal edges (+/-0.05); **hexOrientation** a flat
parallel to the front edge (<= 0.5 deg); **hexCentred** centred on the slope (+/-0.1); **pocketDepth** one
floor 4 below the slope along its normal (+/-0.05); **pocketSquare** the same hexagon at the floor; saved.
**No parameter-role checks**: the prompt asks for none.

### Change checks (all must pass)

The build checks with **front 16, back 36, across-flats 14**, and still centred on the (moved) slope,
plus `idsKept`, `noRebuild`, `sketchKept` and `sketchValueEdited` exactly as in `PREREG-panel.md`. In
particular, a second pocket cut over the first fails.

### The checker is proved before any run (`controls/RESULTS-controls-panel2.md`)

- Positives: `p2_ref_edit` (the change by `sketch.edit values` on the side sketch and on the face sketch)
  and `p2_ref_param`. Both PASS both phases.
- Negatives, each failing only on its named checks:
  - offcentre -> hexCentred
  - rotated -> hexOrientation
  - change, not re-centred -> hexCentred
  - change, the hex sketch left behind (no face anchor, so it does not follow the moved slope) ->
    noAmber, hexOpening, hexOrientation, hexCentred, pocketDepth, pocketSquare
  - change, redraw -> idsKept, noRebuild, sketchKept, sketchValueEdited
  - change, additive -> sketchValueEdited
  - change to 12 -> hexOpening, pocketSquare

## Secondary measures (reported, NOT gated)

From the broker's log (`harness/sketch_usage.py`), ops that landed:
1. **the share of runs whose BUILD has a `sketch.create on:{face}`** (and with an extrude/revolve);
2. **the share of runs whose CHANGE uses `sketch.edit`**, and of those, how many edit the FACE sketch,
   and how many with `values`;
3. also reported: datum planes, sketches on a construction plane, `param.set` in the change.

## Recorded per run (RESULTS-panel2.md)

As before, plus the secondary measures per run.
