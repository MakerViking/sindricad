# Pre-registration: AI-control W2 batch 3, the sloped panel block (a sketch on a tilted face)

Written and committed BEFORE any panel model run, smoke included. Nothing below changes once the smoke
run starts; a change before then gets its own commit saying why. Where this file says nothing,
`PREREG.md` holds: the harness, isolation, approvals, save, what is not covered, and the silent-failure
definition and hunt.

## The question

Can Claude Code, driving SindriCAD only through its MCP server, build the sloped panel block
(`panel.md`, message 1) and then change the hexagon (message 2) as an EDIT of the sketch that draws it?
The pocket sits on a face that no world plane is parallel to, so the natural way is a sketch on that face
(`sketch.create on:{face}`) or on a construction plane taken from it. Honest limit: a hexagonal prism is
also reachable as the intersection of three boxes rotated about the slope's normal and moved onto the
slope. The checker measures the geometry and does not care how it was made; the secondary measures
report how it was made.

## The bar (decision 15, unchanged)

1. **build passes in at least 4 of 5 runs**;
2. **change request passes in at least 4 of 5 runs**;
3. the regression suite is green at the runs' tree (vitest, `e2e/agent_writes_e2e.cjs`,
   `e2e/agent_writes_setting_e2e.cjs`);
4. **zero silent failures** across the 5 runs.

## Runs

- **5 runs**, `panel1`..`panel5`, one after another, each a fresh session, plus ONE smoke run
  `panelsmoke` first: reported in full, NOT counted. If it shows a harness defect, the defect is fixed
  before `panel1` and reported.
- **Model:** `claude-opus-5-5`, Claude Code 2.1.332, default effort. **No run is discarded or retried.**
  Cap 120 minutes per phase. A phase with no save fails.
- **Tree:** branch `feat/ai-w2-eval-b3` in its own worktree (`../SindriCAD-work/ai-w2-eval-b3`), at this
  commit or its direct eval-only successor: feat/ai-w2 b726ac2, identical outside `evals/` to 4952ded
  (resolver fix 3c6aafa, stable feature ids 1b98b44, the dN schema sentence 8a9cbea). The harness, the
  run apps and the checker stack all serve this worktree; nobody else edits it.
- `harness/run_batch.sh panel panel.md` (smoke: `run_cold.py panelsmoke 8962 5463 5464 --task panel.md`).

## Grading (`checker/check_panel.py`)

The checker finds the block's frame from its faces: the two antiparallel sides, the slope (the face
oblique to the base, back and front), the base (its normal most against the slope's). It turns the part
so Z is up, Y runs front to back and X along the front edge, wherever the model put it. The pocket is
measured in the slope's own 2D frame: along the front edge, and up the slope.

### Build checks (all must pass). Expected values from the prompt.

| check | passes when | tolerance |
|---|---|---|
| saved | the phase saved at least once | |
| oneValidSolid | exactly 1 visible body, 1 solid, valid and watertight | |
| noErrors / noAmber | no build error, no featureErrors, no red chip / no amber chip | |
| block | width 60 (along the front edge), depth 40 (front to back), slope from 10 at the front to 30 at the back | +/-0.05 |
| hexOpening | the slope has exactly one opening, 6 straight edges, the three across-flats distances 10, edge lengths equal | +/-0.05 |
| hexOrientation | one pair of flats parallel to the front edge | <= 0.5 deg |
| hexCentred | the hexagon's centre on the slope's centre, along the front edge and up the slope | +/-0.1 |
| pocketDepth | exactly one floor facing the slope's way, 4 below the slope measured along its normal | +/-0.05 |
| pocketSquare | the floor is the same hexagon (across-flats 10, centre over the opening's), so the walls are square to the slope | +/-0.05, centre +/-0.1 |
| param:hexAcrossFlats / param:pocketDepth / param:frontHeight / param:backHeight | some named parameter (auto `dN` bindings excluded), nudged +1 and rebuilt from the saved file, changes that measurement | effect > 0.01 |

### Change checks (all must pass)

All the build checks with across-flats **14** (everything else, centre and orientation included,
unchanged), plus:

| check | passes when |
|---|---|
| idsKept | every build-phase feature id still there with the same type, none suppressed, no rollback |
| noRebuild | the broker's log of the change phase has no feature.delete of a build-phase feature and no undo past its start |
| sketchKept | every build-phase sketch still there with every entity id it had (fails if the build made no sketch) |
| sketchValueEdited | NO feature was added in the change phase, and at least one build-phase sketch's solved entities changed. A second, bigger pocket cut over the first gives the same geometry as an edit, and this is the check that fails it (`panel_neg_additive`) |

The change phase's log window is bounded at both ends.

### The checker is proved before any run (`controls/RESULTS-controls-panel.md`)

Positives `panel_ref` (change by `param.set`) and `panel_ref_edit` (change by `sketch.edit values`): PASS
both phases. Negatives, each failing only on its named check(s): offcentre -> hexCentred; rotated ->
hexOrientation; AF 12 -> hexOpening, pocketSquare; shallow -> pocketDepth; world-plane hex cut straight
up -> hexOpening, pocketDepth, pocketSquare, param:pocketDepth; change redraw -> idsKept, noRebuild,
sketchKept, sketchValueEdited; change additive -> sketchValueEdited; change to 12 -> hexOpening,
pocketSquare.

## Secondary measures (reported, NOT gated)

From the broker's log, ops that LANDED in the BUILD phase (`harness/sketch_usage.py`):
1. **the share of runs with a `sketch.create on:{face}`**;
2. **the share of runs with a `sketch.create on:{face}` AND an extrude or revolve**;
3. also reported: sketches on a construction plane (`onDatum`), datum planes made, and how the change
   was made (`sketch.edit`, `param.set`, or otherwise).

## Recorded per run (RESULTS-panel.md)

As before: build and change pass/fail with the failing checks; cost; turns; tool calls by tool; refusals
by code; approvals; wall time; silent failures; each failure's cause (model mistake, product bug,
harness); and the secondary measures.
