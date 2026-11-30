# Results: the plate-cam batch (2026-11-30)

Pre-registered in `PREREG-cam.md` (57d6758, before the smoke run). Runs on branch `feat/ai-w2-eval` at
57d6758 (= feat/ai-w2 4952ded, which has the resolver fix 3c6aafa, stable feature ids 1b98b44 and the dN
schema sentence 8a9cbea, plus eval-only commits). Claude Code 2.1.332, `claude-opus-5-5`, through the
real `sindri-mcp` shim into the headless harness. The harness, the run apps and the checker stack all
served this worktree, and nobody else edited it. Records per run are in `runs/cam*/`, as for the
enclosure.

## Against the bar (decision 15)

| bar item | needed | got |
|---|---|---|
| build passes | 4 of 5 | **5 of 5** |
| change request passes | 4 of 5 | **5 of 5** |
| regression suite green | green | **green** at this tree: vitest 330 files, 4565 passed, 1 skipped; `agent_writes_e2e.cjs` ALL PASS; `agent_writes_setting_e2e.cjs` ALL PASS |
| silent failures | 0 | **0 found** |

**Secondary measure (not gated): 5 of 5 runs authored a sketch and extruded it** (the smoke run too).
0 sketches were placed on a body face (all were on `XY`). All five changes went through `param.set` on
the parameters driving the sketch's dimensions: no `sketch.edit`, no feature deleted, every sketch
entity kept.

| run | build | change | build: calls / turns / min / USD | change: calls / turns / min / USD | refusals by code | approvals | sketches (on a face) / extrudes | change via |
|---|---|---|---|---|---|---|---|---|
| cam1 | PASS | PASS | 12 / 12 / 1.2 / 0.35 | 5 / 6 / 0.2 / 0.08 | approvalRequired 2, unknownBody 1 | 2 | 1 (0) / 1 | param.set |
| cam2 | PASS | PASS | 13 / 13 / 1.1 / 0.35 | 5 / 6 / 0.3 / 0.10 | approvalRequired 3, unknownBody 1 | 3 | 1 (0) / 1 | param.set |
| cam3 | PASS | PASS | 7 / 7 / 0.7 / 0.23 | 5 / 6 / 0.3 / 0.09 | approvalRequired 2 | 2 | 2 (0) / 2 | param.set |
| cam4 | PASS | PASS | 9 / 9 / 0.8 / 0.25 | 5 / 6 / 0.3 / 0.10 | approvalRequired 2, unknownEntity 1 | 2 | 2 (0) / 2 | param.set |
| cam5 | PASS | PASS | 12 / 12 / 1.2 / 0.35 | 5 / 6 / 0.4 / 0.11 | approvalRequired 2, unknownBody 1 | 2 | 1 (0) / 1 | param.set |
| camsmoke (not counted) | PASS | PASS | 10 / 10 / 0.8 / 0.26 | 5 / 6 / 0.4 / 0.10 | approvalRequired 2 | 2 | 1 (0) / 1 | param.set |

USD is Claude Code's `total_cost_usd`, which is cumulative per session, so the change column is the
difference. A whole run cost $0.32 to $0.45.

Every check passed at its exact value: plate 6.0, base r 20.0000, nose r 6.0000 at 28.0000 (change: r
5.0000 at 32.0000), each flank exactly r from both centres (tangent), bore r 4.0 on the axis through
plate and hub, hub r 8.0 x 5.0. The parameter nudge found a thickness, base, nose-diameter and
nose-distance parameter in every run, and every model reported the sketch fully defined (dof 0).

**How they built it:** one XY sketch with two arcs, two lines, tangent constraints and dimensions bound
to parameters, extruded for the plate. Three runs made the hub and the bore tool as cylinder primitives
joined or cut by Combine. Two (cam3, cam4) drew a second sketch for the hub and extruded it. None put a
sketch on the cam's face.

**Failure causes: none.** Refusals were all correct and recovered on the next call:
- `approvalRequired` (11): 10 saves, and in cam2 one `param.set` on `d7` (below);
- `unknownBody` (3): a body id used in the same batch that creates it (the same model mistake as in
  the enclosure);
- `unknownEntity` (1, cam4): sketch aliases (`base`, `flank_top`...) used in a later call, where only
  the ids are valid. The refusal names the four aliases.

## Silent-failure hunt

The same method as `RESULTS.md`. Every ok `doc_apply` answer was read for notes, warnings, errors,
diagnostics and resolved counts. Each ok write was checked against the next measurement and the
checker. The saved file matched the live document in all 10 phases. Every model claim matched the
checker: build volume 9487.9 everywhere (checker 9487.93), change volume 9795.6 (checker 9795.63),
"tangent to both arcs", "fully defined". **Nothing found.** Two answers carried the documented note "f3.z
is driven by parameter d7; the change went to d7", which is reported, not silent.

## Findings

1. **The cylinder and box `z` is the CENTRE, and the schema does not say so** (`sindri_schema` and the
   `doc_apply` field descriptions say nothing about it). cam1 and cam5 put the hub cylinder at the
   plate's top, found by measuring that it sat half inside, and moved it ("Cylinder `z` turns out to be
   the centre, not the base"). The effect matches the field, so this is not a silent failure, but it cost
   a turn in 2 of 5 runs, and it is the kind of thing a model may not measure.
2. **Changing an auto parameter the agent itself created asks the user** in one route and not the
   other. cam2 sent `param.set d7` (d7 was created by its own earlier batch) and got approvalRequired
   ("change parameter d7 from thickness to thickness + hub_h/2"). cam1 and cam5 made the same change
   through `feature.set z` on their own feature, which routed into d7 with no approval.
3. **No model sketched on a face**, in this batch or the enclosure batches. The face path (resolver fix
   3c6aafa) is covered only by tests and by the `cam_ref` / `ref` controls. A model chooses world-plane
   sketches plus primitives whenever they suffice.
4. Speed and cost: this task took a third less than the enclosure (0.7-1.2 min, 7-13 calls).

## Recommendation

With the cam batch, W2 has cold-model evidence for sketch authoring: 5/5 runs drew a constrained
profile and built it, and 5/5 changed it as an edit through its parameters. Together with the
pre-registered enclosure batch (5/5, 5/5), decision 15's bar holds for both tasks. Still open, and not
needed by decision 15 as written: a cold model sketching on a face, `sketch.edit` used by a cold model
(the controls cover it), and the real Tauri shell (plan 6.5). Cheap fixes for findings 1 and 2: one
schema sentence for primitive centring, and treat an agent's own auto `dN` like its own features.
