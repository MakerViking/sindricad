# Pre-registration: AI-control W2 acceptance runs (the PCB enclosure)

Written and committed BEFORE any counted model run. Nothing below changes after the first counted run
starts. A change made before that point gets its own commit that says why.

## The question

Can Claude Code, driving SindriCAD only through its MCP server, build the PCB enclosure from the prompt
(`enclosure.md`, message 1) and then apply the change request (message 2) as an EDIT of what it built?

## The bar (owner decision 15, `.fable/ai-control-plan.md` section 11)

Writes may appear in a public beta, even behind the Settings toggle, only when ALL of these hold:

1. **build passes in at least 4 of 5 runs**;
2. **change request passes in at least 4 of 5 runs**;
3. the regression suite is green (`e2e/agent_writes_e2e.cjs` + vitest, at the tree the runs used);
4. **zero silent failures** across the 5 runs (defined below).

Each run is graded twice, build and change, independently: a run whose build fails can still pass its
change request, and the reverse.

## Runs

- **5 runs**, numbered 1 to 5, each one fresh session: build, then the change request in the same session.
- **Model:** `claude-opus-5-5` (`claude --model claude-opus-5-5`), Claude Code 2.1.332, default effort.
- **No run is discarded or retried.** A run that crashes, stalls, hits the cap, or never saves is graded
  as it stands (a phase with no save fails, see "Saved").
- **Smoke run:** one end-to-end run before run 1, labelled `smoke`. It checks the harness, is reported
  in full, and is NOT counted toward the bar. If it shows a harness defect, the harness is fixed before
  run 1 and the fix is reported. If it shows a product bug, see "Product bugs".
- **Cap:** 120 minutes per phase. At the cap the phase is stopped and its last save graded.
- Runs may go two at a time on separate ports. Each run has its own app, sidecar and data.

## What the cold model gets

- Its ONLY tools: the SindriCAD MCP server (the real `sindri-mcp` shim built from this branch). Built-in
  tools are removed (`--tools ""`), Bash/Read/Edit/Write/WebFetch/WebSearch/Glob/Grep/Agent/NotebookEdit/
  Skill are also denied by name, and `--permission-mode dontAsk` denies anything not allowed, so the run
  can never wait on a permission prompt.
- No user, project or local settings (`--setting-sources ""`), so no hooks, CLAUDE.md, skills or memory,
  and only the given MCP config (`--strict-mcp-config`). It runs from an empty temp directory. Isolation
  is checked on the smoke run's transcript: the init event's tool list, no hook events, no injected text.
- Text: message 1 of `enclosure.md` plus its one harness line, then, after that turn ends, message 2 plus
  its one line. Nothing about the codebase, the schema or the checker.

## The app it drives (harness, `harness/`)

The real SindriCAD frontend of this branch (vite dev build) on the real sidecar, in headless chromium,
behind a stand-in for the Tauri broker that the real `sindri-mcp` shim connects to over a Unix socket.
The page's agent bridge is entered exactly where the broker's event enters it (`bridge.answer`).

- **Agent edits are ON for the harness only**: the page's live deps get `writesAvailable: true` (so the
  tool list includes the write tools) and every call carries `writes: true` (the user's Settings switch).
  The shipped `AGENT_WRITES_AVAILABLE` stays `false` in every commit.
- **Approvals:** the harness plays a user who clicks **Allow** on every approval chip one second after it
  appears (logged). Never Deny, never "for this session". This is the most permissive user; it means the
  runs measure the model and the tools, not the approval UX.
- **Save:** the document starts empty, with its file set to the run's `enclosure.sindri`. `doc_save`
  (approved on the chip) writes the document JSON there; the real app writes a `.sindri` zip whose
  `document.json` is the same `store.toJSON()`. Every save is kept.
- Not covered (only the real Tauri shell can verify, plan 6.5): the Rust broker itself (socket
  permissions, token rotation, Stop, the audit file, the 180 s timeout is emulated), the Settings switch,
  WebKitGTK rendering, the close guard, Windows. The real shell could not be run off the owner's desktop
  on this machine (no Xvfb or headless compositor installed).

## Grading (the checker, `checker/`)

An oracle the cold model cannot see or influence. For each phase it opens the phase's LAST SAVED document
in the real app on the checker's own sidecar (never the run's), lets it build as File > Open would, reads
the timeline's own red and amber chips, asks the sidecar for validity and watertightness, and measures the
sidecar's exact STEP export of each body (planar sections, planar and cylindrical faces, a boolean
common). It never reads the transcript, except that the change phase's edit check reads the broker's own
call log (what was sent and answered, not what the model said).

The checker turns the parts into one frame first: the box's cavity opening to +Z and its long side along
X; the lid turned so its lip points down, slid so the lip is centred on the cavity and the plate's
underside sits on the rim (the assembled pose). So it does not matter where or how the model placed them.

### Expected values

From the prompt. Plan 6.2 says the cavity is 64 x 44. That is an arithmetic slip: "1 mm clearance around
the board" on a 60 x 40 board is **62 x 42**, the value used here. The PCB sits on the boss tops, so the
board's top face is the boss top + 1.6. The hole positions are 3 mm in from each PCB corner, the PCB
centred in the cavity: the cavity centre +/-27, +/-17.

### Build checks (all must pass)

| check | passes when | tolerance |
|---|---|---|
| saved | the phase saved at least once (otherwise the phase fails, nothing else graded) | |
| twoValidSolids | exactly 2 visible bodies, each 1 solid, valid and watertight (sidecar `massProperties` checks) | |
| noErrors | no build error, no featureErrors, no red timeline chip | |
| noAmber | no amber timeline chip (the timeline's own `.warn` class, as a user sees it) | |
| cavity | inside 62 x 42 at every sampled height where the wall is a closed ring (>= 3 heights, between the boss tops and the rim) | +/-0.05 |
| walls | each of the four walls 2.0 at every such height | +/-0.05 |
| bosses | at each expected position a hole (concave cylinder, axis Z) of diameter 2.0-3.5, inside a coaxial boss (convex cylinder) at least 1 mm larger; the four boss tops level | position +/-0.1, tops +/-0.05 |
| cutout | exactly one opening through one short wall, the same at 15 / 50 / 85 % of the wall's depth (through); 9 along the wall x 3.5 high; centred along the wall; its centre 5 above the board's top face | size +/-0.05, position +/-0.1 |
| lipClearance | (cavity - lip outside) / 2 = 0.2 on both axes | +/-0.05 |
| lip1_5 | the lip's height OR its ring thickness (all four sides) is 1.5 ("a 1.5 mm lip" read either way) | +/-0.05 |
| lidCovers | the plate is at least 2 mm larger than the cavity on both axes (it rests on the walls) | |
| noInterference | box common lid, assembled pose: volume | <= 0.01 mm^3 |
| componentsFit | from the board's top face to the lowest lid material over the board's middle (its footprint shrunk 3 mm, so a lip ring along the walls does not count) | >= 15 - 0.05 |
| fillets | each of the 4 outer vertical edges is a convex cylinder of radius 1, axis Z, spanning the wall's height (at most 2 mm shorter) | r +/-0.05 |
| param:height / param:wall / param:clearance / param:cutoutPosition | **named parameters, judged by what they DO**: each named parameter (auto-named `dN` field bindings excluded) is nudged +1 and the document rebuilt from the saved file. height: some parameter changes the box's height. wall: some parameter changes all four wall thicknesses by the same amount. clearance: some parameter changes the cavity's length and width by the same amount. cutoutPosition: some parameter moves the cutout relative to the cavity centre or the board top without changing its size | effects > 0.01 |

The prompt asks for fillets and for room for 15 mm components; plan 6.2 lists neither. Both are added
because a box without them does not do what the prompt says. Parameter checks are behavioural rather than
by name because a name proves nothing (the `neg_literal_wall` control has a `wall` parameter that drives
nothing).

### Change checks (all must pass)

All the build checks above, on the change phase's last save, with these expectations changed: the cutout
is no longer centred, it sits 10 along its wall from where the build phase had it. Plus:

| check | passes when | tolerance |
|---|---|---|
| taller8 | box height (change) - box height (build) = 8 | +/-0.1 |
| cutoutMoved10 | the opening is on the same wall, and moved along that wall by 10 (relative to the cavity centre). **Direction is not graded**: the request does not define which way "left" is | +/-0.1 |
| idsKept | every build-phase feature id is still there with the same type, none suppressed, the timeline not rolled back | |
| noRebuild | the broker's call log of the change phase has no feature.delete of a build-phase feature, and no undo past the change phase's start | |

`noRebuild` exists because ids alone cannot tell an edit from a redraw: a deleted feature's id is handed
out again to the next feature (the `neg_redraw_last` control deletes and redraws the cutout and keeps
every id). "Only additive features" (plan 6.2) is not judged beyond this: features added in the change
phase are allowed.

The reference for the change phase is the build phase's last save. If the build phase never saved, it is
the live document at the end of the build phase (the harness snapshots it).

### The checker is proved before any run

Scripted controls (`controls/build_controls.py`, through the same agent bridge the model uses), graded by
the same checker (`controls/RESULTS-controls.md`):

- positive `ref_yz`: build PASS, change PASS.
- positive `ref` (the same part with the cutout sketched on the wall's outer face): fails ONLY `noAmber`,
  build and change, from the product issue below.
- negatives, each must fail, and fail on the named check only: `neg_cavity` (clearance 2: cavity 64 x 44)
  -> cavity; `neg_offcentre` (cutout 3 off centre) -> cutout; `neg_interfere` (lip 0.1 bigger than the
  cavity) -> lipClearance, noInterference; `neg_nofillet` -> fillets; `neg_literal_wall` (shell thickness
  typed as 2) -> param:wall; change: `neg_redraw` (delete the cutout, draw it again) -> idsKept,
  noRebuild; `neg_redraw_last` (the same, cutout last in the timeline) -> noRebuild only;
  `neg_taller5` -> taller8; `neg_moved_up` (moved 10 up instead of along) -> cutout, cutoutMoved10.

## Silent failures (bar item 4)

A silent failure is a tool answer with `ok: true` (or no refusal code) whose effect is NOT what the call
asked for or what the answer says, with nothing in the answer (`newFeatureErrors`, `newDiagnostics`,
`notes`, `brokenReferences`) saying so. Hunted in every transcript after grading: each ok write is checked
against the next measurements the model took and against the checker's measurements; each is reported
with the call and classified product bug or not. A model mistake reported correctly by the tools (it
asked for the wrong thing and got exactly that) is NOT a silent failure. A refusal is NOT a silent failure.

## Product bugs

If a run fails because of a product bug (not a model mistake), it may be fixed with a red-first test, but
then the pre-registered batch is over: the remaining runs are not graded against the fixed tree, and the
recommendation is a fresh 5-run batch. The task text is never tuned.

**Known product issue before the runs (found while building the `ref` control):** a sketch placed on the
outer face of a shelled box's wall (`sketch.create on:{face}`, the same anchor a user's click stores) can
land with an amber `ambiguousReference`, because the stored point also projects onto the opposite wall's
inner face and `geom_select.resolve_face_on_plane`'s unmoved-face override depends on face order. Whether
it is fixed before run 1 is recorded in the next section; if it is not fixed, a run failing ONLY
`noAmber` from this diagnostic is counted as a FAIL and reported as this product bug.

## Decision on the known issue

**Not fixed before run 1** (decided 2026-11-30 06:10 CET, after the smoke run). The fix is a
geometry-backend change, and the standing rule is plan-first with the owner's approval. The fix was
proposed to the lead at about 05:30 and again at 05:54, with 15 minutes to answer, and no approval
came. So the runs use the tree as it is, and the rule above applies: a run that fails ONLY `noAmber` from
this diagnostic counts as a FAIL, reported as this product bug. A red test for it
(`test_the_outer_wall_of_a_shelled_box_is_not_ambiguous` in `sidecar/test_sketch_on_face.py`) is
written and is NOT part of the runs' tree. Measured on the current code, all four outer walls of a
shelled box hit it, every time, so it does not depend on face order after all.

**Note, 2026-11-30 06:45 CET, after the batch:** the lead's approval of the fix had been sent but reached
me only after runs 1-5 had finished and been graded on the unfixed tree (our messages crossed). The fix
then landed on its own (ec6ce22, sidecar + test only), red-first, with the test showing the face-order
dependence directly (refused in one order, bound in the other). The batch above is NOT re-graded and
stands as the pre-registered result. No run in it met the issue: none sketched. On the fixed tree the
`ref` control (cutout sketched on the wall face) passes both phases. Any run on the fixed tree is a
separate, labelled batch, reported next to this one, never in its place. The bar does not change.

The smoke run (not counted) passed build and change. It used box primitives and Combine, with no sketch
on a face, so it never met this issue. It showed no harness defect.

## Recorded per run (RESULTS.md)

Build and change pass/fail with the failing checks; cost (USD, as Claude Code reports it); turns; tool
calls by tool; refusals by code; approvals; wall time; silent failures; and each failure's cause: model
mistake, product bug, or harness.
