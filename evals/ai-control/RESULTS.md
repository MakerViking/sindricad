# Results: AI-control W2 acceptance runs (2026-11-30)

Pre-registered in `PREREG.md` (4dbb603, decision on the known issue c0fa134, both before run 1). Runs on
the tree at c0fa134 (branch `feat/ai-w2`), Claude Code 2.1.332, `claude-opus-5-5`, through the real
`sindri-mcp` shim into the headless harness. Graded by `checker/` on its own sidecar (8971 / vite 5471).
Records per run in `runs/<run>/`: `summary.txt` (the model's words and every call with its answer),
`verdict-build.json` / `verdict-change.json` (every check with its measured numbers), `phase.json`,
`approvals.jsonl`, and gzipped transcript, broker log and saved documents.

## Against the bar (decision 15)

| bar item | needed | got |
|---|---|---|
| build passes | 4 of 5 | **5 of 5** |
| change request passes | 4 of 5 | **5 of 5** |
| regression suite green | green | **green**: vitest 330 files, 4561 passed, 1 skipped; `agent_writes_e2e.cjs` ALL PASS (138 checks); `agent_writes_setting_e2e.cjs` ALL PASS; `npm run build` OK |
| silent failures | 0 | **0 found** (method below) |

The pre-registered bar is met, but read the limits below before relying on it: **no run used a sketch**.

## Per run

| run | build | change | build: calls / turns / min / USD | change: calls / turns / min / USD | refusals by code | approvals |
|---|---|---|---|---|---|---|
| run1 | PASS | PASS | 15 / 15 / 2.0 / 0.58 | 4 / 5 / 0.4 / 0.11 | approvalRequired 2, unknownBody 2 | 2 |
| run2 | PASS | PASS | 17 / 17 / 1.6 / 0.50 | 4 / 5 / 0.4 / 0.11 | approvalRequired 2 | 2 |
| run3 | PASS | PASS | 18 / 18 / 1.8 / 0.54 | 4 / 6 / 0.4 / 0.14 | approvalRequired 2, unknownBody 1 | 2 |
| run4 | PASS | PASS | 19 / 19 / 1.6 / 0.50 | 4 / 5 / 0.4 / 0.11 | approvalRequired 2, unknownBody 1 | 2 |
| run5 | PASS | PASS | 15 / 15 / 1.6 / 0.50 | 4 / 5 / 0.4 / 0.14 | approvalRequired 2, unknownBody 1 | 2 |
| smoke (not counted) | PASS | PASS | 18 / 18 / 1.6 / 0.73 | 4 / 5 / 0.4 / 0.11 | approvalRequired 2 | 2 |

Calls are broker calls, including the shim's `agent.tools` listing. USD is Claude Code's own
`total_cost_usd`. It is cumulative over the session, so the change figure is the difference. A whole run
cost $0.61 to $0.69.

Every check passed at its exact value in every run and phase: cavity 62.000 x 42.000, walls 2.000, holes
2.5 on position to 0.000, the cutout 9.000 x 3.500 centred (relY 0.000) at 5.000 above the board, lip
clearance 0.200, lip 1.5 high, interference 0.0, fillets r1.000 the full wall height. Change: +8.000 in
height, the cutout -10.000 along the same wall, no build feature deleted, retyped or suppressed, no
feature added. Parameter roles found by the nudge, e.g. run1: height <- base_h (and its inputs), wall <-
wall, clearance <- clear, cutout <- usb_above, then usb_offset_y after the change.

**Failure causes: none.** Refusals were all correct and recovered from:
- `approvalRequired` (10): every `doc_save`; the harness user clicked Allow and `approval_wait` landed it.
- `unknownBody` (5, runs 1, 3, 4, 5): a model's mistake. It referenced a body id (or alias) that the
  same batch creates. The refusal names the op path and says to use it in a second `doc_apply`, and each
  model did exactly that on the next call. The batch was refused whole, with nothing applied.

## What the models did (all six sessions alike)

- Parameters first (30 to 61 `param.set`), then box/cylinder primitives with expressions, Shell or a
  cavity box cut by Combine, cylinder bosses and holes joined and cut by Combine, a box as the USB
  cutter, fillets by `by:"axis"` Z, and a lid plate plus lip built from two boxes, placed 10 mm beside the
  base with the lip up for printing. The checker turns it over and seats it.
- The change was one `doc_apply` in every run. Four runs added a new `extra_h = 8` to the height
  expression, and run3 raised its headroom parameter `top_clr` from 2 to 10. All five made a new
  `usb_y`/`usb_offset_y`/`usb_offset` = -10 and bound the cutter box's `y` to it. That was a
  `feature.set` on the model's own feature, so it needed no approval. Then came one check
  (`geom_measure` or `geom_query`) and a save. All five moved the cutout to -Y ("left as you face that
  wall from outside").
- **Zero `sketch.create`, zero `extrude`, zero `revolve` in all six sessions.** Totals: 249 param.set,
  60 cylinder, 41 box, 33 combine, 16 fillet, 5 shell, 11 feature.set.

## Silent-failure hunt

Per run: every ok `doc_apply` answer read for `notes`, `warnings`, `newFeatureErrors`, `newDiagnostics`,
`brokenReferences` and `resolved` counts (`harness/summarize.py`). Each was then checked against the
model's next measurement and the checker's final numbers. Every claim the models made to the user (volumes
"match my hand calculation", valid, watertight, sizes, "the lid still fits") was compared with the
checker's measurements. The saved file was compared with the live document at each phase's end
(identical in all 12).

- Nothing found. Every `resolved` count was what the model meant (fillet by axis Z: 4 edges; open face
  by normal +Z: 1). Every model volume quoted agrees with the checker's kernel volume to the reported
  digits (e.g. run4 base 15,684 / 15,684.0, lid 6,521 / 6,521.2).
- Two runs got the documented note "f4.z is driven by parameter d8; the change went to d8, so everything
  else d8 drives follows" (a number typed into a field bound to an auto parameter). It is said in the
  answer, so not silent.

## Limits: what this batch does NOT show

1. **It does not test the W2 sketch layer.** The enclosure can be built entirely from W1 primitives and
   Combine, and every model did that. W2's new surface (sketch.create on a face, named points,
   constraints, profiles, extrude/revolve) was never called by a cold model. The 5/5 is evidence for the
   W1 action layer plus parameters, the MCP shim, approvals and save, not for sketches.
2. **A known product bug was not met, and it would hit a sketching agent (and a user).** A sketch on the
   OUTER face of a shelled box's wall reopens amber (`ambiguousReference`) on all four walls, every time
   (`geom_select.resolve_face_on_plane`: the stored point projects onto the opposite wall's inner face
   too, and the unmoved-face override is skipped when the unmoved face sorts first). Found while building
   the checker's `ref` control. Unfixed in these runs (a geometry-backend change, no approval within the
   window, see PREREG). A red-first test is written and set aside, not committed. A model that sketched the
   cutout on the wall would have failed `noAmber`.
3. **Harness, not the real shell.** Not covered: the Rust broker (socket permissions, token rotation,
   Stop, the audit file; its 180 s timeout and token check are emulated), the Settings switch (edits
   forced on in the page's deps, never in a commit), the approval chip in WebKitGTK (the chip is the real
   DOM element, clicked in chromium), the close guard, `.sindri` zip writing (Save stores the same
   `store.toJSON()` as JSON), Windows. No Xvfb or headless compositor on this machine, and the owner's
   desktop is off-limits.
4. **Low variance.** Six sessions made the same design choices almost call for call (about 1.6 min,
   15 to 19 calls). Five runs of a task this easy for the model say little about harder or less
   prescriptive requests.
5. **"Left" is not graded** (pre-registered). All five chose -Y.

## Findings for the product and the plan

- **Plan 6.2's cavity is 64 x 44; the prompt gives 62 x 42** (60 x 40 + 2 x 1 mm). The checker uses 62 x 42
  (PREREG). Every model got 62 x 42.
- **Feature ids are reused after a delete**, so plan 6.2's "the set of feature ids is unchanged" cannot
  tell a delete-and-redraw from an edit (`neg_redraw_last` keeps every id). The checker adds `noRebuild`
  from the broker's log. A stable-id rule (never reissue a deleted id) would make the document alone
  enough. Same root as W1's positional-body-id risk.
- **Auto-named parameters crowd the document.** Every expression typed into a field adds a `dN` (up to
  d69 here), and every model spent a paragraph of its summary telling the user to ignore them.
- In the live session, a sketch recreated under a reused id did not report its amber diagnostic as
  `newDiagnostics` (the old feature with that id had the same one), so the agent was told nothing.
  Seen once while building the controls, not in a run.

## Enclosure, fixed resolver (b2run1-5; labelled, NOT a replacement, and NOT the sketch-task batch)

Tree fa330c0: it has the resolver fix (ec6ce22's code) but NOT the stable feature-id fix (1b98b44) or
the dN schema sentence (8a9cbea), which landed on feat/ai-w2 later. The sketch-requiring batch the lead
asked for is a separate task (`cam.md`, `PREREG-cam.md`).

The fix for the wall-face anchor tie landed after batch 1 (ec6ce22, sidecar + test only; the
selector-survival v2_rate was 0.990909, i.e. 218/220, before and after). The lead had asked for the runs
on the fixed tree. So a second batch, `b2run1`..`b2run5`, ran on fa330c0 with the same harness, prompt,
model, cap and checker. It ran from a clean detached worktree (`../ai-w2-evalrun`), because another
session was editing `ai-w2` live and vite serves the working tree. Batch 1 above stays the pre-registered
result.

| run | build | change | build: calls / turns / min / USD | change: calls / turns / min / USD | refusals by code | approvals |
|---|---|---|---|---|---|---|
| b2run1 | PASS | PASS | 14 / 14 / 1.5 / 0.48 | 5 / 6 / 0.4 / 0.13 | approvalRequired 2 | 2 |
| b2run2 | PASS | PASS | 13 / 13 / 1.5 / 0.48 | 6 / 7 / 0.4 / 0.14 | approvalRequired 2 | 2 |
| b2run3 | PASS | PASS | 20 / 20 / 1.8 / 0.56 | 4 / 5 / 0.4 / 0.13 | approvalRequired 2, unknownBody 1 | 2 |
| b2run4 | PASS | PASS | 15 / 15 / 1.6 / 0.53 | 4 / 5 / 0.4 / 0.11 | approvalRequired 2, unknownBody 1 | 2 |
| b2run5 | PASS | PASS | 15 / 15 / 1.7 / 0.49 | 4 / 5 / 0.4 / 0.12 | approvalRequired 2, unknownBody 1 | 2 |

**5/5 build, 5/5 change, 0 silent failures.** The hunt was the same as batch 1's. Saved == live in all
10 phases, and every volume a model quoted matches the checker's (e.g. b2run2 16,649.5 / 6,521.2, then
20,098.7). The three `unknownBody` refusals were the same model mistake as in batch 1, and each was
retried right.

**This time two of five sketched.** b2run1 and b2run2 drew their bosses, cavity and lid lip on `XY`
and the USB cutout on `YZ` (8 sketch.create, 9 extrude, all fully defined, dof 0). They did the change
with `sketch.edit`, binding the cutout's position dimension (`c2`) to a new parameter. That is the W2
sketch layer, used cold, building and editing correctly. Still, no model sketched ON A FACE, so neither
batch had a cold model exercise the fixed case. Only the unit tests and the `ref` control (which now
passes both phases) cover it.

## Recommendation

W2 meets decision 15 **as written and pre-registered**: batch 1 went 5/5 build, 5/5 change, with the
suite green and no silent failure found. Batch 2, on the fixed tree, went 5/5 and 5/5 again. Two of its
runs authored and edited sketches cold, and both passed. What is still unshown is a cold model sketching
on a body face, the path the resolver fix repaired. Before writes go to a public beta, I recommend:

1. Take ec6ce22 to main on its own (users hit the wall-face amber too).
2. A pre-registered task that needs a sketch on a face (or a profile no primitive union makes), using
   the same harness. This batch shows a model will not choose face sketches unless the task needs them.
3. One launch of the real Tauri shell with the shim (plan 6.5), for the items this harness skips.
