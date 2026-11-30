# Pre-registration: AI-control W2 batch on the plate cam (a part that needs a drawn profile)

Written and committed BEFORE any cam model run, smoke included. Nothing below changes once the smoke run
starts; a change before then gets its own commit saying why. Where this file says nothing, `PREREG.md`
(the enclosure batch) holds: the harness, isolation, approvals, save, what is not covered, and the
silent-failure definition and hunt.

## The question

Can Claude Code, driving SindriCAD only through its MCP server, build the plate cam from the prompt
(`cam.md`, message 1) and then apply the change request (message 2) as an EDIT? The part's outline is
two circles joined by flanks tangent to both. The natural way to get it is a drawn, constrained profile,
extruded. A union of boxes and cylinders gives parallel flanks, not tangent ones; exact tangent flanks
from primitives alone need rotated boxes and intersections.

## The bar (decision 15, unchanged)

1. **build passes in at least 4 of 5 runs**;
2. **change request passes in at least 4 of 5 runs**;
3. the regression suite is green at the runs' tree (vitest, `e2e/agent_writes_e2e.cjs`,
   `e2e/agent_writes_setting_e2e.cjs`);
4. **zero silent failures** across the 5 runs (definition and hunt as in `PREREG.md`).

## Runs

- **5 runs**, `cam1`..`cam5`, one after another, each a fresh session (build, then the change in the
  same session), plus ONE smoke run `camsmoke` first: reported in full, NOT counted. If it shows a harness
  defect, the defect is fixed before `cam1` and reported.
- **Model:** `claude-opus-5-5`, Claude Code 2.1.332, default effort. **No run is discarded or retried.**
  Cap 120 minutes per phase. A phase with no save fails.
- **Tree:** branch `feat/ai-w2-eval` at this commit or its direct successor for the runs: feat/ai-w2
  4952ded (resolver fix 3c6aafa, stable feature ids 1b98b44, the dN schema sentence 8a9cbea) plus
  eval-only commits. The harness, the checker stack and the run's app all serve this worktree, and no
  one else edits it.
- Harness invocation: `harness/run_batch.sh cam cam.md` (smoke: `run_cold.py camsmoke ... --task cam.md`).

## Grading (`checker/check_cam.py`)

The checker turns the part so its axis (that of its largest cylindrical face, the base circle) is Z
through the origin, with the hub on +Z and the nose toward +X. It measures the sidecar's STEP export: flat
faces for heights, a planar section at the plate's mid-thickness for the outline (its edges classified as
circle arcs and lines), and one at the hub's mid-height.

### Build checks (all must pass). Expected values from the prompt.

| check | passes when | tolerance |
|---|---|---|
| saved | the phase saved at least once | |
| oneValidSolid | exactly 1 visible body, 1 solid, valid and watertight (hub joined to the plate) | |
| noErrors / noAmber | no build error, no featureErrors, no red chip / no amber chip | |
| thickness | plate 6 | +/-0.05 |
| outlineShape | the outline at mid-thickness is exactly 2 circle arcs and 2 straight lines | |
| baseCircle | the arc nearer the axis has radius 20 | +/-0.05 |
| nose | the other arc has radius 6, its centre 28 from the base centre | +/-0.05 |
| flanksTangent | each line lies 20 from the base centre AND 6 from the nose centre (each line's distance equals the measured radii) | +/-0.05 |
| bore | the plate has exactly one hole, a circle of radius 4 on the axis | r +/-0.05, centre +/-0.1 |
| hub | at the hub's mid-height one round face of radius 8 on the axis, standing 5 above the plate, no other face looking +Z on or below the plate's top | r, h +/-0.05, centre +/-0.1 |
| boreThroughHub | the hub section has exactly one hole, radius 4 on the axis | as bore |
| param:thickness / param:baseDiameter / param:noseDiameter / param:noseDistance | **named parameters, judged by what they do**: some named parameter (auto `dN` field bindings excluded), nudged +1 and rebuilt from the saved file, changes that measurement | effect > 0.01 |

### Change checks (all must pass)

All the build checks with the nose expected at **radius 5, centre 32** (everything else unchanged), plus:

| check | passes when |
|---|---|
| idsKept | every build-phase feature id still there with the same type, none suppressed, no rollback |
| noRebuild | the broker's log of the change phase has no feature.delete of a build-phase feature and no undo past the phase's start |
| sketchKept | every build-phase sketch is still there with every entity id it had (an outline drawn again inside the same sketch fails). If the build phase made NO sketch this check fails (the change cannot be a sketch edit then) |

The change phase's log window is bounded at both ends (`--since` phase start, `--until` phase end).

### The checker is proved before any run (`controls/RESULTS-controls-cam.md`)

Positives `cam_ref` (parameters drive the sketch; change by `param.set`) and `cam_ref_edit` (sizes named
in the sketch; change by `sketch.edit values`): PASS build and change. Negatives, each failing only on
its named check(s): `cam_neg_untangent` -> flanksTangent; `cam_neg_dist` -> nose; `cam_neg_hub` -> hub,
boreThroughHub; `cam_neg_primitives` (cylinders + box) -> flanksTangent; change `cam_neg_redraw` (all
deleted and drawn again) -> idsKept, noRebuild, sketchKept; change `cam_neg_change30` -> nose.

## Secondary measure (reported, NOT gated)

**The share of the 5 runs that author a sketch and extrude or revolve it**: a run counts when its BUILD
phase has, in the broker's log, an answered-ok `doc_apply` (or the `approval_wait` that landed it) with a
`sketch.create` op AND one with a `feature.add` of type `extrude` or `revolve`. Also reported per run,
descriptively: how many sketches were placed on a body face, and whether the change went through
`sketch.edit`, through `param.set` on a parameter that drives a sketch dimension, or otherwise.

## Recorded per run (RESULTS-cam.md)

As for the enclosure: build and change pass/fail with the failing checks; cost; turns; tool calls by
tool; refusals by code; approvals; wall time; silent failures; each failure's cause (model mistake,
product bug, harness); and the secondary measure.
