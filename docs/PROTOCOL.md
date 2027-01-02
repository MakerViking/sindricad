# Sidecar wire protocol

The frontend and the Python geometry sidecar (`sidecar/server.py`) talk JSON over one
persistent WebSocket, `ws://127.0.0.1:8765`. It is a request/response protocol: every
request carries a client-generated `id`; every terminal reply echoes that `id`. There is
one connection per app instance; concurrent calls are matched by `id`, not by ordering.

This document describes the wire shapes as implemented in `sidecar/server.py` (the
dispatch in `handle()`) and consumed in `src/geometry/client.ts`. If the two ever
disagree, the code is the source of truth - update this file to match it, not the other
way around.

## Connecting

The URL carries the per-launch shared secret as a query parameter:

```
ws://127.0.0.1:8765/?token=<SINDRI_SIDECAR_TOKEN>
```

The Rust shell mints `SINDRI_SIDECAR_TOKEN` per launch and hands it to the frontend via
the `sidecar_token` Tauri command; the frontend fetches it once in `Geometry.init()`
before opening the socket. A connection missing or misquoting the token, or one whose
`Origin` header isn't the Tauri webview / dev server, is closed with WebSocket close
code 1008. There is no unauthenticated mode.

## Request envelope

```jsonc
{ "id": "<client-generated string, e.g. a UUID>", "op": "<op name>", /* op-specific fields */ }
```

## Reply envelope

A **terminal** reply always has the same top-level shape:

```jsonc
// success
{ "id": "<matching id>", "ok": true, "result": { /* op-specific */ } }
// failure
{ "id": "<matching id>", "ok": false,
  "error": { "message": "...", "feature_id": "..." /* optional */,
             "code": "ambiguousReference" /* optional */ } }
```

`rebuild` and `computeAll` additionally stream **non-terminal progress frames** with no
`ok` field - see "Progress frames" below; a client must not resolve a pending call on
one of those.

### Error codes

`code` is an optional machine-readable classification beside the prose. Prefer it over
matching on `message`, which is free to be reworded. It appears on the error object, on
`featureError`/`featureErrors` entries (a feature can fail inside an `ok: true` rebuild),
and on `ResolveDiag` entries.

| code | meaning |
|---|---|
| `ambiguousReference` | a selector matched several candidates and refused to guess |
| `referenceNotFound` | a selector matched nothing |
| `planeTilted` | a face-anchored sketch/datum plane's face is no longer parallel to the saved plane; it kept the saved placement |
| `sealedVoid` | a cut closed a cavity inside the body instead of reaching a surface |
| `cancelled` | the user cancelled; rides beside the `cancelled: true` sibling |
| `timedOut` | a hard wall-clock job timeout |
| `stalled` | no worker heartbeat; the kernel was restarted |
| `kernelCrashed` | the geometry worker died |
| `stoppedByOther` | another op's cancel, stall or timeout killed the worker this op was running or queued on (another connection's: each serializes its own); nothing is wrong with this op, so it is not `cancelled` and names no feature, and running it again builds |
| `engineUnavailable` | the worker pool could not be started |
| `replyTooLarge` / `bodyTooLarge` | the whole reply, or one body, exceeded the frame cap |
| `unknownOp` | no such op — this is the capability-probe answer |
| `badRequest` | malformed or oversized input, refused before any work |
| `expectFailed` | a `query` item's `expect` did not hold; rides on that item, not on the call |
| `budgetExhausted` | a `query` ran out of its time budget before this item; rides on that item |
| `matchImplausible` | a `query` item's `by:"match"` reference resolved to something it cannot be (see `strict` under `query`); rides on that item |
| `fontMissingGlyphs` | the font of a text cannot draw some of its characters, or drew nothing for it |
| `fontUnusable` | the font of a text has no outlines to make geometry from (a colour or bitmap font) |
| `cleanUpFitted` | warning (`ResolveDiag` with a `reason`): Clean Up turned flat faces of a body into curved ones. Right for a faceted import, wrong for a part that was meant to have flats |
| `upToLevel` | warning (`ResolveDiag`): a Press/Pull's "up to" target is already level with the face, so it moved nothing. Has a `reason` the first time; once the app has stamped the feature as seen it comes with `acknowledged: true` and no `reason` |
| `regionRebound` | warning (`ResolveDiag` with a `reason`): the sketch area an extrude, revolve or sweep was made from changed shape. Either the point stored with it is outside the area its entity ids name, or a curve drawn since cuts across the area and the feature covers one piece of it; the feature may cover another area than the one picked |
| `regionRecut` | warning (`ResolveDiag` with a `reason`): an extrude or loft whose areas were picked before self-crossing curves were cut at their own crossings (no `regionModel`, or one below 2) resolved to an area that touches such a crossing; it is built as the reference finds it now and may not cover the area it was made for |
| `regionOnEdge` | warning (`ResolveDiag` with a `reason`): the point stored with a sketch area (an extrude's, a loft profile's) is on the line between two areas its ids cannot tell apart, so which one was picked cannot be told; the smallest is built, as it always was |
| `planeStartUnsure` | warning (`ResolveDiag` with a `reason`): the edge of a Plane Normal to Edge moved or turned so far that either end could be its start; the plane is built at the likelier one |
| `planeCornerUnsure` | warning (`ResolveDiag` with a `reason`): the edge behind a body corner that a plane goes through moved or turned so far that either of its ends could be that corner; the plane is built at the likelier one |
| `splitMissed` | a split's plane does not pass through `{body}`; on a split over several bodies also a per-body `ResolveDiag` for each body it left as it was: a warning with a `reason` when the user picked the bodies, a record with no `reason` on an `allVisible` cut or an old "Cut all bodies" (`bodies`, no `offset`, no `face`) |
| `splitOnFace` | a split's plane lies on a face of `{body}` and cuts nothing |
| `splitDamaged` | a split's plane crosses only damaged parts of `{body}`, which are left whole |
| `splitMissedAll` | a split over several bodies changed none of them |
| `splitDamagedAll` | the same, and the only parts it crosses are `count` damaged parts of `{body}` |
| `splitDamagedAllMore` | the same, with damaged parts crossing in `count` bodies (`{body}` the first) and `parts` damaged parts in all |
| `splitFailed` | the kernel failed on `{body}`; the split changed nothing |
| `splitNoPlane` | the plane a split cuts along does not exist at its place in the timeline (a datum made after it, suppressed or failed) |
| `mirrorNoPlane` | the construction plane a body Mirror reflects across does not exist at its place in the timeline (a datum made after it, suppressed or failed) |
| `splitFaceGone` | the face a split's plane is anchored to belongs to a body that does not exist at its place in the timeline |
| `splitCrashed` | the worker died while a split was cutting |
| `featureCrashed` | the worker died building this feature; the server reran the build with the feature marked crashed (at most 3 times), so the reply is ok with this feature red |
| `featureTimedOut` | one kernel call of this feature was still running after the deadline its worker gave it (`count` seconds); the server stopped the worker and reran the build with the feature marked, as for `featureCrashed`, so the reply is ok with this feature red. Only calls that publish a deadline can raise it (today a Shell's offset, which raises `shellTimedOut` instead) |
| `shellCrashed` | `featureCrashed` for a Shell: the worker died building it and the build was rerun without it |
| `shellTimedOut` | a Shell's kernel offset was still running after its deadline (`count` seconds: 20 s plus 0.1 s per face of the body); the worker was stopped and the build rerun without the Shell. Not raised for a body past 1,300 faces (no deadline is armed there; the stall watchdog asks the user) or for an import past 300 faces (its offset runs in a sandbox with its own 20 s limit and is refused in prose) |
| `shellNotHollow` | a Shell was refused because the kernel's result is still solid where a hollow belongs: some point of it has more than 1.25 walls of material on every side. The body is left as it was |
| `shellWallsMissing` | a Shell was refused because the kernel's result has no material just under faces of the body that stay (walls eaten, or a face wall missing). The body is left as it was |
| `shellNotOpened` | a Shell was refused because the kernel's result still has material across a face picked as an opening, beyond what the walls of the faces beside it account for, or a hollow it sealed has no way in under any picked face. The body is left as it was |
| `shellPiecesLeft` | warning (`ResolveDiag` with a `reason`): a Shell with faces to open, on `{body}` made of several separate pieces, hollowed the pieces that own a picked face and left the other `count` as they were (before that they came back shrunk by the wall on every side). Amber chip only |
| `kernelNoShape` | the kernel finished the step but gave back no shape (it ran out of memory, or the input is one it cannot take, such as a Mirror of a body that holds a solid and a loose surface); the step is a no-op |
| `splitNoBody` | none of the bodies a split names exists at its place in the timeline |
| `splitLegacyFailed` | a split saved before the Split Body panel, whose old whole-body computation failed on `{body}`; it stays red rather than cut part by part and renumber later bodies |
| `splitSeparated` | warning (`ResolveDiag` with a `reason`): no solid was cut through, the parts on each side of the plane were separated |
| `splitSeparatedKept` | the same with keep top/bottom: the parts on the kept side were kept and the others removed |
| `splitDamagedParts` | warning (`ResolveDiag` with a `reason`): `count` damaged parts of `{body}` cross the plane and were left whole |
| `splitBodiesGone` | warning (`ResolveDiag` with a `reason`, no body): `count` of the bodies a split names do not exist at its place in the timeline; the others were cut |
| `splitLegacyVolume` | warning (`ResolveDiag` with a `reason`): an old split's pieces of `{body}` do not add up to the body it cut (damaged parts cut anyway) |
| `mergeNothing` | a `mergeSolids` on `{body}`, which is already one sound solid with nothing loose beside it |
| `mergeNothingApart` | a `mergeSolids` on `{body}`, which is already `count` sound solids that do not touch, with nothing loose or damaged beside them |
| `mergeNoSolid` | a `mergeSolids` on `{body}`, which has only surfaces and no solid to merge |
| `mergeAllDamaged` | a `mergeSolids` on `{body}`, whose every solid (`count` of them) is damaged; they are left out, never repaired, so nothing is left to merge |
| `mergeFailed` | the fuse of `{body}` failed, or its result was invalid, held an inside-out or empty solid, held more material than went in, or does not hold all of every solid that went in; the merge changed nothing |
| `mergeNoBody` | the body a `mergeSolids` names does not exist at its place in the timeline |
| `mergeDroppedSurfaces` | warning (`ResolveDiag` with a `reason`): `count` loose surfaces of `{body}` were left out of the merge (no thickness); where one was the only thing forming a wall, that part is gone |
| `mergeDamagedLeftOut` | warning (`ResolveDiag` with a `reason`): `count` damaged solids of `{body}` (invalid, inside-out or empty) were left out of the merge, not repaired; what they covered is gone from the body |
| `mergeSeparatePieces` | warning (`ResolveDiag` with a `reason`): the merged `{body}` is `count` pieces that do not touch, all kept in the one body |
| `separateDroppedSurfaces` | warning (`ResolveDiag` with a `reason`): `count` loose surfaces beside the solids of `{body}` have no thickness, so they are in none of Separate's pieces and were left out; where one was the only thing forming a wall, that part is gone |
| `separateDroppedFaces` | warning (`ResolveDiag` with a `reason`): `{body}` has no solids, so Separate made its pieces from its surfaces (shells), and `count` loose faces that belong to none of them were left out; where one was the only thing forming a wall, that part is gone |
| `insertNoBodies` | `insertDocument`: the other document has no visible bodies to insert |
| `insertNothingBuilt` | `insertDocument`: nothing in the other document built |
| `cutOnlyHidden` | warning (`ResolveDiag` with a `reason`): a Cut (extrude, revolve, loft or sweep) removed nothing because the only material it reaches is in bodies that were hidden when it was made; `{body}` is the first of them and `count` how many. Not an error: the feature did what it was told |
| `joinOnlyHidden` | warning (`ResolveDiag` with a `reason`): a Join added a new body instead of merging because the only bodies it reaches were hidden when it was made; `{body}` is the first of them and `count` how many |
| `cutLostProjection` | an extrude Cut removed nothing, and its profile is placed by a projected entity in its sketch whose source no longer resolves (stale in the document, or gone stale in this rebuild's `projectionUpdates`): the entity bounds one of the cut's areas, or is reached from one through the sketch's constraints, not passing through another projected entity. Takes the place of the plain "Cut removed nothing" message, and ends with its advice: reached is not proof the lost edge is why. The app's sentence names the sketch through a `{sketch}` slot it fills from the document (featureErrorText); the reply carries no name |
| `joinPiecesLeftOut` | warning (`ResolveDiag` with a `reason`): a join (Combine join, or a Join-mode extrude, revolve, sweep, loft or thicken) left `count` of the pieces going into it out of `{body}`: they do not touch it, and the debris rule drops a floating solid under 0.1% of the biggest. Counts the solids of the target, the tools, the prism and every body a Join-mode feature fused in (a whole body can go), as the user saw them: a chip an earlier cut left floating in a body, which its own final pass already hid, is not counted; every solid of a body imported whole (`_intact`) is. Not reported: when the join's clean-up (`_unify_body`) refuses its result, the glued original keeps its floating pieces and the final pass drops them later with no warning. The geometry is unchanged; only the word is new. The `reason` says "the joined body" and never names it: the result goes by the target's (or a Join's first hit's) name, which can be the piece that went |
| `sketchPlaneGone` | a sketch names a construction plane (`planeId`) that is not in the document sent: deleted, suppressed or rolled back. Refused, not built at the cached `plane` |
| `sketchPlaneLater` | the same, and the plane comes after the sketch in the timeline |
| `sketchPlaneFailed` | the same, and the plane is there but did not build |
| `sketchNotBuilt` | an extrude, revolve, sweep or loft uses the sketch `feature_ref`, which did not build; the app's sentence names it as its Browser does |
| `sketchGone` | the same, and that sketch is not in the document sent: deleted, suppressed or rolled back. The app's sentence says which, since it holds the whole document |
| `sketchLater` | the same, and that sketch comes after the feature in the timeline |
| `loftHolesDiffer` | the areas of a loft have different numbers of holes, and a loft pairs them one to one |
| `loftTooManyHoles` | the areas of a loft have the same number of holes, but more than the one a loft carries |
| `loftFlat` | the areas of a loft all lie in one plane, so there is no solid to make |
| `loftEmpty` | a loft came back with no volume, for example because it folds back over itself |
| `revolveFlat` | a revolve's axis is square to its sketch, so the profile only spins in its own plane and sweeps no solid. Like the two above, a refused step that would have made a new body keeps that body's number taken, so later bodies keep their ids |
| `distanceLimited` | warning (`ResolveDiag` with a `reason`): a Press/Pull or Offset Face was cut short by the 90% cap (a round face: of its radius, either way; a flat face pushed in: of the body's extent along its normal). `count` faces were limited, the one that moved least went `distance` mm, and `asked` mm was the distance given. Sent only when more than 0.01 mm was cut off. Does not hold back the feature's `selectorUpgrades` |
| `revolveOverTurn` | warning (`ResolveDiag` with a `reason`): a revolve's angle is past a full turn. Whole turns are left out, and `angle` degrees were built |
| `patternOverlap` | warning (`ResolveDiag` with a `reason`): copies of a body pattern land exactly on each other, so its `parts` copies stand in only `count` different places |
| `blendCornerTaken` | a fillet or chamfer failed, and an edge it could not blend runs into a corner the earlier fillet or chamfer `feature_ref` already shaped: at one end of the edge, two or more faces other than the edge's own two belong to that feature (two fillets meeting in a mitre over a tip). Takes the place of OCCT's "try a smaller value", which is little help there: on the measured case only about a tenth of the size builds, while both edges in one feature, or this one first, build at the size asked for. The app's sentence names that feature as its timeline does, through a `{feature}` slot it fills from the document (featureErrorText); the reply carries only the id |
| `blendEdgeNotTwoFaces` | a fillet or chamfer was refused before the kernel was asked: a picked edge is shared by more than two faces of its body (two parts touching along one edge, a non-manifold body) or by one face only (a free edge). OCCT's fillet kills the process on the first kind. The English sentence names the edge by its midpoint; the app's translation carries no slot. The edge is also reported in an `edgeOpFailed` diagnostic (`reason` "non-manifold") so it paints red |
| `faceAmongEdges` | an edge reference holds a FACE selector (up to 0.1.334 the app's "Re-pick face" could store one among a fillet's edges), so which edge was meant cannot be told. Refused rather than bound to the edge nearest the face's point; the feature changed nothing |
| `draftBroken` | a draft was refused because the kernel handed back a broken result for `{body}` (BRepCheck-invalid, no solid, or no volume) while the body going in was sound; seen on a face beside a fillet. Nothing was changed. An already-broken body is not refused by this check. The entry carries `angle`, the draft angle in degrees, which the app's sentence names as `{angle}` |
| `joinPiecesApart` | warning (`ResolveDiag` with a `reason`): a join stamped `joinTouchingOnly` (a Combine join, or a Join-mode extrude, revolve, sweep, loft or thicken made by a build that stamps it) kept `count` pieces in `{body}` that do not touch the rest of it, as pieces of their own. Counts the connected pieces of the result (solids sharing a vertex) that hold none of the material of the bodies joined into: the Combine's target, or the bodies a Join feature took in. A piece one of those bodies already had is not counted. Such a join never drops a piece as debris, so it never raises `joinPiecesLeftOut`; the body is exempt from the final debris pass once it holds more than one solid |
| `textureFaceLost` | warning (`ResolveDiag` with a `reason`, kind `face`, on the Texture's own `feature_id`): a face the texture was put on is no longer on any body that carries the texture, so the texture is left off it. Found when the bodies are meshed, after the build, so it is in the reply's `diagnostics` and never a feature error. A pick that REFUSES there (a `by:"nearest"` point a later feature buried) is reported the same way under its own code, `ambiguousReference` with `at`, and the rebuild no longer fails on it |

**Treat an unrecognised code as unclassified, never as an error.** The set only grows, and
a newer sidecar may emit one this client has not heard of. Codes are added freely; renaming
or removing one is a breaking change.

This table is checked against `sidecar/errors.py` by `sidecar/test_error_codes.py`. An
import's `reference.code` uses a separate set, listed under `import`.

Not every failure carries a code. An absent `code` means "unclassified", not "fine".

**A trap on the chunked path:** `featureError`, `featureErrors` and `diagnostics` ride in
frame 0 of a chunked reply, which carries `"status": "chunk"` and **no `ok` field** — so a
code can arrive on a frame that is neither a success nor a failure.

### Untrusted text

A document is user data, but not all of it was typed by the user: on an import, body names
come from the STEP file's product names, which is to say from whoever made the file. That is
attacker-influenced text the moment someone opens a file they were sent.

**No reply field interpolates document text into prose.** A message that is about a body
carries the literal slot `{body}` where the name would go, and the name rides beside it:

```jsonc
{
  "feature_id": "sh",
  "message": "no face found to shell on {body}",
  "code": "referenceNotFound",
  "body_id": "body3",          // OURS — safe to branch on
  "subject": "Bracket Left"    // UNTRUSTED — the name, display only
}
```

The reader substitutes: resolve `body_id` against the reply's own `bodies`, fall back to
`subject`, then to a neutral phrase. A message with no slot is not about a body and must be
left alone. The frontend's implementation is `src/geometry/featureErrorText.ts`. A consumer
that does not substitute shows the literal `{body}`, which is honest.

Every document-derived string is **control-stripped, whitespace-collapsed and length-capped**
before it leaves (`sidecar/untrusted.py`; 120 chars for a name, 2000 for a message). That
removes bidi overrides and zero-width characters, and guarantees a message is one line.

The fields that carry untrusted text, in full:

| field | source |
|---|---|
| `bodies[].name` | STEP product name, or the document's own assembly node name |
| `featureErrors[].subject`, `featureError.subject`, `error.subject` | a body's or feature's name |
| assembly tree labels (`exportProject`) | STEP product names |

**Contract for an agent-facing consumer** (the read-only MCP layer): wrap each of those in
`untrusted.envelope()` before it reaches a model's context, and never merge one into a
sentence. Sanitising bounds the text; enveloping is what marks where the document's words
start and stop. Note this does not *hide* names from a model — a document reader exposes them
by definition — it makes every occurrence identifiable in one place.

## Ops

### `rebuild`

Rebuilds the document and returns tessellated geometry. Supports two request shapes:

**Full send** (first call, or after a resync):
```jsonc
{ "op": "rebuild", "id": "...", "document": { /* CadDocument */ }, "revision": 1,
  "tolerance": 0.1, "known": { "<bodyId>": "<etag>", ... } }
```

**Delta send** (the sidecar worker already holds a document from a prior full send):
```jsonc
{ "op": "rebuild", "id": "...", "baseRevision": 1, "revision": 2,
  "ops": {
    "length": 5,               // truncate/pad the held feature list to this length
    "set": [[2, { /* feature */ }], ...],  // [index, feature] pairs that changed
    "parameters": { /* optional, only when changed */ },
    "bodyVisibility": { /* optional, only when changed */ }
  },
  "tolerance": 0.1, "known": { "<bodyId>": "<etag>", ... } }
```

`tolerance` defaults to `0.1` server-side if omitted. `known` maps body id -> the etag
of the mesh payload the client already holds, for the per-body cache described below.

Reply `result` is one of:

- **Resync needed** - the worker doesn't hold a document at `baseRevision` (first
  connection, worker respawn, or a missed message): `{ "resync": true }`. The client
  must retry with a full send.
- **Nothing built yet** (e.g. only sketches, no solid): `{ "protocol": 2, "bodies": [], "bbox": null }`.
- **Built** (protocol v2, per-body payloads - see below):
  ```jsonc
  {
    "protocol": 2,
    "bodies": [ /* one entry per live body, full payload or "unchanged" stub */ ],
    "bbox": { "min": [x,y,z], "max": [x,y,z] },
    "diagnostics": [ /* selector resolutions worth reporting; see below */ ],
    "planes": { "<featureId>": { "origin": [x,y,z], "normal": [x,y,z], "xdir": [x,y,z] } }, // optional
    "selectorUpgrades": [ /* picks the client should rewrite; see below */ ],  // optional
    "featureError": { "message": "...", "feature_id": "..." },   // optional
    "featureErrors": [ { "message": "...", "feature_id": "..." }, ... ]  // optional
  }
  ```
  `planes` carries the placement the rebuild actually USED for every `face`-anchored
  sketch and datum plane (GH #52) — the feature's own `plane` is only the cache written
  when it was last edited, and the sidecar re-derives the frame from the resolved face
  each rebuild. A datum's entry is its FINAL placement, with `offset` already applied.
  A datum re-derived from its references is in it too: a midplane (`between`), a plane
  at an angle (`hinge`), a plane normal to an edge (`normalTo`), and one through three
  points (`throughPoints`) or two edges (`throughLines`). Other features with
  no `face` are absent; a client with no entry must fall back to the document's cached
  plane. It is read off the datum registry at the END of the build, so it is complete on
  a checkpoint-resume too, and it rides on the reply of a build that made no body.
  `featureError`/`featureErrors` are present only when one or more features failed and
  were recorded as no-ops; the geometry that *did* build is still returned (a failing
  feature never blanks the whole model). `featureError` is the most-downstream failure,
  for a single-line banner; `featureErrors` carries all of them. Each entry may also
  carry `code`, `body_id` and `subject` (see **Untrusted text** below), and `count` and
  `parts`: integers a coded sentence counts, which its translation takes as `{count}`
  (it also picks the plural form) and `{parts}`, `feature_ref`: the id of another
  feature the sentence is about (`blendCornerTaken`, `sketchNotBuilt`), which the app names in a `{feature}` slot,
  and `angle`: degrees the sentence names (`draftBroken`), its translation's `{angle}`.

  `diagnostics` is omitted when empty, but when present it is **complete for the whole
  document** — an incrementally-resumed rebuild replays the diagnostics of its cached
  prefix rather than reporting only the features it re-ran. Clients may rely on that:
  the "Re-pick face" repair is offered only when the build carries an `ambiguous
  nearest pick` entry, so a partial array would silently withdraw a repair path on
  exactly the documents that need it. (Before 0.1.70 the array *was* partial — a
  resumed build re-reported every error with zero diagnostics.) One exception: the
  lossy-match note ("The saved reference is no longer a close match...") of a pick
  that the same reply offers a `refresh` for (below) is left out, because the reply
  is repairing the reference it describes.

  `selectorUpgrades` (omitted when empty) lists picks the client should rewrite in its
  document. It comes from a rebuild only (not `computeAll`, exports or the other ops).
  Three shapes:
  - **Upgrade** `{ feature, field, index?, point, kind, fp, body? }`: a `by:"nearest"`
    pick at `point` bound one clear winner; replace it with
    `{ kind, by:"match", fp, body? }`. `body` is the body the face was taken from (an
    up-to target can sit on any body). Apply it only while the selector is still
    `by:"nearest"` at exactly `point`.
  - **Refresh** `{ feature, field, index?, kind, fp, refresh: true, old }`: a `by:"match"`
    pick bound one clear winner, but only marginally (the lossy-match note). Replace
    only its `fp` with `fp` and keep everything else (`nth`, `body`). Apply it only while
    the selector is still `by:"match"` on a fingerprint equal to `old` (compare the
    values, not the key order).
  - **Region point** `{ feature, field, index?, kind: "region", refresh: true, old, to }`:
    the stored area point of an extrude, a revolve or a sweep (`field` `regions`, with
    `index`, or an extrude's legacy `region`) lay outside the cell its `regionEntities` named, and those ids alone named
    exactly one cell. `to` is a point inside that cell now. Replace the point with `to`
    only while it still equals `old` exactly. Its `regionRebound` note is left out of
    `diagnostics` in the reply that offers it. Not offered when the ids name several
    cells or none (the point still decides there, and the note shows), nor on or after
    the first red feature. A warm checkpoint that holds such a note is resumed before
    that feature, so a reopened document is offered it too.
  - **Plane cache** `{ feature, field: "plane", kind: "plane", refresh: true, old, to }`:
    a datum plane on a body edge (a Plane at Angle about an edge, a Plane Normal to
    Edge on one) reads its cached `plane` as its side and its start, so the cache
    follows what the plane bound. So does one through points or lines, which reads it as
    the side it faces. `to` is the plane as built (for a normal plane, the
    plane at its start, along 0). Replace `plane` with `to` only while it still equals
    `old`. Offered only when `to` differs from the cache, and on the same terms as an
    upgrade (no diagnostic of the plane's own, before the first red feature).

  A pick nested inside a field (a datum plane's `hinge.edge` and `normalTo.edge`, or
  the edges its points and lines name) comes as an upgrade or a refresh with `path` as
  well, the keys from the feature down to the selector (`["hinge", "edge"]`), and
  `field` is `path[0]`. A number in it is a place in a list
  (`["throughPoints", 2, "edge"]`, `["hinge", "points", 0, "edge"]`): keep the list a
  list. A body corner is `{kind: "vertex", edge, end}`, its `end` counted along the
  `dir` of `edge.fp` (end 1 the further one), and its refresh keeps `dir` running the
  way `old`'s does, so `end` stays right. A client
  that reads no `path` finds no selector at `field` and leaves the offer alone.
  Unlike a top-level refresh, a nested one is NOT offered while the plane has a
  diagnostic of its own (such as `planeStartUnsure`, a normal plane unsure which end
  of its edge it starts at, or `planeCornerUnsure`, a plane unsure which end of an edge
  its corner is): the plane reads its edge's fingerprint `mid` together
  with its cache, so both are refreshed together or not at all. Nor while its pick
  bound a different kind of curve than it was saved on (an arc's fingerprint on a
  line, as when the fillet that made the arc is suppressed): its lossy note shows
  instead, and the pick finds the arc again when the fillet is back.

  `field` is one of `edges` (fillet, chamfer), `face` and `upTo` (press-pull), `upTo`
  (extrude), `face` (deleteFace), `faces` (shell, offsetFace, thicken, draft); `index`
  is present when the field holds a list; `hinge`, `normalTo`, `throughPoints`
  and `throughLines` (datumPlane, with `path`), and `plane` (a plane cache). Sketch, datum-plane, split and Plane at Angle
  reference (`angleFrom.face`) face anchors are never offered. **Before the first red feature:** a feature is offered only when
  it built with no error and comes before the first feature that failed in this build.
  An upgrade also needs the feature to have no diagnostic of its own (a lossy-match
  note does not count); a refresh does not, because it only records the clear winner
  the pick already bound (a tie on a sibling pick keeps its own note). A feature after a red one was built on a model that may not be the one
  the user means, so its picks are never cemented. An error that names no feature
  offers nothing at all. A tied pick is never offered; it stays `by:"nearest"`.

  The sidecar cannot tell a preview build from a commit, so the client decides: the app
  applies these only from a reply to a build that had no preview open and that no edit
  overtook (no rebuild queued or pending behind it, the same feature objects as were
  sent), as a write that adds no undo step and leaves a clean document clean. An offer
  that is not applied is made again: a rebuild that would resume past an offered
  feature without resolving it (the same document again, or reopened on a warm
  checkpoint whose replayed diagnostics carry the lossy-match note) is resumed no
  deeper than that feature. A feature that was offered nothing (a tie, a red feature)
  costs that shallower resume once per worker, not on every build.
- **Fatal** - nothing built at all: `{ "error": { "message": "...", "feature_id": "..." } }`.
- **Stalled worker** - one operation ran past the stall timeout (`STALL_TIMEOUT` in
  `server.py`, 180 s of no build progress) and the progress frames could not be delivered. While they can, the worker is
  left alone and each frame carries `stalled` instead, so the user decides (see "Progress
  frames"). Otherwise the sidecar kills and respawns the geometry worker and returns
  `{ "error": { "message": "one operation stalled for over N s - the geometry kernel was restarted; progress up to the last checkpoint is kept" } }`.
- **Crashed worker**: `{ "error": { "message": "the geometry kernel crashed on this operation" } }`.
- **Stopped by another operation** - the worker was killed for another connection's
  cancel, stall or timeout while this op ran or waited behind it:
  `{ "error": { "message": "stopped because another operation was cancelled, try again", "code": "stoppedByOther" } }`.

#### Per-body payload (protocol v2)

Each entry in `bodies` is either an **unchanged stub**:
```jsonc
{ "id": "b1", "name": "Body1", "etag": "3f9a...", "unchanged": true }
```
or a **full payload**, when the client's `known` etag for that body is stale or absent:
```jsonc
{
  "id": "b1", "name": "Body1", "etag": "3f9a...",
  "positions": [ /* flat float array, xyz per vertex */ ],
  "indices": [ /* flat triangle index array */ ],
  "faceIds": [ /* per-triangle face id, local to this body */ ],
  "faceOwners": [ /* per-face owner id or null, for feature highlighting */ ],
  "edges": [ { "points": [...], "body": "b1" }, ... ],
  "faceCount": 12
}
```
Both forms can carry three identity fields, taken from the envelope (never the cached
mesh) because they change without the geometry: `nodeRef` (`"<importFeatureId>/<nodeIndex>"`,
the imported assembly node a body came from), `pieceOf` (`["body114", 2]`: a piece a
split made, the body it came from and its number, which the app uses to show a piece of a
renamed body as "<rename> (2)") and `lineage` (`["f2/0", "f9/0"]`: where the body comes
from).

**Body lineage.** A body `id` is a creation counter (`body2` is the second body the build
made), so it names another body once an earlier feature makes one more or one fewer.
`lineage` stays with the body. Each key is `"<featureId>/<n>"`, the n-th body that feature
made. A body joined from others (a Join extrude, a Combine join that consumes its tools)
holds the keys of all of them, then its own. A piece a Split or a Separate made holds
every key of the whole body, then `"<the body's first key>><featureId>/<pieceNumber>"`.
Mirror, the body patterns, Scale and Simplify Mesh store the lineage of the body they were
made on as `bodyLineage`, beside `body` (the id it had then). With `bodyLineage`, the
sidecar works on the one body that holds more of those keys than any other, whatever its
id; the feature fails in words when no body holds any (the body is gone) or several tie
(it was cut into pieces). With `body` alone it goes by the id, and with neither it takes
the newest body, as every such feature saved before the fields existed.

The client (`Geometry.assemble()` in `src/geometry/client.ts`) keeps the last full
payload per body id and merges stubs + full payloads into one flat mesh (vertex/index/
faceId offsets rebased per body), reproducing the pre-v2 single-mesh `RebuildReply`
shape for the rest of the app. If a stub's etag doesn't match anything the client is
holding (e.g. state lost across a worker respawn), `assemble()` returns `null` and the
client resyncs with one full request.

### `computeAll`

MCAD-style "Compute All": bypasses every cache layer (the sidecar's RAM prefix cache,
mesh cache, and disk checkpoints/blobs) before doing one cold full rebuild. Always a
full send, never a delta:

```jsonc
{ "op": "computeAll", "id": "...", "document": { /* CadDocument */ }, "revision": 2, "tolerance": 0.1 }
```

Reply shape is identical to `rebuild`'s built/fatal cases above (protocol v2, no
resync case since this is always a full send). Streams the same progress frames.

### `export`

Rebuilds (from the warm in-worker cache, not a cold rebuild) and writes one file.

```jsonc
{ "op": "export", "id": "...", "document": { /* CadDocument */ }, "format": "step" | "stl" | "3mf" | "glb",
  "path": "/abs/path/out.step", "body": "<bodyId>", "separate": false,
  "palette": [ /* as in exportProject */ ], "bodyColors": { "<bodyId>": 0 },
  "appearance": { "<bodyId>": { "color": "#rrggbb", /* ... */ } },
  "bodyNames": { "<bodyId>": "Lid" } }
```

`body` (export just one body) and `separate` (write every body to its own file) are
optional. `separate` creates a folder named like `path` without its extension and writes
`<name>.<ext>` files into it; it refuses when that folder already exists, so it never
overwrites. Bodies hidden in the document (`bodyVisibility[id] === false`) are left out
unless `body` names one. `palette`, `bodyColors` and `appearance` are read only for `glb`,
which keeps every body separate with its name and colour (`appearance` wins over the
palette colour). `bodyNames` is the names on screen: `separate` files, STEP products and GLB
nodes use them, and a body without one keeps its built name. Names are untrusted text, so a
file name drops what Windows, macOS or Linux refuses and two alike get `_2`, `_3`. Reply:

```jsonc
{ "path": "/abs/path/out.step" }                 // default / single-body
{ "path": "/abs/path/out", "paths": ["...", "..."] }  // separate: the folder, and each file
{ "path": "...", "warnings": [{ "message": "...", "feature_id": "..." }] }  // some features failed but others built
```

Export is "export what built": a feature failure never blocks exporting the bodies that
did build. It is a hard `{ "error": {...} }` when there is nothing to write (no live body, or
every one of them hidden). Reference scans (`meshOnly` imports) are left out of a STEP file,
with a warning, and when nothing else is left to write the STEP export is an error.

`warnings` carries two kinds of entry. One WITH a `feature_id` key (built by `_err_entry`,
so it may also carry `code`, `body_id`, `subject`, `count`, `parts`, `feature_ref`, `angle`, and the id may be
`null`) is a feature that failed: its geometry is missing from the file. One WITHOUT is a
note about a file that was written in full: `{ "message": "..." }` only (unmatched edges,
a very dense mesh, texture a STEP file cannot carry). The frontend tells them apart by that
key (`src/io/exportReport.ts`), so a note must never carry `feature_id`.

### `exportProject`

Rebuilds and writes an OrcaSlicer-format project 3MF (one object per body, palette slot
-> extruder mapping), via `sidecar/project3mf.py`.

```jsonc
{ "op": "exportProject", "id": "...", "document": { /* CadDocument */ },
  "path": "/abs/path/out.3mf",
  "palette": [ { "name": "...", "color": "#rrggbb", "material": "..." } ],
  "bodyColors": { "<bodyId>": 0 },
  "bodyNames": { "<bodyId>": "Bracket" },
  "settings": { /* written into the 3MF verbatim, capped at 256 KiB JSON */ } }
```

`palette`/`bodyColors`/`bodyNames`/`settings` are all optional (default to empty).
`settings` failing the size/type check replies `{ "error": { "message": "exportProject: bad settings" } }`
before any rebuild runs. Otherwise the reply matches `export`'s shape (`path` +
optional `warnings`).

### `interference`

Pairwise interference (clash) check among the document's live bodies.

```jsonc
{ "op": "interference", "id": "...", "document": { /* CadDocument */ } }
```

Reply:
```jsonc
{ "pairs": [
  { "a": "<bodyId>", "b": "<bodyId>", "aName": "...", "bName": "...",
    "volume": 12.34, "bbox": { "min": [x,y,z], "max": [x,y,z] } }
] }
```
One entry per pair whose boolean intersection volume exceeds a small epsilon. A cheap
bounding-box reject skips most pairs before the (crashable) boolean intersection runs.

### `import`

Reads an external geometry file (STEP, BREP, STL, 3MF, OBJ or GLB) and returns the fields
of an `import` feature. Path-based: the sidecar reads the file directly, the frontend never
ships file bytes over the socket. The geometry goes into the blob store and the reply names
it by content hash (`geom`); only documents from before that store carry an inline `brep`.

```jsonc
{ "op": "import", "id": "...", "path": "/abs/path/in.step",
  "format": "step" | "brep" | "stl" | "3mf" | "obj" | "glb",   // "stp" is read as "step"
  "cache": true,       // optional: answer from the result cache when it can (see below)
  "preview": true }    // optional: send the bare mesh first, as a `preview` frame
```

Reply (the client's `ImportWire`):
```jsonc
{
  // always
  "geom": "<blob hash>", "name": "bracket", "solid": true, "faces": 42,
  // where it came from
  "sourceHash": "<sha256 of the file>", "importerVersion": 3,
  "sourceEmbedded": true,          // a copy of a mesh file was kept for the document
  "sourceNotEmbedded": { "bytes": 0, "limit": 50331648 },  // instead: a mesh past that limit
  "cached": true,                  // this reply came from the result cache
  // a STEP assembly
  "nodes": [ { "name": "...", "parent": null, "color": "#rrggbb" } ],
  "parts": [ { "node": 1, "faces": 6 } ],
  // the file's own colour (GLB, or a coloured 3MF)
  "color": "#rrggbb",
  // mesh formats only
  "fitted": 3, "faceted": 0,       // faces that are now real curves / still raw facets
  "fitSkipped": "checks",          // why recognition was dropped
  "fitOffMm": 0.21,                // how far off the mesh the refused fit was (`offMesh`)
  "importCheck": { /* the import gate's record */ },
  "reference": { "why": "...", /* counts */ },
  "meshOnly": true, "triangles": 200000,
  "keepCavities": true, "noUnify": true
}
```
Everything after the first line is present only when it applies.

- **`meshOnly`, `keepCavities` and `noUnify` decide how the feature rebuilds**, so a client
  must store them on the feature. `meshOnly` says the blob is a mesh, not a BREP (a
  reference scan, with `faces: 0` and `solid: false`).
- **`reference`** is present when the import became read-only reference geometry instead of
  an editable body. `why` is one of `tooManyTriangles`, `tooManyFaces`,
  `tooManyTotalFaces`, `tooManyFacetDirections`, `notWatertight`, `unmerged`,
  `failedToBuildSolid`, `failedCheck` or `workerCrashed`. The counts beside it
  (`triangles`, `faces`, `limit`, `bodies`, `bodyIndex`, `bodyCount`, `directions`) depend
  on the reason.
- **`failedCheck`** carries `item`, `code` and sometimes `dVertMax`: which check of the
  import gate (`sidecar/import_gate.py`) refused the last attempt. Its codes are
  `checkInvalid`, `checkSlit`, `checkPointLoop`, `checkOffMesh`, `checkFacetOff`,
  `checkSurfaceOff`, `checkLooseTolerance`, `checkOpened`, `checkLostPart`,
  `checkEmptySolid`, `checkInsideOut`, `checkInsideOutside`, `checkVolume` and
  `checkError`. They are never on an error object.
- **`importCheck`** says which attempt was kept (`rung`, `step`), what was measured and every
  refused attempt. It is for reporting and is not stored in the document.
- **The result cache** is keyed on the file's sha256, the format and the importer's own
  code, so the same file imported again is answered at once. A cached reply takes its
  `name` from the path of the request, not from the file it was first made for, and a
  reference scan that records a failed solid build (`failedToBuildSolid`,
  `workerCrashed`) is never cached.
- **`format` picks the reader** for STL, 3MF and OBJ, not the extension of `path`, which
  may be in any case or missing (`plate.3mf`, `PLATE.3MF` and `plate.dat` read alike when
  the request says `"3mf"`).
- **A 3MF is built as the file places it**: one body per `<build><item>` and per
  `<component>` under it, each with its transform, in millimetres whatever the model's
  `unit`. A mesh no build item reaches is not imported; when the build places nothing,
  every mesh is taken once. A mirroring transform has its winding turned back. A
  component graph of more than 50,000 placements or 32 levels, objects that contain each
  other, and a component whose `p:path` is not a part of the package are refused with a
  message, before lib3mf reads the file (`sidecar/scan3mf.py`).

A mesh over 150,000 triangles comes in as a reference scan (STL, OBJ, 3MF) up to 3,000,000;
a GLB over 150,000 is refused. A failure is `{ "error": { "message": "..." } }`, with
`badRequest` for an unknown format. If the worker dies during an import the sidecar tries
again with the step that can crash left out (not for BREP, which has none), and a mesh
falls back to a reference scan.

An import has a budget sized from the file. Past it the worker is not killed while the app
is listening: the frames carry `stalled` and the app asks (see `wait`).

### `reimport`

"Update import from source": the same import again with the current importer, from the copy
embedded in the document or, without one, from the path.

```jsonc
{ "op": "reimport", "id": "...", "format": "stl",
  "sourceHash": "<sha256>", "path": "/abs/path/in.stl", "name": "bracket" }  // all optional
```

Reply: the `import` reply plus `from` (`"embedded"` or `"path"`) and, when the file at the
path is no longer the one `sourceHash` names, `sourceChanged: true`. `name` is returned as
given, since an embedded copy's file name is its hash. With neither a copy nor a readable
file the reply is `{ "missing": true }`, which is not an error. The result cache is always
consulted, and no `preview` frame is sent.

### `compareImport`

What an updated import would change, before anything is applied. Builds the document twice,
as it is and with the import's fields replaced, and compares every feature from the import on.

```jsonc
{ "op": "compareImport", "id": "...", "document": { /* CadDocument */ },
  "featureId": "f1", "patch": { "geom": "<blob hash>", "meshOnly": null } }
```

`patch` holds the fields to replace; a `null` removes the field. Reply:
```jsonc
{ "rows": [ { "id": "f4", "type": "chamfer", "verdict": "same" | "changed" | "broken" | "fixed",
              "before": { "bodies": 1, "faces": 12, "volume": 1000.0, "owned": 2, "shaky": 0,
                          "box": [-5, -5, 0, 5, 5, 10], "centre": [0, 0, 5], "error": null },
              "after": { /* the same fields */ } } ],
  "summary": { "same": 1, "changed": 0, "broken": 0, "fixed": 0 } }
```
`bodies`, `faces` and `volume` are the whole model's after that feature, `owned` counts the
faces attributed to it, `shaky` its diagnostics, and `error` is `{message, code?}` or null.
`box` is the model's bounding box `[minX, minY, minZ, maxX, maxY, maxZ]` in mm (reference
scans included) and `centre` the centre of mass of its solids; each is null when there is
nothing to place. They are part of the verdict: an update that only moves the parts (a 3MF
whose build transforms are now honoured) reads `changed`, never `same`.

### `insertDocument`

Insert > Part from File: builds ANOTHER document and packs its visible bodies as the
payload for an ordinary `import` feature, exactly the shape an assembly STEP import
produces (a flat blob whose top-level child i is part i, plus `nodes`/`parts`).

```jsonc
{ "op": "insertDocument", "id": "...",
  "document": { /* the OTHER document as the app builds it: rollback, suppression
                   and bodyVisibility applied (store.ts savedBuildDocument) */ },
  "name": "M3 standoff" }   // optional: labels the tree root (or the one body)
```

Reply:
```jsonc
{ "geom": "<blob hash>", "name": "M3 standoff", "solid": true, "faces": 12,
  "nodes": [ { "name": "M3 standoff", "parent": null },
             { "name": "Body1", "parent": 0 }, { "name": "Body2", "parent": 0 } ],
  "parts": [ { "node": 1, "faces": 6, "intact": true }, { "node": 2, "faces": 6 } ],
  "bodies": ["body1", "body2"],          // the source body behind each part, NOT persisted
  "pieceOf": { "body2": ["body1", 2] },  // split lineage of every body built, NOT persisted
  "failed": 1,                           // features of that document that did not build
  "appearanceLost": 1 }                  // bodies whose texture / text colour stays behind
```
`intact: true` (persisted on the part row) builds the part without a second debris pass:
it is the other document's body exactly as that document showed it, and the pass would
delete the small pieces of an assembly kept whole there. Written only on a part of
several solids (the pass cannot change a one-solid part, and the flag would exempt it
from later cuts' chip clean-up for good). Absent on every other import.
A single visible body is its own root (one node, named `name`). Hidden bodies
(`bodyVisibility[id] === false`) are left out. `failed` and `appearanceLost` are omitted
when zero. Built with `readonly=True`, so the open document's warm cache is untouched.
Refuses with `insertNoBodies` (nothing visible) or `insertNothingBuilt` (nothing built);
neither carries a `feature_id`, since one would name a feature of the other document.
`nodes[].name` is untrusted text, as on any import. Budgeted like `export`.

### `massProperties`

Exact kernel mass properties per body plus a document total. **Not the same numbers the
viewport can derive:** the display tessellation is exact on planar bodies and under-reports
every curved one — measured at −0.97% on a cylinder and −1.43% on a sphere.

```jsonc
{ "op": "massProperties", "id": "...",
  "document": { /* CadDocument */ },
  "bodies": ["body1"],   // optional; omitted = every live body
  "checks": true,        // optional, default false
  "prefix": true }       // optional, default false — see below
```

Reply:
```jsonc
{ "units": "mm", "counting": "build123d", "bboxSource": "mesh",
  "bodies": [
    { "id": "body1", "name": "Sphere", "measured": true,
      "volume": 4188.79, "area": 1256.64, "com": [0,0,0],
      "bbox": { "min": [x,y,z], "max": [x,y,z] },
      "counts": { "solids":1, "shells":1, "faces":1, "edges":1, "vertices":2 },
      "valid": true, "watertight": true },        // ONLY when checks:true
    { "id": "body4", "measured": false, "reason": "no solid" }
  ],
  "total": { "bodies": 1, "volume": 0, "area": 0, "com": null, "bbox": null, "counts": {} },
  "unknown": ["bodyNope"],   // requested ids that matched nothing — reported, not fatal
  "warnings": [ { "message": "...", "feature_id": "...", "code": "..." } ] }
```

Things that are **not guessable** and that change what the numbers mean:

- **An unmeasurable body carries no numeric fields at all**, not zeros. `reason` is one of
  `feature failed`, `empty`, `no solid`, `open shell`. Absent and zero are different answers.
- `open shell` means the body IS a solid by topology but no shell of it closes, so there is
  no volume to integrate. It is reported rather than measured because the alternative was a
  fabricated `volume: 0.0` with a centre of mass outside the body's own bounding box — the
  volume integration skips non-closed shells, leaving the centre at its untouched reference
  point, the origin. Common on imported STEP; such a body's surface **area** is real but is
  not reported, because a partially-numeric record is worse than an honest refusal.
- `total.bodies` counts only the bodies that were **measured**, so it can be lower than
  the number asked about.
- `total.com` is **null** when the total volume is zero — there is nothing to weight the
  mean by. It is a volume-weighted mean, not an average of the per-body centres.
- A per-body `bbox` is **null** when the body has no publishable extent: no triangulation,
  or unbounded geometry. Such bodies are left out of the `total.bbox` union rather than
  dragging it to OCCT's 1e100.
- `counting: "build123d"` — counts follow what a **selector can address**, which excludes
  degenerate edges. A sphere is 1 face and 1 edge here; raw topology would say 3 edges.
- `bboxSource: "mesh"` — the box comes from the triangulation, so it is **conservative:
  never tighter than exact**, and it agrees with the rebuild's own bbox. It falls back to
  a looser box on a body with no triangulation in the current worker.
- `checks` also buys `watertight`, which is a computed answer (every face in a shell, no
  free edges), not the stored closed-flag — that flag goes stale on imported STEP.

A failed feature does not refuse the call: only a document where **nothing built at all**
is a hard error. Everything that did build is measured, and the failures appear in
`warnings`.

### `prefix` — on `massProperties` and `query`

Both ops rebuild the document to answer, and by default they leave that rebuild **cached**,
so the next call against the same model is nearly free. Set `"prefix": true` when the
`document` you are sending is a **truncated timeline** rather than the whole thing — say,
measuring the model as it stood at feature 12.

Caching a truncated document is what makes the *next* full rebuild slow: the cache would
then describe only the prefix, and a rebuild of the unchanged whole document resumes from
the cut point instead of the tip.

**Only you know which you are holding** — the sidecar receives a feature list either way and
cannot tell a prefix from a complete model. Getting this wrong is not corrupting; it costs
one slower rebuild.

Measured on a 3,066-body assembly: two consecutive queries with a cold cache took 45.2 s and
44.2 s (the first did not help the second). After the cache was warm, the same query took
0.31 s and then 0.10 s. **Note this does not speed up `massProperties` itself** — its ~86 s
is the measurement work, not the rebuild, and caching cannot touch that.

### `query`

Which faces or edges match a description. Returns references that can be **stored**: each
carries a `by:"match"` selector the caller can persist verbatim and re-resolve later.

```jsonc
{ "op": "query", "id": "...", "document": { /* CadDocument */ },
  "items": [ {
    "id": "q1",
    "kind": "face",                 // REQUIRED: "face" | "edge"
    "body": "body1",                // optional when the document has one body
    "sel": { /* Selector | Selector[] */ },   // optional: resolve first
    "where": { "surface": "plane", "area": { "min": 50, "max": 400 },
               "normal": { "dir": [0,0,1], "tol": 0.02 },
               "radius": { "min": 2, "max": 6 },
               "within": { "min": [-10,-10,0], "max": [10,10,20] },
               "createdBy": "f7" },
    // EDGE keys instead: curve | length | dir | radius | within
    "limit": 200, "expect": 4 } ],
  "prefix": false }               // optional — see `prefix` under massProperties
```

Reply:
```jsonc
{ "results": [
  { "index": 0, "id": "q1", "ok": true, "count": 6,
    "entities": [ { "body": "body1",
                    "sel": { "kind": "face", "by": "match", "fp": { /* ... */ } },
                    "createdBy": "f7" } ],
    "diagnostics": [] },
  { "index": 1, "id": "q2", "ok": false, "code": "expectFailed",
    "error": "expected exactly 4 faces, matched 6", "count": 6, "entities": [] }
] }
```

- **`count` is the TRUE pre-limit total.** `count > entities.length` is itself the
  truncation signal; there is no separate flag.
- **`strict` (default TRUE) judges what a `by:"match"` selector resolved to.** That
  selector is a nearest-neighbour search that always returns its best candidate, so
  without this it cannot fail — a fingerprint for a 394 mm² face sent with the wrong body
  came back as a 14 mm² face 30 mm away, `ok:true`, `expect:1` satisfied. An implausible
  answer is now refused with `code:"matchImplausible"` and a `candidateFps` entry showing
  what it would have returned. Send `"strict": false` for the old behaviour.
- **Every result carries `match`**, on success too, so the judgement is legible either
  way: `{judged: true, dist, posRel, sizeRatio, classMismatch?, tied?, implausible?}`.
  `{judged: false}` means no identity was claimed — a `where`-only item, or
  `by:"normal"|"axis"|"all"`, which return a SET with an honest `count` and have no single
  entity to be wrong about. Under `strict: false` an implausible answer still reports
  `implausible`; it just is not acted on.
- The invariants are **scale-relative**, not a threshold on match cost: a wrong surface
  class, a centroid more than **2× the part's own bbox diagonal** away, a size differing by
  **10× on a match that ALSO moved**, or a tie that nothing disambiguated. The size rule is
  a conjunction on purpose — area is a squared quantity, so 10× area is only 3.16× linear
  (a rib going 2 mm → 7 mm), and judging size alone refused ordinary in-place resizes that
  had resolved perfectly. Cost is deliberately not used: over the frozen selector corpus,
  refusing above the resolver's `ACCEPT_MAX` would reject **79.4% of correct resolutions**,
  and the known-bad cases score *below* the median correct one.
- **`by:"ofFace"` and `by:"tangentChain"` are judged too**, on their INNER reference (the
  face whose edges are wanted, the seed edge of the chain), and report `match.via`. Without
  that, rewriting `by:"match"` as `by:"ofFace"` turned the gate off.
- **Known limits of the judgement, stated so you do not over-trust it:** it compares the
  fingerprint you sent against the one that came back, so it cannot see that a *better*
  candidate existed. A self-contradictory fingerprint — a centroid belonging to one face
  with the normal of another — resolves to a third face and passes with a clean `match`.
  `by:"nearest"` is not judged at all. And on a tie, `candidateFps` carries only the winner;
  the losing candidates are not enumerable at this layer.
- `where` keys combine as **AND**. `sel` is applied **before** `where`.
- **The selector goes inside `sel`, and only its own keys.** A `by`/`dir`/`fp`/… written on
  the item itself is refused (it used to leave `sel` unset, which matched every entity with
  `ok:true`), and so is a key inside `sel` its form does not read: beyond `kind`, `by` and
  `body`, `normal` reads `dir`/`deg`/`tol`, `nearest` `point`/`nth`, `match` `fp`/`nth`,
  `axis` `axis`, `ofFace` `face`, `tangentChain` `seed`. Checked here only, never on a
  saved document's selectors at rebuild.
- `ofFace`'s `face` and `tangentChain`'s `seed` take a bare fingerprint (what a saved
  document holds) or the whole `{kind, by:"match", fp}` reference this op returns.
- **`normal` matches PLANAR faces only.** A single direction is meaningless on a curved
  face — a cylinder lying on its side reports "up" at one point of its surface, which is
  why a part whose text sits on a barrel cannot be found by any direction query at all.
- **`normal` tolerance: use `deg`.** `{"dir": [0,0,1], "deg": 5}` is a half-angle, which is
  what a caller almost always means. The older `{"tol": ...}` is a **cosine deviation**
  (`1 - dot`), not an angle: `deg 5` is `tol 0.0038`. Because `1 - dot` never exceeds 2, a
  degree-shaped `tol: 5` used to accept the ANTIPODAL face — "facing up" and "facing down"
  returned the same set. A `tol` above 1.0 is now refused with `badRequest` for that reason.
  Give one or the other, never both. Omitting both uses the resolver's tuned `ANG_TOL`
  (0.02, ~11.5°).
- **Combine `normal` with `area` on any part carrying text or texture.** Those features
  produce hundreds of tiny faces, and a bare direction query drowns in them. Measured on a
  real 158-face part: asking for upward planar faces returned **13, of which 11 were
  0.33–0.36 mm² glyph faces**. Adding `"area": {"min": 1.0}` cut it to 3, significant face
  first. This is not a defect in the predicate — it is what a model with text on it
  genuinely looks like. Note the 1661 mm² face in that example is the part's **cavity
  floor**, not its lettering: this filter makes a flooded part readable, it does not find
  text. (That part's text is on a cylinder, so no `normal` query reaches it.)
- **Two faces can legitimately share a direction.** On a hollowed part the outer rim and the
  inner cavity floor both face up, and no direction predicate separates them — a real limit,
  not a bug. Separate them by `area`, by `within` on the centroid, or by `createdBy` — but
  note `createdBy` is the LAST MODIFIER, so on a part edited after shelling the inner face
  belongs to that later feature, not to the shell.
- Edge `dir` is **sign-normalised**: `[0,0,1]` and `[0,0,-1]` select the same edges. It
  takes a bare vector and has no tolerance of its own.
- `createdBy` is **faces only** (refused for edges), and is **last-modifier, not creator** —
  any re-keyed face is attributed to the feature that last touched it.
- **Unknown predicate values are refused**, not answered with zero. `surface` and `curve`
  have closed alphabets (see above); `surface: "Plane"` is a `badRequest`, because
  `ok:true, count:0` would read as "no such face exists".
- **`diagnostics` is only as good as what the resolver chose to record**, and it is empty in
  two very different situations: a confident resolution, and a resolution nothing thought to
  question. For `by:"match"` in particular an empty `diagnostics` is NOT a guarantee that
  the right entity was found — that selector always returns its best candidate. A lossy
  match is passed through WITH its diagnostic rather than refused: this op is read-only
  inspection, so "this reference went ambiguous, show me the candidates" is a supported use.
  When a resolution IS refused, the diagnostics still ride along, carrying `candidateFps`
  to re-pick from.
- **One bad item never fails the call.** Indices stay aligned with the request.
- **`expect` takes an integer or an object.** `expect: 6` asserts the count.
  `expect: {count: 1, area: {min: 390, max: 410}}` asserts the count AND requires every
  matched entity to satisfy the remaining keys, which are ordinary `where` predicates.
  Both are judged on everything the item matched (`count`), never on the `limit`-cut
  `entities` list, so the answer does not change with `limit` or with how much of the
  request's entity total earlier items used.
  Prefer the object form for an identity claim: `expect: 1` against a `by:"match"` is a
  **tautology**, because that selector always resolves exactly one — it asserts cardinality
  and is silent about which entity you got. A miss returns `ok:false` with
  `code:"expectFailed"` and still reports what it found.
- Bounded: at most 64 items, `limit` 1..5000 (default 200; `0` is refused, not read as
  the default), and a **total of 5000 entities across
  the whole request** — per-item limits multiply, and this op replies on a path with no
  outbound frame-size guard. There is also a wall-clock budget; items that run past it
  return `code:"budgetExhausted"` with their partial results.

### `projectGeometry`

Projects 3D sources (body edges, face boundaries, cross-sketch curves, whole-body
silhouettes) onto a sketch plane. `document` is the frontend-truncated timeline **prefix**
for that sketch.

```jsonc
{ "op": "projectGeometry", "id": "...", "document": {...}, "plane": {...},
  "sources": [ /* ProjectedSource */ ] }
```

Reply: `{ "results": [ { "source_index": 0, "ok": true,
                         "curves": [ { "fp": {...}, "curve": {...} } ] } ] }`.
Per-source containment; resolution is **strict** (a missing body, a zero-edge or
low-confidence match is a per-source error, because this authors a persistent reference).
Read-only: it never disturbs the rebuild cache.

### `listFonts`

`{ "op": "listFonts", "id": "..." }` → `{ "families": ["DejaVu Sans", ...] }`. The sidecar
owns fonts so that preview outlines match the extruded solid exactly.

### `tessellateText`

Per-glyph 2D outlines for a sketch text entity, for preview.

```jsonc
{ "op": "tessellateText", "id": "...", "entity": {...}, "pathEntity": {...} }
```
Reply: `{ "faces": [ { "outer": [[x,y], ...], "holes": [[[x,y], ...]] } ] }`.

### `migrateGeometry`

One-way v4 → v5: turns a pre-container document's inline base64 BREP into blobs in the
durable store.

```jsonc
{ "op": "migrateGeometry", "id": "...", "items": [ { "id": "im", "brep": "..." } ] }
```
Reply: `{ "items": [ { "id": "im", "geom": "<content hash>" } ], "failed": [...] }`.
**Best-effort by design** — the document keeps its inline copy, so a failure costs nothing.

### `cancel`

`{ "op": "cancel", "id": "...", "target": "<request id>" }`. Answered on the read path, so
it is never queued behind the job it is cancelling.

Two replies are involved, and they are easy to confuse:

- **The cancel call itself** replies `ok: true` with
  `{ "cancelled": <bool> }` — whether it actually found a running job with that id. `false`
  is not an error; it usually means the job had already finished.
- **The cancelled op** replies `ok: false` with **both** `"cancelled": true` and
  `code: "cancelled"`. The boolean is a shipped contract and stays; the code rides beside it
  so a caller can branch on one vocabulary for everything.

**Cancelling kills the geometry worker**, and with it the rebuild cache and every memo. It
is the right thing for a long job the user genuinely wants stopped, and the wrong thing for
a cheap one — prefer dropping an unwanted reply over cancelling it.

### `wait`

`{ "op": "wait", "id": "...", "target": "<request id>" }`: the user chose to keep waiting for
a stalled import. Answered on the read path, like `cancel`. Until the extension runs out the
import's frames carry no `stalled`; if it is still quiet then, the question comes back.

Reply: `{ "waiting": true, "seconds": 300 }`, or `{ "waiting": false, "seconds": 0 }` when
`target` is not the running request or is not an import (only an import offers an extension;
a stalled build keeps waiting until it is cancelled). `seconds` is the import's own time
budget again, rounded up to whole minutes and never under 300, so a large mesh gets more.

### `ping`

Liveness check with no side effects: `{ "op": "ping", "id": "..." }` -> `{ "pong": true }`.

### Unknown op

Any other `op` value replies
`{ "error": { "message": "unknown op: <op>", "code": "unknownOp" } }`. This is the
capability probe: a client can ask for an op it is not sure the sidecar has and branch on
`unknownOp` rather than on message text.

## Selector fingerprints

`by:"match"` selectors carry a geometric fingerprint. `query` and `projectGeometry` author
them; a caller **stores them verbatim** and hands them back unchanged. They are not a
stable schema to reconstruct field by field — drop a field and the reference silently gets
weaker rather than failing.

**Edge:** `mid` (midpoint at curve parameter 0.5), `dir` (unit tangent, **sign-normalised**,
since edges are unoriented), `length`, `curve`, and for circles `radius`, `center`,
`radius_rank`, `radius_group`.

**`radius_rank` / `radius_group` are the load-bearing pair.** They give a circle's position
within the set of circles sharing its centre — rank in ascending-radius order, and how many
share that centre. They are what makes a concentric reference survive a **scale change**: a
tube's outer rim stays the outer rim. Without them the match falls back to absolute radius
and, on a resized model, resolves to the *inner* rim instead — a wrong reference written
into the document with no error anywhere. Never drop them when passing a fingerprint on.

**`adj`** lists the faces the edge bounds: the outward normal of each plane, or the surface
kind (`"cylinder"`, ...) of anything curved. It is what tells a plate's top edge from its
bottom edge once the plate gets thicker: both have the same direction and length, and the
stored midpoint ends up nearer the bottom one. When present, an edge whose faces match it
wins over one that does not, however close the other one is. A fingerprint without it (saved
before it existed) resolves as before, and a close match on one is offered back as a
`refresh` carrying it.

**Face:** `centroid`, `normal` (unit, oriented), `area`, `surface`, and `radius` where the
surface has one.

## Progress frames

Long ops send interim frames on the same connection, reusing the request's `id` but with
**no `ok` field**. They fire roughly once a second. `status` says which kind it is.

**`building`** (`rebuild`, `computeAll`):
```jsonc
{ "id": "<same id as the request>", "status": "building", "feature": 3,
  "meshed": -1, "meshTotal": -1,
  "stalled": 195, "featureId": "f4" }   // only past the stall limit
```
`feature` is the index of the feature being built, or `-1` while tessellating. `meshed` /
`meshTotal` carry the payload phase's per-body denominator (both `-1` outside it), so a
client can say "meshing 812/3071" rather than sitting at 0% for the whole phase. `stalled`
is the seconds without progress once that passes the stall timeout (180), and `featureId` the step it is on. The
build goes on until it finishes or is cancelled.

**`importing`** (`import`, `reimport`):
```jsonc
{ "id": "...", "status": "importing", "phase": 1, "label": "Simplifying faces", "pct": 52,
  "attempt": 0,
  "stalled": 320, "wait": 300, "name": "scan.stl" }   // only past the import's budget
```
`phase` is 0 to 4 (reading, simplifying, recognising, checking, packaging), `label` its
English name, and `pct` an estimate over the whole import. `attempt` goes up when the
import starts over after a worker crash, which is when `pct` may drop. `wait` is the seconds
the `wait` op would add.

**`preview`** (`import` with `"preview": true`, for STL, 3MF and OBJ up to 150,000
triangles), sent at most once, before the import itself starts:
```jsonc
{ "id": "...", "status": "preview", "positions": "<base64>", "indices": "<base64>",
  "vertices": 5000, "triangles": 10000 }
```
`positions` is little-endian f32 xyz and `indices` little-endian u32, three per triangle. A
preview that cannot be made is not sent, and the import goes on.

**`measuring`** (`massProperties`): `{ "id": "...", "status": "measuring", "feature": -1 }`,
a sign of life. `feature` is the index of the feature being built while the model is
rebuilt first, and `-1` during the measuring itself. There is no `stalled` here: a measure
that makes no progress for 180 seconds is stopped and replies with the `stalled` error.

**`chunk`** is a part of the reply itself, not progress: see "Chunked replies".

A client must route **any** frame carrying a `status` string to its progress listeners
and never treat one as the terminal reply - the real `{ "ok": ... }` reply always
follows once the rebuild finishes (or the worker is judged stalled/crashed, per the
`rebuild` error cases above). Guarding on `status === "building"` alone is a trap: an
unrecognised status then falls through to the pending-request map and resolves the
caller with a frame carrying no `ok`, so the caller reports failure while the sidecar
happily keeps working.

## Binary mesh frames (`"binary": true`)

`rebuild` and `computeAll` accept `"binary": true`, which moves the per-body mesh arrays
out of the JSON header and into raw little-endian buffers appended to the same frame:

```
[u32 LE header_len][header_len bytes UTF-8 JSON header][pad to 4][buf0][buf1]...
```

The header is the normal `{"id","ok","result"}` envelope, except each mesh array
(`positions`/`normals` → f32, `indices`/`faceIds` → u32) is replaced by `{"$buf": i}`
referencing `result.$buffers[i] = {"dtype","len"}` (`len` is an **element** count) in
on-wire order; the client walks `$buffers` to compute offsets sequentially. A body's
edge polylines are packed the same way into `{"$pts","$counts","body"}`, where `$counts`
holds each edge's **point** count. Everything else - stubs, `faceOwners`, `bbox`,
`diagnostics` - stays inline JSON in the header.

Both dtypes are 4 bytes/element, so after the single header pad every buffer is
4-aligned for free. **INVARIANT: adding a wider dtype requires per-buffer padding.**

## Chunked replies (`"chunked": true`)

A successful `rebuild`/`computeAll` mesh reply can exceed any single frame the socket
will carry (`_MAX_FRAME`, 128 MiB - a DoS control, mirrored in `client.ts` as
`MAX_MESSAGE_BYTES`). `"chunked": true` (which also requires `"binary": true`) splits
the reply across several frames instead, so document size stops being a hard limit.

Each chunk is a **self-contained binary frame** in exactly the layout above - its own
header, its own pad, its own `$buffers` table. Buffer indices are therefore **frame-local**
and each chunk decodes independently. The framing rides in one extra envelope field:

```jsonc
{ "id": "<request id>",
  "stream": { "sid": "<per-reply id>", "seq": 0, "final": false },
  "status": "chunk",          // NON-final frames only
  "ok": true,                 // the FINAL frame only
  "result": { /* ... */ } }
```

- **`seq: 0` (the head)** carries every non-body field (`protocol`, `bbox`,
  `diagnostics`, `planes`, `projectionUpdates`, `selectorUpgrades`, `featureError(s)`) plus a **`manifest`**: one entry
  per body of the reply, in final order, as `{id, name, etag, nodeRef?, pieceOf?, lineage?, unchanged?}` plus
  `{faceCount, nVerts3, nIdx, nTris, nEdges, hasNormals?}` **for full bodies only**.
  Sizes are absent on stubs by design - the sidecar does not have them, because those
  arrays live in the client's own per-body cache. The head carries no `bodies`.
- **`seq: 1..N`** each carry a contiguous slice of `bodies` (plus its `$buffers`), in
  manifest order. Order is load-bearing: the client accumulates each body's global
  `faceStart` by it, and face picking keys off those ranges.
- The **final** frame carries `ok: true` and `stream.final: true` and no `status`; it is
  what resolves the request.

A client must treat the stream as complete only when `final` is set, `seq` arrived dense
from 0, and the accumulated body count equals the manifest length. The count check is
load-bearing rather than defensive: `assemble()` prunes its per-body cache to the ids it
was handed, so silently accepting a short stream would evict the missing body and corrupt
the *next* rebuild's `known` map too.

Two invariants a client may rely on, neither of them local to the sending code:

- **Streams never interleave.** `_serialized` holds its lock across the whole of
  `_dispatch`, including every send.
- **No `building` frame lands mid-stream**, even though it shares the request `id`: the
  worker has already returned before the first chunk goes out.

Chunking is **binary-only**. There is deliberately no JSON-text chunk form: a text frame
carrying `status` is routed to progress listeners and dropped.

Negotiation is per request, exactly like `binary`. An older sidecar ignores the unknown
flag and answers with one frame; an older client never sets it and gets one frame. So
neither side can emit a stream the other cannot read. When the flag *is* set, every
successful mesh reply is streamed - not just large ones - so the multi-frame path is
exercised constantly rather than for the first time on a user's oversized assembly.

Two cases still end a reply with a terminal **text** error, which supersedes any partial
stream: a cancel arriving between chunks (`{"ok": false, "cancelled": true, ...}`), and a
**single body** whose own payload exceeds the frame cap - the one case chunking cannot
fix, since a body is the indivisible unit of a chunk. That error names the offending body.

## Bad input

Malformed JSON on the socket gets `{ "id": null, "ok": false, "error": { "message": "bad JSON: ..." } }`
(no request `id` to echo). Valid JSON that is not an object gets the same shape with
`"code": "badRequest"`, and so does a request whose fields have the wrong type, with its own
`id`. Any exception raised while handling a request is caught and
turned into `{ "id": "...", "ok": false, "error": { "message": "<exception text>" } }`
rather than dropping the connection.
