# Changelog

What changed in each SindriCAD build, newest first. Everything under
**Unreleased** ships in the next rolling beta, and the release notes on the
[beta release](https://github.com/MakerViking/sindricad/releases/tag/beta) are
generated from that section.

Builds are versioned `0.1.<build number>` and every green `main` produces one, so
most entries land under Unreleased and stay there until a milestone is worth
naming. To draw that line, rename the heading to `## 0.1.NN (YYYY-MM-DD)` and
open a fresh `## Unreleased` above it. Cutting in the same commit as the last
change is tidiest, but not required: when Unreleased is empty the release job
falls back to the newest named section, so the build carrying a cut still
publishes real notes.

This file starts on 2026-08-03. For anything before that, see the
[commit history](https://github.com/MakerViking/sindricad/commits/main).

## Unreleased

### AI

- **Agent edits are safer.** An agent is told when a change broke the model and could not be taken back. It can no longer reuse face and edge references from a file you had open before, and an edit that was waiting for a build no longer lands in another document you open meanwhile.
- **An agent's `expect` check on a query looks at every match.** It used to judge only the
  matches inside the query's `limit`, so the same check could pass or fail depending on how
  many results the agent asked to see.
- **An AI agent can read and edit the document you have open.** SindriCAD now installs
  `sindri-mcp`, an MCP server: point Claude Code, Codex, OpenCode or any MCP client at it
  (`claude mcp add sindricad -- sindri-mcp`, with the full path on macOS and Windows). It
  can list the features and bodies, measure exact volume and area, and find faces and
  edges. Turn on Settings > "Let AI agents edit documents" (off until you do) and it can
  also build: parameters, sketches with constraints, sketches on a face, extrudes,
  revolves, fillets and the rest of the timeline. Each edit is one undo step with the
  agent's name on it. Deleting or changing your own work, saving and exporting always
  wait for you to click Allow. While you have a tool open, the agent waits. Stop on the
  connected chip cuts it off and turns editing off again. Names that came from a file
  arrive marked as untrusted. On Windows only your own user account can open the
  connection. How to set it up: docs/AGENT.md.
- **A locked-down machine can switch agent access off.** Start SindriCAD with
  `SINDRI_AGENT=off` and it opens no connection for agents at all, so nothing can read
  or change your document through `sindri-mcp`. Settings says so.
- **An agent reads a sketch the way it would draw one.** Asked about a sketch, it now gets
  every named point where the solver put it (a rectangle's four corners and centre, a
  circle's centre, an arc's ends), the constraints in those names ("this corner on the
  origin") instead of point numbers, the closed areas the sketch makes with what bounds
  each, and how many degrees of freedom are left.

### Documents

- **A step keeps its own undo.** Undo after deleting a suppressed feature brings it back still suppressed, and undo of an add or a delete with the timeline rolled back puts the marker back where it was. A new feature no longer comes in suppressed because of a leftover entry in the file.
- **If the feature a tool is editing is deleted before you press OK, I say the edit was not saved.** It used to be dropped without a word. While a tool or a sketch is open, the timeline and the Browser no longer let you delete, suppress, reorder or roll back features.
- **Save As no longer leaves a recovery snapshot of the old file behind.** The next launch offered to recover work you had already saved.
- **Deleting a sketch that other features are made from asks first and names them.** If you go ahead, the message says the sketch was deleted instead of asking you to fix it.
- **Deleting a construction plane no longer breaks the sketches on it.** They stay where they are. In a file that already has such a sketch, open it and press Finish to repair it.
- **Compute All builds an edit made while it runs as soon as it finishes.** It also shows as a running operation with Cancel.
- **A length typed as a fraction, like `1/2 in`, is half an inch in the Parameters dialog too**, also inside longer expressions such as `wall + 1/2 in`. It used to be stored as 0.0197 mm with no error. Expressions already saved in your files keep the value they had, and the dialog marks them and shows what to type to get the fraction.
- **A sketch on the outside wall of a shelled box no longer goes amber.** On each of the four outer walls it said its face reference "no longer identifies one face" and stayed where it was drawn instead of following the wall, because the spot you clicked also lines up with the inside of the opposite wall. The face the click is on now wins.
- **A parameter that resizes a closed sketch no longer shifts a corner you pinned to the origin.** I now solve a sketch you are not editing with the origin in it, the same way the open sketch does, so a corner coincident with the origin stays at 0,0.
- **Older documents now hold their faces and edges by identity.** Fillets, chamfers, press/pulls and up-to targets saved as a clicked point are rewritten, after the next build, to the face or edge they actually bound, so widening a sketch upstream no longer lets them drift onto a neighbour. This now also happens in a model that already shows a red or amber step: a step is rewritten only when it built without an error or warning of its own and comes before the first red step, and never while a tool preview is open. A pick that was a tie stays a clicked point. When a saved face or edge is only a rough match after an edit, such as every face of a body you just widened, I store the shape it bound in that same build and do not light an amber "no longer a close match" note for it; widening a sketch used to put that note on a dozen steps of a model that built fine. The note still shows when I cannot store the new shape, for example on a step after a red one. None of this is an undo step, and opening an older document no longer marks it as unsaved: if you close it without saving, it is rewritten again the next time it opens, also when the model comes back from the cache.
- **A press/pull or fillet now stays on its own face or edge when an edit moves it far.** Making a boss taller used to move the pull on its top to the plate under it, and thickening a plate moved the fillet on its top edges to the bottom edges, with no warning, and setting the number back did not undo it. A face now follows the one face that still has its size and direction, and an edge remembers which side of the body it is on, so top edges stay top edges and the edge of a body you move further stays that edge. Edges saved by an older version learn their side the first time the model builds. Edges that look exactly alike, such as the rims of two equal holes or the copies in a pattern, can still swap when one of them moves. A clicked face point that an earlier edit has since moved off the model is left as a point, instead of being rewritten to whatever face is nearest to it now.
- **A step saved as a clicked face point no longer lands on a side wall when that point ends up inside a body.** When an edit grew a body past the spot you clicked, or another body now covers it, the face nearest the old click was often a wall, and a press/pull joined or cut on that wall with no warning. The step now turns red and offers "Re-pick face…" on the timeline, the way an "up to" face already did; an "up to" click that ends up inside or on any other body now does the same. This only concerns clicks an older version saved that I could not yet rewrite, such as steps after a red one, and it includes a body grown only a little past the click, because I cannot tell a body grown past it from one whose side moved toward it. A click still on its face is never affected.
- **Re-pick face… now stores the face you pick, not the spot you clicked.** A repaired step used to keep your click as a point, so the next upstream edit could move it onto a neighbouring face again, and a step after a red one never learned which face it was. It now remembers the face by its shape, the same way the tools do, and keeps the click only when I can't read the face. A step whose saved click is equally close to two faces now says just that and asks you to re-pick, instead of listing coordinates, areas and distances. Re-picking a step's own face on a different body is refused and says so, because the step only ever changes its own body.
- **A red press/pull no longer changes the model.** When one of several pushed faces could not be found, or could never reach its "up to" face, the faces before it stayed pushed, so the step was red and the body had still grown or shrunk. The body now stays exactly as it was before that step.
- **A document that fails to build when you open it no longer leaves the previous one on screen.** When the first build of a document you opened crashed or failed, the model of the document before it stayed in the view, with its grid height and its zoom limits, over a Browser that said "No bodies yet". File > New did not always clear the grid either, and zooming out over the empty view slid toward the model that was gone. Now the view goes empty right away, and when the document does build (after a rollback or a fix) its bodies come up framed instead of off to one side of the empty view.

### Sketch

- **Pattern on Path copies sketch geometry along a curve.** Select what to copy (an LED hole, a slot, a rectangle, text), choose Pattern > Path Pat. and click the path: a line, an arc, a circle, a spline, an outline, or a chain of them joined end to end. Set the count and the copies spread evenly over the whole path, or switch to Spacing to put one every so many millimetres. Turn on Follow path and each copy turns with it. The copies follow when you change the path later, and a double-click on one opens the pattern again. An older version of SindriCAD does not know this pattern.
- **Extrude builds the sketch area you clicked.** When two shapes shared an edge or part of one, overlapped in an L, or had a corner on another shape's centre, a neighbouring area could be built instead. When a line is later drawn across an area that is already extruded, the extrude now shows an amber warning that its area changed shape, where it used to build one side silently.
- **A curve that crosses itself makes the areas you see.** A spline pulled into a loop, or a figure 8, now gives one area per loop, and the one you click is the one that builds. It used to extrude as a thin sliver or come out broken. An extrude or loft made earlier on such a sketch shows a note asking you to check it. Three lines drawn back along each other no longer make Finish Sketch take many seconds and gigabytes of memory.
- **A new or re-opened sketch no longer opens upside down and mirrored.**
- **The view buttons no longer close the sketch you are working in.** That covers Fit, ISO, Top, Front, Right, the projection button, Faces/Bodies, Home and the ? shortcut list. Fit now frames what you have drawn. Clicking in a sketch you see edge-on is refused with a message, where it used to place a point absurdly far away.
- **Polygons, slots and splines stay attached to what you snap them onto while drawing.** That is a polygon's centre and first corner, a slot's two centres, and a spline's ends.
- **Constraints no longer switch off after an internal solver error.** I tell you, keep your drawing, and try again after the next change. A dimension typed while a sketch could not be solved no longer takes what you drew afterwards with it.
- **Placing, editing or deleting a Rect, Circular or hole pattern is its own undo step.** Hex Holes, Honeycomb and Grid Holes now share one button in the sketch ribbon.
- **The Fix tool no longer highlights points of projected geometry**, which are fixed already. It takes a rectangle's or polygon's centre over a corner when both are in reach, like the other sketch tools, so zoom in to fix a corner of a very small shape.
- **A sketch on a turned body is square to the body.** Sketching on a flat face used to line the sketch's X axis up with the world, so on a part turned 45 degrees the grid and the rectangle tool sat 45 degrees off it. The sketch now takes its axes from the face's own edges, whether you click the face or select it first and press Sketch. A face that is already square to the world gets the same axes and grid as before, and so does a round face.
- **H and V dimension what you selected from the origin.** In a sketch, select a point (a line or arc end, a corner, a centre, a standalone point, a spline end) and press H for its horizontal distance from the origin or V for its vertical one. Select several and each gets its own. A line standing upright gets its distance from the vertical axis on H, a flat one its distance from the horizontal axis on V; any other line is dimensioned by its start point, and a circle or an arc by its centre. The value is what the sketch measures now, so nothing moves, and it is the same dimension the Dimension tool makes: you can retype it, name it or drive it from a parameter, and Ctrl+Z takes the whole press back in one step. A dimension that is already there is not added twice, and one the sketch already holds (a point fixed in place, or the second end of a line held vertical) is left out and I tell you so, rather than adding an amber one. With the Dimension tool waiting on its second pick, H or V finishes it against the axis. Both keys can be changed in Help > Customize Shortcuts, and they are in the command palette too. Making a line's distance from an axis by hand no longer adds an amber parallel when the line was already held vertical or horizontal.
- **Splines have tangent handles.** Select a spline and every fit point shows a handle: drag either end of it to set the direction and strength of the curve through that point, and the curve bends there while the point itself stays put. A handle you have set is drawn solid, one the spline still sets itself is dashed. Double-click a handle's end, or right-click it (or its fit point) and choose Reset tangent, to give that point back its automatic shape. Each drag is one undo step and Esc cancels it. At a spline end you made tangent to another curve, the handle keeps that direction and the drag only changes its length; when the other curve turns, the handle turns with it. The model is built from exactly the curve you see, and mirrored, patterned, offset, copied and pasted splines keep their handles. Handles come on splines drawn since 2026-10 (older ones build a different curve and get none). An older version of SindriCAD warns when it opens a document with a handle set, and builds that spline without it.
- **Trace over a picture: Insert > Canvas puts a reference image on a plane.** Pick an origin plane, a construction plane or a flat face, then a PNG, JPEG or WebP image of up to 25 MB. To give it its real size, click Calibrate, click two points on the image and type the distance between them (any length a dimension box takes, `40*2` or `1.5 in` included); it scales about the first point. Drag the picture to move it, or type its X and Y offset, rotation, width or height, flip it either way, and set its opacity (it starts at 50%). It hides behind bodies like anything else unless you turn on Show through bodies. Lock stops every move, resize and flip until you unlock it. Clicks go straight through a canvas to the model and to your sketch, so you can draw over it. Canvases have their own group in the Browser, where you can hide, rename, edit, lock and delete them, and every change is an undo step. The image is saved inside the .sindri file, so the file opens with it on any computer; if an image is missing or damaged on your computer the file is still saved and I tell you which canvas went without it. A canvas put on a wall stands upright. A canvas on a face moves with that face when the model changes, the way a sketch on it does; if the face is gone, the canvas stays where it was and its row in the Browser turns amber until the face is back. Fit frames visible canvases too, so a canvas in an empty document is one click away. Exports leave canvases out. An older version of SindriCAD warns when it opens a document with a canvas, and drops the canvas if you save the document there.
- **A circle stays on the point you drew it on.** When you clicked a circle's centre onto the origin, a point, a line end or an arc's centre, it snapped there but nothing held it. The next change in the sketch could slide it off, so a circle meant to share an arc's centre could end up beside it. The centre click now joins what it snapped onto, the same as every other drawing tool.
- **The sketch palette folds down to its title bar.** Click the SKETCH PALETTE title, or Tab to it and press Enter or Space, and only the title bar stays, so you get more room to sketch. Click it again to open it. It stays the way you left it for the next sketch and after a restart, and the ribbon's Sketch Palette button opens it again if you forget where it went.
- **You can add points to a spline after you draw it.** Double-click the curve, or right-click it and choose Add point, and a new fit point appears where you clicked, ready to drag. Right-click an inner point and choose Remove point to take it out. Constraints on the spline's ends keep holding, and Ctrl+Z undoes either one in a single step.
- **A dimension edit the sketch refuses now changes nothing.** Widening a rectangle in a sketch that could not take it used to move the geometry anyway while the message said I could not, and a refused number typed into the inspector was kept as an unsatisfiable dimension. Both are rolled back whole. When the sketch was already in conflict before the edit, the message says so and names what was holding it the way the sketch shows it ("Rectangle 4's width", "Rectangle 4 joined to Rectangle 2"), instead of blaming the new length. That includes an edit that has nothing to do with the old conflict: a red sketch cannot move, so a new number would have changed with nothing moving, and I refuse it instead.
- **A dimension refused because of a snap now offers to remove that snap.** A corner dropped on a corner or a point dropped on the middle of an edge while drawing ties the shapes together, and a width typed later could be refused with no way forward but finding and deleting the right constraint. The message now names the snap the way the sketch shows it ("Rectangle 2 held at the middle of Rectangle 1") and has a button that removes it and applies the number, as one undo step. When two snaps could each free it, you get a button for each and pick; with more, I list them. Only snaps made while drawing in this version are offered: a join you added with a constraint tool, or one saved in an older file, is named but never removed for you, and a dimension you typed is never touched. It is offered for a shape's own width, height, length or diameter, and for any dimension of a closed sketch in the parameters panel. Refusals from the inspector name shapes the same way as the sketch does, where they used to show internal ids.
- **A sketch that disagrees with its own constraints now shows an amber chip on the timeline.** A sketch whose constraints conflict, or whose drawing no longer matches them, used to look fine while every dimension edit in it was a plain coordinate write. The chip's hover text names the shapes the way the sketch shows them ("Rectangle 4 held at the middle of Rectangle 2"), not constraint types, so you can find the problem before it spreads to the steps after it.
- **An extrude whose sketch area changed shape now says so, when it is in doubt.** After I edit a sketch, an extrude's saved area can resolve to a different cell than the one you picked, and it used to cover that cell silently. When the shapes you picked the area by still name exactly one area, as when you widen a rectangle, the extrude follows that area and I update the saved area in the same build: no warning, no undo step, and opening a document saved after such an edit shows none either. When those shapes cannot tell two areas apart and the old click decides, the step shows an amber warning, also when you moved the sketch on purpose. A sketch that only follows the face it sits on, for example when the plate under it gets thicker, shows no warning.
- **A sketch left showing under a body no longer steals clicks from its faces.** With the
  sketch a body was extruded from still visible, a click on a face above or beside it
  often selected the hidden sketch area behind the solid instead, and the face did not
  even light up on hover. Which faces failed changed with the camera angle, so it came
  and went. On the reported file 16 of 21 faces failed from at least one angle; now a
  sketch area only takes the click where you can see it, as on the face it lies on.
  Press/Pull had the same fault and handed those clicks to Extrude. A face that lost
  the hover to a sketch area also stayed lit; it goes dark now.
- **A sketch with a thin curved band opens in a second, not minutes.** Two splines drawn
  close together, for example 0.1 mm apart, made a band that the sketch filed as a hole in
  the area beside it, although it sits outside that area. Shading that area then took tens
  of seconds, and it was redone on every change, so opening the sketch, drawing an arc or
  loading the file froze the app for minutes. In the reported file, opening the sketch
  went from 43 seconds to under 3, and loading the file from 5 seconds to under half a
  second.
- **The eye in the Browser hides other sketches while you are in a sketch.** Hiding a
  sketch from the Browser while another one was open stored the change but left the sketch
  on screen until you closed the one you were in.
- **Zooming in a sketch stays on the cursor.** Wheel-zooming toward drawing that sat away
  from the model slid the view back toward the model on every notch, so the spot you
  aimed at moved off under the cursor: 6 mm over 8 notches in the reported sketch. It now
  stays put. Zooming out still keeps the view near the model.
- **Rect and Circular Pattern in a sketch work on what you selected.** Choosing either tool
  cleared the selection, so selecting a circle and then choosing Rect Pattern always ended
  in "Select entities first", and the pattern could not be started at all. The selection
  now stays, and a click on the canvas starts the pattern.
- **Text can follow your parameters.** Each sketch text now lists its X position, Y position,
  size and angle in the Parameters panel. Type a number, a formula like `width/2`, or
  double-click the label to make it a named parameter, and the text moves and resizes with the
  rest of the design. X, Y and angle take 0 and negative values, so the anchor can sit anywhere
  on the plane.
- **Sketch on a construction plane straight from the Sketch button.** Press Sketch and click
  the plane: the sketch opens on it and follows the plane's Offset. Before, the click went
  through the plane and opened the sketch on the base plane behind it.
- **A double-click on a dimension badge no longer gets lost on a slow or busy machine.** I
  lay the rebuilt badges out at once instead of on the next frame, and time the two clicks by
  when you made them, not when the app got to them.
- **Copy a sketch into another part or another SindriCAD window.** Ctrl+C in a sketch now
  also goes to the system clipboard, so you can paste it with Ctrl+V into a sketch in
  another part or in another SindriCAD window. Right-click a sketch and pick Copy sketch to
  copy all of it without opening it.

### Modelling

- **Cut, Join and Combine no longer crash after certain chamfers.** A chamfer that ran out to a point against an earlier one left an edge of no length, and every later boolean on that body failed with "the geometry kernel crashed". The holes are cut now. When the kernel does crash inside a boolean, I leave out that one feature and build the rest.
- **Joining round halves no longer crashes or loses material.** Two half cones that share a tip crashed the kernel, and a Join could quietly leave a mirrored cone or a re-joined sphere broken.
- **Combine (Cut) no longer refuses a small tool in a large body.** A 2 mm hole through a 200 x 200 x 3 plate was refused as "removed nothing". Join across two bodies that overlap each other no longer says "Join added no material" when it does add some.
- **Revolve and Sweep use only the sketch area you selected, holes included.** They used to take every area in the sketch and fill the holes.
- **Mirror, Pattern, Scale and Simplify Mesh work on the body you selected**, instead of the newest one, and stay on it when you add or delete features earlier in the timeline. The Inspector shows which body it is.
- **Shell no longer goes green on a result that is not a shell.** When the kernel leaves the body solid, eats a wall or keeps the picked face closed, the Shell is refused and the body stays as it was. Such a Shell in an older file now shows red. A Shell on a body made of several pieces no longer shrinks the pieces you did not pick a face on, and one that crashes or runs far too long now costs only that Shell.
- **Pattern and Mirror no longer keep a broken result with a green chip.** I refuse it in words and leave the body as it was.
- **Press/Pull and Offset Face tell you when a distance was limited, and to what.** One step moves a round face by at most 90% of its radius, and pushes a flat face in by at most 90% of the body's thickness. This used to happen silently.
- **A circular pattern over -360° makes every copy.** It used to put the last one on top of the first. Patterns whose copies land on each other, and revolves past a full turn, now say so.
- **Revolve and Loft no longer leave an empty body.** An axis that points straight out of the sketch, areas in one plane, and a sketch with no closed area are refused with the reason. When a loft fails, I name the sketch that did not build, or say that the areas have different numbers of holes.
- **More construction planes** (Construct, in the list beside Plane at Angle): **Plane Through 3 Points** takes corners of a body or sketch points, and **Plane Through 2 Edges** takes two straight edges or sketch lines that are parallel or meet. **Plane at Angle** can now also turn about the line between two points. They all follow the model when it changes. (GH #64)
- **A textured face that is pulled or covered no longer breaks the document.** The model builds, the texture is left off the face that is gone, and the Texture turns amber so you can re-pick it. A texture also stays on a body when you join something onto it.
- **"Re-pick face" is only offered for faces.** On a fillet, chamfer or sweep that had lost an edge, picking a face there could round the wrong edge. A feature that already has a face stored among its edges turns red and says how to repair it.
- **Draft says when it comes back broken, instead of going green.** A draft on a face next to
  a fillet could come back from the geometry kernel as a broken solid with no error, so the
  part looked fine and printed wrong. Now the draft is refused with the angle named, and the
  body stays as it was. A file that had one of these drafts shows it red now: that draft was
  wrong before too.
- **Press/Pull up to a level face is in your exports.** A Press/Pull up to a face it was already
  level with could be left out of an exported STL or 3MF, mass properties and interference
  checks while the viewport showed it, and the next build then showed it red. Both are fixed.
- **Sloped text walls and extrude tapers work on computers with an unreadable system font.**
  The check that tries each letter skipped the font guard, so on some Windows machines every
  letter failed and the slope was refused when it should have worked.
- **Image textures open only PNG, JPEG and BMP**, the types the file picker offers. Any other
  image, even one renamed to .png, gets an error on the Texture feature.
- **Split no longer calls a sound body damaged.** On some curved bodies, like a revolved shroud with a chute through it, the kernel's quick volume measure is off by more than the check Split uses to make sure a cut lost no material, so a clean cut was thrown away and the body was called damaged. Split now measures again with a precise method before it refuses. When the kernel really can't cut a body that is sound, the message says that instead of telling you the body is damaged.
- **A step the geometry kernel gives back empty now says so.** It used to show the kernel's raw "Null TopoDS_Shape object". Now it says the step could not be built, that I left the model as it was before it, and that on a very large step the computer may have run out of memory.
- **A sweep whose profile is drawn round the end of its path now starts there, and a broken path says where it is broken.** A profile drawn on a slightly tipped face could have its plane miss the end of the path by a hair and cross the path far away instead, so the sweep started there and came out beside the part, or was refused as folding over a bend it never reached. Now I start it from the end the profile touches. A path in pieces now also tells you how far apart the closest ends are and where, and Check in the sketch marks them. Drawing over a projected curve also snaps to its real end now, not to a point just short of it, which is how that gap got there in the first place.
- **You can now put a construction plane halfway between two others.** Construct > Midplane asks for two picks: origin planes, construction planes, flat faces or sketches, in any mix. The new plane lands exactly in the middle and moves when either of them moves. If the two are not parallel I say so and ask for the second one again.
- **Press/Pull, Fillet and Chamfer now remember which face or edge you picked by its shape, not by where you clicked.** A click point could end up nearer to a different face or edge after you widened something upstream, and the feature quietly moved to the wrong one. The picked faces, the up-to face and the edges are now stored as fingerprints, the click point is only the fallback, and re-opening a saved Fillet or Chamfer works with them.
- **Fillet, Chamfer and Press/Pull commit exactly what you confirmed.** While the tool reads which edge or face you picked, it ignores further clicks and drags, Escape cancels, and re-opening a fillet after an upstream dimension moved its edge by a millimetre still finds that edge.
- **A feature that crashes the geometry engine now costs that feature, not the whole model.** When the engine died on one step (a fillet on an edge where four faces meet was the case), I used to throw the whole build away and leave the previous model on screen. Now I rebuild with that step marked red ("I crashed building this feature") and everything else built, trying up to three times. If a build still fails outright, the status line now says the screen shows the build before it.
- **Press/Pull "up to" finds the face you meant, also on another part.** A target face picked on a different body was looked for only on the body being pushed, so it could land on the wrong face or none. It is now read on the body it belongs to, and a point pick that is equally close to two faces is refused and asks you to pick again, instead of choosing one without telling you. When a rebuild finds the target already level with the face (for example after you widened a sketch), I now keep the feature, leave the face where it is and mark it amber, where before it turned red. The amber note shows once, on the build where the target first comes level; later edits that leave it level, such as widening the same sketch again, no longer light it every time. Re-picking the target, or changing its offset or the face you push, shows it again once. Picking a level target while making the feature is still refused.
- **A Press/Pull "up to" saved as a clicked point no longer lands on the wrong face when the part it points at grows or moves.** Making that part taller left the saved click inside it, and the press/pull then reached for a side wall (red, "parallel") or for the part's own bottom, which built at the wrong height with no warning. When the saved click is now inside the part, or the face nearest the click runs alongside the pushed face (also when the click still sits on that face) or is the pushed face itself, I leave the step out, paint it red and offer Re-pick, where before it was a red step with no way to re-pick or an amber "already level". An Extrude "up to" saved as a click on a face it runs alongside offers Re-pick the same way. Up-to targets stored by shape follow the face itself and keep working. A click that sits a little inside a curved face, because the screen draws curves as flat facets, still counts as a click on that face.
- **A fillet or chamfer on an edge where more than two faces meet is refused instead of crashing the engine.** When two parts of one body touched along a single edge, rounding that edge killed the geometry engine and the screen kept showing the previous model. I now check every picked edge first, say which edge it is and why I can't round it, and paint it red. The edge-by-edge retry I fall back on also runs in the safe helper process now, so a crash there costs that one feature and never the engine.

- **Offset Face works on a face next to chamfers, drafts and corner cones.** I now move the
  face and carry each face around it along its own surface: a chamfer grows or shrinks, a
  countersink widens, the curved wall of a rib follows. On an imported phone case the back
  face moves 0.5 mm in about 2 seconds, where before it was refused after 20 seconds. On
  imports whose round walls met the face in short straight pieces, the walls stay one face
  each instead of coming back as a band of flat strips. Where the face runs smoothly into a
  rounded face, or the face beside it ends before the new position, I refuse at once and
  say where.
- **A refused Shell says what is in the way.** When the geometry kernel refuses a Shell I
  measure the part and name the place: walls too thin for the wall you asked for (a 1.4 mm
  phone case wall cannot hold two 1 mm walls), or a face narrower than the wall, which the
  kernel cannot drop. An opening whose rim runs smoothly into a fillet is still said as that,
  and a Shell that ran out of time in its sandbox still says it did not finish.
- **A Join, Cut or Combine no longer changes the bodies it reads.** Building the boolean
  raised the tolerance of the body it joined, in place, so an earlier step of the timeline no
  longer started from the same body. Thread and Text on a face now work on a copy too.
- **A Press/Pull on a part made in SindriCAD no longer leaves a broken body behind a green
  feature.** After a Press/Pull, Mirror, Shell or Pattern I merge the faces that now lie on
  one surface. On a plate with counterbored holes, three Press/Pulls in a row came back
  broken with no error: the merge tried to join a hole's wall with its new extension, gave
  up, and damaged the wall it left alone, and nothing checked a body made in SindriCAD, so
  the next fillet, chamfer or Split failed on it. I now check the few faces beside each
  edit that the merge could have damaged. When one is, I merge again without it, and the
  plate comes out valid with one extra seam around that hole. The check costs about 1% of
  a document's rebuild.
- **An edit no longer loosens the part it was made from, even when it fails.** The kernel's
  booleans and offsets wrote into the shapes they were given. A Press/Pull on a split,
  filleted box, which I then refused, still loosened both halves to 0.28 mm where they had
  been exact, so a later fillet or Split on them could go wrong, and reopening the
  document gave a different part than the one on screen. Fillet, chamfer, Press/Pull,
  Offset Face, Shell, Thicken, Draft, Mirror, Pattern, Delete Face and Clean Up now work on
  a copy of the part. When an edit comes back far looser than what it was made from, I first
  measure again what its geometry really needs (an imported enclosure's Press/Pull claimed
  3.4 mm over gaps of 0.002 mm, and now builds at the part's own tolerance). Only a result
  with real gaps that wide is refused, in words, with the part kept as it was. Thicken also comes out exact now where it used to reach 9 mm.
- **A fillet or chamfer on one part no longer pulls in the parts it was separated from.**
  On a part that came out of a Separate or a Split of a multi-part body, a fillet or
  chamfer could come back holding every part of the original body: a 0.1 mm fillet on a
  1,358 mm³ part of one of my test documents came back as 9,901 mm³, with no error. It now
  changes only the part you picked.
- **An edit that leaves a part damaged now says so.** When the kernel's own check passed
  on a part before an edit and fails after it, the edit gets an amber note naming the
  part, because the next fillet, chamfer or Split on it may be refused. The part is still
  built as before, and Clean Up can often mend it.
- **Delete Face on an imported part no longer hides a gap that breaks the next edits.** When
  the faces around a deleted face do not quite meet, the kernel can still call the result
  sound, by giving a corner a much bigger allowance than the gap: on an imported phone case,
  0.9 mm over a real gap of 0.3 mm. A Press/Pull above that corner then lost 266 mm³ of its
  14,672 mm³ with no error, left a face with no area and kept all of its 382 side faces
  apart, and a chamfer round the rim failed at every size. I now cut the allowance back to
  what the faces really need. The same Press/Pull adds all of its material and comes out
  894 faces instead of 1,177, and the rim chamfers at 0.5 mm. On a part made in SindriCAD
  nothing changes.
- **A fillet or chamfer round a rim is put on once.** When the kernel cannot blend all the
  edges you picked in one go, I blend them one at a time. The kernel carries each blend on
  round the whole rim, and a second edge you picked on that rim was then found again on the
  new chamfer and chamfered a second time, which could crash the geometry engine. Each rim
  is now blended once. A fillet or chamfer that builds in one go is unchanged.
- **A picked edge that an earlier step merged away is left out, not swapped for another.**
  A fillet or chamfer keeps where you clicked each edge. When a tiny edge you picked was
  later merged into the edges beside it, that spot became a corner, and the pick went to
  whichever edge at the corner was shortest: on the phone case, an upright edge the rim
  chamfer then failed on. When the spot lies on other edges you picked, I now leave that
  pick out and say so on the feature. Otherwise the feature stops and says the edge is gone,
  so you can pick it again, instead of rounding a different edge.
- **A fillet or chamfer too big for an edge says which edge and what size fits.** Instead
  of the kernel's "try a smaller length value(s)", the error names the edge it does not fit
  along and the largest size that edge takes on its own, for example 0.94 mm where a rim
  runs 0.95 mm from an opening. I look for that size only after the blend has failed, and in
  a separate process, so a size that crashes the geometry kernel cannot close the app.
- **A fillet or chamfer that crashes the geometry kernel is refused instead of closing the
  app.** I try a fillet or chamfer on a big part in a separate process first. When the kernel
  crashes there, I try once more in a fresh process, and when it crashes again I do not run it
  on your model: the feature says so, and suggests a smaller size or fewer edges. Before, the
  blend then ran in the app itself and took the session down. A crash that a fresh process does
  not repeat, for example damage an earlier failed blend left behind, no longer counts against
  the blend after it.
- **Changing a fillet or chamfer on a big imported part takes half the time.** Before a
  fillet or chamfer on a body with many edges, I try it in a separate process first, so a
  blend the kernel never finishes cannot freeze the app. For every new size, that process
  was sent the whole body again and checked the whole result too. It now keeps the body
  between sizes and only checks that the blend finishes, and the real build checks its
  result on all cores. On a 14,800-face imported phone case, a new chamfer or fillet size
  went from 11 seconds to 6, with the same result. On a part made in SindriCAD nothing
  changes.
- **Press/Pull on an imported part is several times faster and leaves a valid body.** After
  every Press/Pull, Mirror, Shell, Pattern or Join, I tidied up the whole body. On an
  imported mesh that rejoined flat pieces the import keeps apart on purpose, so the body
  came back broken: the next fillet, chamfer or Split on it failed. It was also slow: a
  1 mm Press/Pull on the back of a 12,600-face imported phone case took from 50 seconds to
  over 2 minutes. I now do the slow part of the tidy-up only where the edit touched, and when
  the tidy-up would break the body I leave the pieces the import kept apart. The same
  Press/Pull takes about 10 seconds, a second one on top about 14, the body stays valid, and
  fillet, chamfer and Split work on it afterwards. A Mirror of that part went from invalid to
  valid and from 25 to about 9 seconds. On a part made in SindriCAD every edit comes out face
  for face as before, in about the same time.
- **Press/Pull starts sooner on a big flat face of an imported part.** Checking whether the
  face is one facet of a curved surface took about 9 seconds on a face with 3,700 edges. It
  now takes a fraction of a second, with the same answer.
- **Flat text survives a Press/Pull, Cut, Join, Mirror, Combine or Shell elsewhere on the
  body.** Editing another face of a body with flat lettering merged the letters back into
  the face they were printed on, and a Join anywhere on the body dropped their colours. The
  lettering and its colours now stay, and a Mirror keeps them on both halves.
- **A Press/Pull that comes back broken is an error, not a green feature.** Pushing the back
  of an imported phone case in by half a millimetre returned a broken body with all of its
  volume gone, and no error. A push can only add or remove what it covers, so when the
  result changes more than that, Press/Pull now says so and leaves the part as it was.
- **A Shell that comes back broken is an error, not a green feature.** Shelling some parts,
  for example a plate with a pocket and counterbored holes, returned walls that were not a
  solid at all, with no error, and the next edit failed on a body that was not there. On an
  imported part, Shell could also return walls holding almost nothing (under a cubic
  millimetre of a part of 12,769). Shell now says the walls could not be built and leaves the
  part as it was.
- **Offset Face on a flat face no longer closes the geometry engine.** Offsetting any face
  of a plate with a pocket and counterbored holes crashed it, on parts made in SindriCAD
  and imported alike. A flat face whose surrounding walls run straight along its normal
  now moves the way a Press/Pull of it does, with the walls following, and on an imported
  part ringed only by flat walls it no longer waits up to 20 seconds in a sandbox first.
  Next to a round wall such as a hole, the round wall still grows with the face and stays
  one face where the kernel's offset works. On an imported part, a round wall that meets the
  face along a chain of short straight edges can come back as a band of flat faces instead. Where the kernel still cannot offset a face, it says so in words, and when it
  gives up with nothing to show I say so at once instead of trying it a second time.
- **Shell on a big imported part can no longer crash or freeze the app.** On an imported
  part with more than 300 faces I now run the kernel's shell in a separate process first,
  with a 20 second limit, and keep its result when it works. Parts made in SindriCAD normally
  shell in the app as before, at any size; one with looser edges, such as a fillet where two
  curved faces meet or a modelled thread, also goes to the separate process past 300 faces,
  where a Shell that needs more than 20 seconds is refused. When it crashes or runs out of time,
  Shell says so and leaves the part as it was. When the kernel cannot build the inner walls
  of the shape at any thickness, Shell says that, instead of suggesting a thinner wall.
- **A Press/Pull that changes almost nothing is an error too.** The kernel can hand back a
  valid body that barely moved: on an imported phone case, 0.05 mm³ of a 4,462 mm³ push.
  Faces next to unrecognised curves were already checked for that; now every push by a
  distance is. When
  a push moves less than a thousandth of what it covers, Press/Pull says so and leaves the
  part as it was.
- **A small Press/Pull on an imported part is no longer refused as broken.** On an imported
  part the volume the kernel reports is off by a few hundredths of a cubic millimetre where two
  curved faces meet along a straight edge, so a 0.02 or 0.05 mm push of a small flat face read
  as more than the push can add, and was refused. Before I refuse a push on an imported part, I
  now measure its volume a second way, on a fine triangle mesh that closes, and check that the
  face really moved to its new place. When both say the push did what it should, it builds.
  Refusals now also show small volumes in readable numbers instead of "0 mm³".
- **Mirror and Pattern check what they built on an imported part.** Their join of the part
  with its copies was never checked, so a broken result would have gone green. On an
  imported part the faces the join rebuilt are now checked, and a broken join is refused in
  words. On a part made in SindriCAD nothing changes.
- **Thread works on a body an earlier step left slightly broken.** When an earlier cut left
  a flaw in the body, for example a face with no area where the cut ran along an existing
  wall, every Thread on that body failed with "this cut produced an invalid shape", although
  the thread itself was fine. Thread now refuses only when its own cut breaks a body that
  was sound.
- **Shell opens every face you pick.** Faces you select before pressing Shell are all
  opened, and while the thickness box is up you can click more faces to open them too
  (click one again to take it back out). Before, only the first face was opened and the
  rest were ignored. (GH #78)
- **Text on Face can move to another face.** Editing a text now has a Pick another face
  button: click a face and the text moves there, keeping its words, font and settings.
  When an edit earlier in the timeline left a text with "the target body no longer
  exists", the only way out used to be deleting it and typing it again.
- **A sweep starts from the end of the path nearest its profile.** A profile drawn away from
  its path, for example on a slightly tilted face on the other side of the part, could swing
  round the wrong way or run off past the end of the path, however the path was drawn. It
  now follows the path from the end closest to the profile. A sweep like that in an existing
  file changes shape to follow its path.
- **A slow step gets to finish.** One step that took over a minute, like a Mirror of a big
  body on an older PC, used to stop with "the geometry engine stopped responding", and the
  model never built again. A step now gets three minutes. After that, SindriCAD asks whether
  to keep waiting or stop, and names the step it is on.
- **A failed build names its step in the status bar.** It showed an internal id, or nothing
  at all, in front of the message.
- **A sweep that would fold over itself says so, and how to fix it.** When the profile
  reaches farther toward the inside of a bend in the path than the bend's radius, the
  inner part of the profile passes through the bend's centre and comes back on itself.
  The sweep used to build that body anyway, and it showed nowhere until a later step or
  the export broke on it. Sweep now stops with the size of the bend and the radius it
  needs, for example "the profile reaches 3.01 mm toward the inside of a 2.03 mm bend ...
  make the bend's radius more than 3.01 mm". A file with a sweep like that shows the
  message on the sweep until the bend is widened.
- **A cut along an existing wall meets it exactly.** A sketch traced off a body's own
  edges, for example a cut on a pocket floor that follows the pocket's walls, could land
  a millionth of a millimetre off those walls. The cut then left a face with no area
  along the wall, which made the body invalid: a Thread on it was refused, and the export
  was not closed. Traced edges are now put back on the walls they came from.
- **A Join never loses material.** When the geometry kernel could not merge two shapes, a
  Join could come back with less than it started with, even nothing, and the body was
  replaced without a word. It now stops with an error and leaves the bodies as they were.
- **A part with several fillets or chamfers rebuilds in seconds on a slow computer.** Each
  fillet or chamfer waited up to 25 seconds for a safety check that was still starting up,
  so reopening a simple part could take minutes. Now that wait happens at most once, and
  later edits use the check properly.
- **Extruding while the geometry engine is still starting no longer makes everything
  vanish.** Your sketch now stays on screen until the body made from it appears. The status
  pill now says the geometry engine is starting, instead of the old red "connecting" message.
- **Sweep along the edges of a body.** Sweep now asks what the profile should follow: a
  sketch path as before, or edges of a body. Pick edges the way you pick them for a fillet:
  one click follows an edge and every edge it runs smoothly into, so a whole rim takes one
  click, and Shift-click takes just that edge. The path does not have to be flat, which
  makes ribs and lips along a curved rim possible. You choose Join, Cut or New Body.
  Editing the sweep opens its path again so you can change the edges. The path follows the part
  when you edit it upstream, and a closed rim that bends in 3D, which used to fail, now
  builds.
- **Plane at Angle and Plane Normal to Edge.** Two new planes under Construct. Plane at
  Angle turns about a straight edge, sketch line or origin axis, at an angle to a face or
  plane, starting at 90°, so you can stand a plane square to another plane along a line.
  Plane Normal to Edge stands a plane across an edge or sketch curve, at its start or
  anywhere along it, ready for a sweep profile. Both move with the edge, line or face they
  were made from when you change it (GH #64).
- **A fillet stays on its edges when you suppress something upstream and bring it back.**
  Suppressing an earlier fillet could move a later fillet's pick from an arc onto the
  straight edge beside it, and two picks on a split edge could collapse onto one short
  piece, both for good and without a word. Now a pick is only updated when it clearly found
  the same edge again. If it can't tell, the amber note stays until you pick the edge again.

### Interface

- **Keys pressed while a dialog is open no longer reach the model behind it.** Delete used to remove the selected feature, and a tool key started a tool. Tab stays inside the dialog, and pressing Enter on Cancel in the publish form now cancels instead of publishing.
- **When a step you just made fails, its message stays until you dismiss it**, and the step is selected so you can fix it right away. Opening another document no longer leaves a feature selected there, and that document's own failures are always reported.
- **Extrude and Loft tell you when the profile you want is behind a body**, and what to do about it.
- **Messages fit small windows.** Error messages no longer cover the view buttons, the keyboard shortcut list scrolls, and a long status no longer breaks the document name in two.
- **Measure reads exact sizes.** Area and length come from the real geometry instead of the display mesh, and circles, arcs, cylinders and spheres also show diameter and radius. "Centers" between two hole rims is right when the holes differ in size. A value that is only approximate is marked with "≈".
- **Print the keyboard shortcuts.** Press ? (or Help > Keyboard Shortcuts) and click Print… at
  the bottom of the list. You get a one-page, black-on-white sheet with the keys as they are set on
  your computer, so a key you changed in Help > Customize Shortcuts is printed as you changed it.
  Choose "Save as PDF" in the print dialog to keep it as a file instead.
- **Pick a default folder for files.** Settings > "Default folder for files" sets where Open,
  Save, Import, Export and Insert start. A document that already has a file still saves next
  to it. Clear goes back to the folder your system picks.
- **Settings no longer shows "Restart now" all the time.** It is meant only after a language
  change, and clicking it restarted the app.
- **A number you type is the number you get.** When Fillet, Chamfer or Offset Plane could not
  read what you typed, they committed the last dragged value. Now the box turns red and the
  tool stays open. Fillet and Chamfer at 0 say there is nothing to commit.
- **Angle and count parameters keep their value in inches and cm.** Typing 30 into an angle
  parameter in the Inspector stored 762, and a count of 6 stored 152.4. Now they store what
  you typed. Parameter rows take expressions, say why a value is refused, and length rows
  show their unit. The Parameters dialog and the fx tooltips show values in your unit too.
- **Changing the unit with a tool open keeps your number.** The labels change and the value
  is shown as the same length in the new unit: 10 mm becomes 0.3937 in and still makes 10 mm.
- **Tab moves between Inspector fields, and a value you click into is selected.** Typing
  now replaces the number instead of adding to it, and Tab commits it and moves to the next
  field with that value selected. A new pattern opens with its count ready to type over.
  Enter still leaves the field as before.

- **S opens the command palette.** Press S anywhere, in a model or in a sketch, and a search box opens at your cursor. Type to filter every command, use the arrows to move, and press Enter to run the top one (GH #77). Sketch no longer has a key: use the ribbon, the palette, or L/C/R/A/P. In a sketch, Escape takes you back to Select. Either can get a key back in Help > Customize Shortcuts, and Ctrl+K still opens the palette.

### Viewport

- **Hidden bodies and edges no longer get picked.** Hiding a body with the eye left its edges pickable, and a body shown again could not be picked. Fillet, Chamfer and the sweep path no longer take an edge behind the face under the cursor.
- **Delete on a face no longer removes a whole feature on the second press.** Hiding a body also drops what you had selected on it, so Delete can't change a body you can't see.
- **Press/Pull, Offset Face, Thicken and Delete Face say when a face selection spans several bodies**, and work on the first body's faces. The step used to fail.
- **A face no longer stays lit** after the pointer leaves the 3D view or after switching to Bodies.
- **Right-click a side of the view cube and "Set from face" works again.** In installed builds it took the click and changed nothing. The graphics switches in the View menu now wait for the next start, as they say.
- **Materials for bodies: glass, plexi, metals, wood and more.** Right-click a body >
  Appearance... and pick from 15 presets (plastics, rubber, aluminium, steel, chrome, brass,
  copper, gold, glass, plexi, light and dark wood), then any colour and a roughness. Metals
  reflect, glass and plexi are see-through, wood shows grain. It is how a body looks, not
  what it prints in: printing and 3MF export keep each body's print colour (the menu entry
  is now called Print color). View > Print colors shows the print colours instead. Each
  change is one undo step, and GLB export carries the materials (glass as real glass in
  Blender and other viewers).
- **A body's new colour shows as soon as you pick it.** Choosing a colour from a body's Color menu left the body selected, and the selection colour hid the new one until you pointed at each face in turn. Picking a colour now deselects that body, and pointing across a selected body no longer takes its highlight off one face at a time.
- **Middle-drag can pan now.** If you learned the other common CAD mouse layout, pick "Mouse: middle-drag pans, Shift+middle-drag orbits" in the View menu. The choice is remembered, Alt+left-drag follows it, and a sketch locked to its plane still only pans. The default is unchanged. (GitHub #76)

### Import

- **3MF files import where the file places them, at the right size.** The file's unit, plate positions, scaling and repeated copies are all honoured, so a slicer plate no longer collapses onto the origin and an inch file is no longer 25.4 times too small. Documents with an older 3MF import are offered "Update import from source", and the dialog says how far parts move and what size the model becomes. Nothing is re-imported on its own.
- **Mesh files with an upper-case extension, such as PART.STL, import as editable solids** instead of reference scans.
- **Rotating a reference scan with Move turns it about the pivot.** It turned about the world
  origin, so the scan landed away from where the preview showed it. A scan you already
  rotated this way moves to where the preview put it.
- **Binary STL files whose header starts with "solid" are counted right.** SolidWorks writes
  these. They counted as 0 triangles, so a very dense one skipped the reference-scan path and
  went into the slow path that can hang.
- **Mesh imports check their bodies on every core.** The whole-body checks during an import
  now run in parallel and give exactly the same body, byte for byte. The reported phone case
  imports in about 46 seconds instead of 53 on a quiet machine.
- **A dense architectural STL skips a plane rebuild that cannot help.** When I rebuild a
  dirty mesh from its planes and too many regions would stay triangles (47,569 faces on a
  reported house model), I now go straight to the plain import instead of joining them all
  first. That house still comes in as a view-only mesh, not an editable body, but in about
  3.5 minutes where it ran for more than 12 before. The choice depends on the file only,
  never on how busy the computer is.
- **An import remembers where it came from.** Every import now records which file it was
  read from (a fingerprint of its bytes) and which version of my importer made it, and a
  mesh file up to 48 MB is carried inside the .sindri, so the document can be updated from
  its source on a computer that never had the file. A 1.2 MB phone case STL adds about
  0.3 MB to its document. A file over 48 MB is not carried, and the import says so.
- **Importing the same file again is instant.** The same bytes imported again with the same
  importer come back from a cache instead of being recognised all over again: under a second
  instead of about a minute on a 25,000-triangle phone case.
- **Update Import from Source.** Right-click an import on the timeline to rebuild it with the
  current importer, from the copy inside the document or from the original file. Before
  anything changes I build the document both ways and show you every later feature: whether
  it stays the same, changes (with its bodies, faces and volume before and after) or fails
  after the update. Update applies it as one step, and Undo puts the old import back exactly.
  A document whose imports were made by an older importer gets a notice offering the update;
  nothing is re-imported without you asking.
- **The same file gives the same body on any machine.** My surface search used to race the clock,
  so on a busy machine it skipped steps: the reported phone case came in at 868 faces on a quiet
  machine and at 1,734 or even 3,686 faces with nothing recognised on a loaded one. With the mesh
  on screen while it works, the search now always finishes every step. Only a search that is
  still going many minutes past the import's usual time is cut short, and you can still stop an
  import at any time. Imports made before this are offered Update Import from Source.
- **The mesh shows first.** While an STL, 3MF or OBJ is being recognised, its bare mesh is
  on screen within a fraction of a second, in grey, and the finished body replaces it when the
  import is done. Stop still cancels the import, and the grey mesh goes with it.
- **Split works on imported STLs with hair-thin triangles.** Many exporters leave triangles
  a millionth of a millimetre thin. On a flat side they could make the imported body invalid,
  and Split then refused it as damaged. The import now keeps them apart, so the body is valid
  and splits.
- **An imported STL with hair-thin triangles keeps more of its flat sides whole.** When merging
  a flat side came out broken, I meant to keep apart only the thin triangles inside that side,
  but that step never found them, so every thin triangle in the file was kept apart. It finds
  them now, so those sides come in as fewer, larger faces, with the same shape and still valid.
- **Press/Pull works on a flat face beside a faceted curve.** On an imported part, a flat face
  next to a curve I did not recognise, or next to a rounded corner that met it a hair off
  tangent, was refused as "a tessellation facet": the floor and the outer walls of an imported
  phone case could not be pressed at all. I now refuse only a face whose shallow neighbours are
  about its own size, which is what a facet of a curve looks like, so every facet still refuses
  and the large flat faces beside them press. A document whose Press/Pull was refused for this
  builds when you reopen it, and features after it that pick faces of that body can land on
  different faces. On a part whose curves stayed faceted, a few large flat faces that cut
  across a rounded edge of the original press now too (3 faces in 2 of my 60 test parts), and
  they move as the flat faces they are. When a push on one of these newly freed faces comes back
  broken or moves less than half of the material it should, I refuse it in words, as before,
  instead of keeping the result.
- **Slots through an imported plate come back as exact slots.** When I could not recognise the
  curves of a mesh as a whole, a slot or rounded cut-out through a flat plate came in as a strip
  of 20 to 40 narrow flat faces, and merging the plate's flat faces could fail outright on two
  points a few hundred-thousandths of a millimetre apart. I now merge past those points, read
  each such cut as an outline of straight sides and round ends, and rebuild it as that exact
  shape, 4 faces for a slot, so its rim takes a fillet, a chamfer or a Split. The reported phone
  case now comes in editable with all 61 slots exact, where it used to arrive with 13,022
  faces, too detailed to edit. A polygon hole stays a polygon, a
  drafted or tapered cut stays as it was, and every rebuilt outline is checked against your
  mesh first: when the result does not match it, I keep the flat faces as before, and the import
  message says how many cuts I rebuilt.
- **Curves are recognised on imported parts whose flat faces had to be cleaned up first.** When
  the flat faces of a mesh came in broken into many pieces and I could not recognise its curves,
  I cleaned the flat faces up but then kept every curve as a strip of flat faces. I now look for
  curves again on the cleaned-up part, and keep that result when it is editable and has no more
  faces. On that cleaned-up part, one curve I cannot rebuild cleanly no longer costs every other
  curve I found: I leave the pieces next to it flat and try again. A rounded corner that bends
  around another curve no longer becomes a chain of slightly tilted cylinders it never was. The
  reported phone case now comes in with the rounded edges of its walls as real curves, where it
  used to arrive with 1,734 faces. When the result does not pass my check against the mesh, for any
  reason, I fall back to the cleaned-up part with its rebuilt cut outlines, and then to its
  flat faces.
- **A chamfer round a rounded corner comes back as a cone, and the edge beside it takes a
  fillet.** A mesh gives such a chamfer as one row of facets, and I never recognised it: it came
  in as flat strips, or on some parts as a chain of slightly tilted cylinders. A fillet or a
  chamfer of the straight edge next to it then ran into those strips and failed. I now rebuild
  the band as the exact cone it is, with its edge on the flat face as a true arc, also at a
  corner the part cuts short. The reported phone case comes in at about 870 faces instead of
  1,340, and a 0.5 or 0.2 mm fillet or a 0.5 mm chamfer of its lip's inner edge now builds. A
  band on a polygon of fewer than 16 sides stays flat, and a band that meets its neighbours
  smoothly, as a small fillet does, is not taken for a cone.
- **The curve search on a cleaned-up part no longer runs twice for one loose corner.** When my
  rebuild of a part's curves left one flat face with a needless point-sized edge where two of its
  edges already meet, I threw the whole result away and searched again without the curves next
  to it. I now drop that edge, check the part again, and keep it. The reported phone case
  imports about 4 seconds sooner and keeps two more rounded slot ends.
- **Large meshes import faster.** On a mesh with thousands of faces I now skip a curve search that
  could not bring it under the editable limit, and I give curve recognition a time limit inside
  the import's own, so a slow step is left out instead of the whole import running out of time.
  The reported phone case imports in about a minute, with the time it saves here spent on
  recognising more of its curves.
- **An imported part is never left with loose edges.** When rebuilding the curved surfaces of
  an import would leave edges more than 0.1 mm apart, the import keeps its flat faces instead.
  Loose edges made Split and other operations on the part take minutes.
- **Split cuts imported parts it used to call damaged.** An imported part is only as exact as
  its tolerance, and cutting it shifts its volume very slightly. Split took that for damage and
  left the part whole: a rotated plate with one hole was enough. It now allows for the part's
  tolerance, and still refuses a cut that really loses or doubles material.
- **A part split on one of its own faces can be extruded.** Splitting an imported case on the
  plane of its back panel's top face left an empty copy of that face in the body, and Press/Pull
  on the panel then refused it as an ambiguous face. Split now drops a piece with no material in it.
- **Import progress shows again.** For about a week no import sent its progress to the app, so
  the busy chip sat on its first step without a percentage. The chip moves through the steps
  again, never goes backwards, and starts over when a crashed import is read a second time. A STEP
  import's bar no longer sits near half way through its longest step and then jumps to the end.
- **Split cuts an imported part with a hole next to a needle triangle.** Rebuilding the hole's
  rim could leave a tiny looped edge, too small to see, and Split refused the part as damaged on
  some axes. The import now removes those loops.
- **An imported mesh is checked against itself before it arrives.** After rebuilding a mesh's
  surfaces, I now compare the result with every triangle of the file. If a rebuilt surface ended
  up off the mesh, or the solid came out open, empty or inside out, I try the next simpler
  version (flat faces, then the mesh's own merged triangles) and use the first one that matches.
  If none does, the file comes in as a reference scan and the message says which check failed.
- **Flat faces of an import no longer move.** Merging the facets of a flat side used to be allowed
  to shift them by up to 0.12 mm, which flattened real small steps. They now stay within a few
  thousandths of a millimetre of the mesh, so a 0.05 mm step comes in as a step.
- **An inside-out STL comes in the right way round.** A mesh whose triangles all faced inwards
  imported as a solid with negative volume, silently. I now turn it outward and say so. A hollow
  part keeps its hollow.
- **A stray sheet in an STL stays a sheet.** A loose open surface next to a solid used to come in
  as a broken solid. It now comes in as a separate surface body beside the valid solid.
- **A mesh that crashes the geometry engine after it was read is read again, not scanned.** I now
  read it again without merging its faces, instead of falling straight back to a reference scan.
  A small mesh comes back as a solid; a detailed one comes in as reference geometry you can
  Thicken.
- **Specks with no volume are left out of a mesh import.** A few exporters leave tiny closed
  scraps of zero thickness beside the real part. They no longer come in as junk bodies, and they
  no longer send the whole file to a reference scan.
- **Simplify Mesh no longer leaves a broken body.** When merging faces would make the body
  invalid, Simplify Mesh now keeps the body as it was.
- **Big mesh imports are much faster.** A large closed mesh is now read in seconds instead of
  minutes: a 147,000-triangle model went from about 14 minutes to about a minute and a half, and a
  94,000-triangle scan from over 5 minutes to one. Some smaller imports take a few seconds longer
  than before, because each one is now checked against its triangles.

### Export

- **Exported files carry the names you gave your bodies.** Separate part files, STEP parts and GLB objects use the name shown in the Browser. File names keep spaces and brackets, where they used to become underscores.
- **STEP export keeps names with accents, Chinese or Japanese characters and emoji.** "Gehäuse" no longer comes out as "GehÃ¤use".
- **Textured bodies exported as GLB no longer show see-through gaps in viewers.**
- **3MF and STL exports come out closed where a part has a hair-thin edge.** Where two
  curved surfaces meet at a tangent, the kernel can leave an edge a few hundredths of a
  micron long, and the export had a hole that size, which PrusaSlicer reports as
  non-manifold. Those edges are now closed up.
- **"Open in OrcaSlicer" lands on your U1 preset again with OrcaSlicer 2.5.** Orca 2.5
  keeps its printer, process and filament presets in one packed file per brand instead
  of the folders of files earlier versions used, so I could no longer find the
  Snapmaker preset your own printer preset is based on. Orca then opened the file on a
  throwaway printer named after it, with settings it refused to slice. I now read
  those files too, and keep reading the old folders for Orca 2.4 and earlier. The
  project now opens the way Orca itself opens your printer: on the process, the
  filament in each slot and the plate you last used on it, instead of one guessed
  filament in every slot and Orca's Cool Plate. Each slot also prints at its own
  filament's nozzle temperature; a PETG slot used to come out at the PLA
  temperature of slot 1. A filament you tuned from a Snapmaker preset that has
  since been renamed is found again, presets saved while signed in to Orca and
  presets you made from scratch are found too, and a filament from Orca's shared
  library gets that library's bed temperatures rather than another brand's. When I
  have to use another printer than your active one, or a process or filament of
  yours can't be read, you are told which one and why.
- **File > Save Image saves a clean shaded picture of your model.** It writes a PNG with no
  grid, ViewCube, highlights or construction planes. You can pick the viewport background,
  white or transparent, and the size: the window's, 2×, 1920×1080 or 4K. View > Ground Grid
  now turns the grid under the model off, and remembers it.

### App

- **If the geometry engine cannot start, I say so and why**, for example when antivirus software blocked a file, instead of staying at "connecting to sidecar…".
- **Bug reports arrive complete.** Busy sessions used to lose the kind of report, your language and your graphics details. If a report can't be sent, the message says why, and Send can't be clicked twice.
- **Publishing to TinkerAtlas accepts long titles in Japanese, Chinese and other non-Latin scripts.**
- **SindriCAD no longer comes with my own test printers.** Every install was set up with my
  two printers, so the palette showed a red "offline" dot and the app checked an address on
  your home network every 30 seconds. If your printer list is still exactly those two, it is
  moved aside once (to printers.json.bak) and you start with no printers. With none set up,
  there is no dot or sync button, nothing is sent over the network, and Send to Printer and
  Camera say no printer is set up yet. A list you changed yourself is left alone.
- **SindriCAD starts from a network share on Windows.** Run from a folder on a NAS or
  another PC, the geometry engine could not start and showed "DLL load failed while
  importing _multiarray_umath" with "The parameter is incorrect". The engine is now started
  through the share's ordinary network path, which that check accepts.
- **Updating says what it is doing.** After Restart & update, a note with the download's
  progress now stays up until SindriCAD restarts; before, it flashed for a few seconds over
  a download that can take minutes. And if the update cannot be installed, it says why.
  From the update prompt at startup, a failure used to go unreported.
- **The window opens centred.** On Windows it used to appear in the upper right corner. It now
  opens centred on the monitor it starts on.
- **A slow import asks before it is stopped.** An import that showed no progress for its whole
  time limit was stopped there, even when it was a big file on a slow computer that only needed
  longer. It now asks you instead, the way a slow step in the timeline does: Wait gives it more
  time (the button says how much, at least 5 minutes) and asks again if it is still stuck after
  that, and Stop ends it cleanly, adds nothing, and leaves the file ready to import again.
- **On Windows, a processor too old for the geometry engine is named as the cause.** If the
  engine cannot start because the processor lacks SSE4.2, I now say so plainly instead of
  suggesting antivirus or a damaged install, and the log names the processor.
- **Resizing the window does less work per step.** The 3D view is no longer resized several
  times in one frame while you drag. On Linux I also added a guard that may reduce one way the
  window can get stuck following the mouse after a resize. I have not been able to
  reproduce the reported freeze, so this is a mitigation, not a confirmed fix.

## 0.1.274 (2026-10-29)

### Sketch

- **A second click on the same spot no longer makes an invisible shape that stops the
  sketch building.** With the rectangle, circle or line tool, clicking twice on one spot
  made a shape with no size. It drew nothing and could not be clicked, but the sketch then
  refused to build, and every extrude from it failed. The second click is now ignored, so
  you just click again. A sketch that already holds such a shape is fixed by opening it and
  closing it again: shapes with no size are removed, and a notice says how many.

## 0.1.273 (2026-10-28)

### Sketch

- **Every closed area in a sketch can be extruded, including ones bounded by circles that
  only touch.** Where a circle rested on a line or on another circle, the sketch could lose
  track of the areas around that touch point. They showed unshaded and could not be picked,
  even though they were plainly closed. In one reported sketch, four of its seven areas were
  missing; another known sketch was missing two. Both now show every area.

## 0.1.272 (2026-10-28)

### Display

- **A graphics self-test, and fixes you can try from the View menu.** Some graphics drivers
  draw edges and faces wrong in ways that cannot be reproduced on other machines. SindriCAD
  now tests at startup how the graphics on this computer handle depth, and bug reports say
  exactly what it found. If the way faces are kept behind their edges measures wrong, the
  app works around it by itself. The View menu also has four graphics fixes to try, one at
  a time; each applies after a restart.

## 0.1.271 (2026-10-24)

### Display

- **Clean edges on Intel HD Graphics 4000 and 2500 (Ivy Bridge).** These older Intel chips
  draw antialiased edges wrong, which showed up as stair-steps and stray lines along a
  model's edges whatever the depth settings. Chrome has worked around this for years; now
  SindriCAD does too. It smooths edges by drawing at twice the size on these chips, from the
  second start after updating, and says so once.
- **The view cube no longer touches the depth of the 3D view.** It used to clear a patch of
  the depth buffer in its corner every frame, which some older Intel graphics drivers get
  wrong. It now draws in front without clearing anything. It looks the same.
- **Bug reports say why depth precision could not be measured,** instead of a bare "?".

## 0.1.269 (2026-10-23)

### Display

- **No more stair-steps or ghost lines along a model's edges, on any graphics setup.** 0.1.265
  fixed the "squiggles" by fitting the 3D view's depth range to the model, but anything drawn
  close to the camera, such as a sketch, a plane or the grid, undid that, and some graphics
  drivers resolve depth more coarsely than they report. The view now uses a depth buffer whose
  precision does not depend on that range, so faces and edges stay clean either way. Bug
  reports also measure how much depth precision the graphics setup really has.
- **Sketches with many dimensions stay smooth when the view is drawn in software.** Every
  dimension label blurred the view behind it. Where the graphics driver falls back to
  drawing on the CPU, that blur was redone for every label on every frame: drawing a
  rectangle next to 20 dimensioned ones took 80 ms a frame instead of 25. The labels now
  sit on a plain dark background.
- **SindriCAD says when the 3D view is drawn on the CPU.** On Linux it now asks WebKit which
  renderer it really uses. If that is a software rasterizer such as llvmpipe, a notice says
  so, the tooltip on the fps readout names it, and bug reports carry it.
- **NVIDIA laptops that land on software rendering try another GPU setting.** If the
  shared-memory setting from 0.1.265 ends up drawing on the CPU, the next launch tries
  WebKit's default renderer instead. If that crashes, it falls back to the safe mode by
  itself, as before.

## 0.1.265 (2026-10-19)

### Display

- **NVIDIA Linux machines get GPU-accelerated drawing again.** The workaround for the NVIDIA
  launch crash made WebKit paint every frame on the CPU, which is why drawing could drop to
  20 fps. SindriCAD now keeps the GPU on and only changes how frames reach the window. If
  your driver still crashes with that, it falls back to the safe mode by itself and
  remembers it.
- **Faces and hidden edges no longer show through each other as "squiggles" in the
  perspective view.** On graphics setups with a shallow depth buffer, close surfaces fought
  over which was in front and drew stair-steps and dashed lines across the model. The view
  now spends its depth precision where the model is, so nothing changes on setups that
  already looked right.
- **Drawing with the size box open is lighter on slow Linux setups.** The W/H box no longer
  re-selects its figure on every mouse move, which cost about 5 ms a frame where WebKit
  paints on the CPU (most NVIDIA machines today). Typing still replaces the live figure.
- **Bug reports from Linux say how the window is drawn.** The startup log and every bug
  report now say which WebKit rendering settings were set, by you or by SindriCAD, and
  whether WebKit draws on the GPU or on the CPU. That is the first thing I need to know when
  a Linux machine runs slowly.

## 0.1.263 (2026-10-19)

### Files

- **Cmd+Q on a Mac asks before it throws your work away.** Cmd+Q and SindriCAD > Quit used
  to quit at once with unsaved changes. They now ask Save, Discard or Cancel, like closing
  the window. Quitting from the Dock still does not ask.
- **Exports write what is on screen.** File > Export, Export print project, Open in
  OrcaSlicer, Send to printer and TinkerAtlas Publish now leave out features past the
  rollback marker, suppressed features and hidden bodies. With every body hidden they say so
  instead of writing a file.
- **Export waits for the tool you have open.** While a tool shows a live preview, Export,
  the print project and Publish ask you to finish or cancel it first, so a file never holds
  a half-made feature.

### Sketching

- **Copy, cut and paste in a sketch with Ctrl+C, Ctrl+X and Ctrl+V.** The copy lands under
  the pointer with its constraints, dimensions and parameters, in the same sketch or the
  next one you open, and each paste is one undo step. Ctrl+C in a sketch also no longer
  switches to the Circle tool.
- **Mirror in a sketch brings the constraints and dimensions along.** Everything between the
  things you mirror comes with them, read the mirrored way: angles and X/Y distances turn
  round, and a copy across a slanted line keeps its right angles and parallels. The mirror
  image holds its shape when you drag it or edit one of its dimensions.
- **A copied or mirrored dimension keeps the parameter that drives it.** Change the
  parameter and the original and the copy both follow. A formula between copied dimensions
  holds between the copies, and Undo takes a copy's parameters away with it.
- **A point is held on the sketch origin only when you join it there.** A corner or line end
  that merely sits at 0,0 is free to move like any other; Coincident or Fix holds it, and
  drawing onto the origin with the snap still joins it (splines included now). Older
  sketches keep what they had: their points on the origin get that join when opened.
- **Typing a gap into a Horizontal or Vertical between two points moves the point you picked
  first.** Aligning a point to a rectangle's corner and then giving the pair a distance in
  the inspector used to shrink the rectangle and move the point only part of the way.
- **A 0 mm distance made with the Dimension tool reads as a distance again.** Horizontal and
  Vertical on two points are now their own constraints instead of a distance of 0, so the
  two no longer look alike. Older files show what they showed before; a file that holds the
  new kind opens with a "made by a newer version" note in older builds.
- **A 0 mm distance shows a 0 on the sketch.** It sits just beside its points and edits like
  any other dimension; before, it had no label at all.
- **Tangent from a line's end puts that end on the curve.** Click the line near its end,
  then the circle or arc, and the line touches it right there and is tangent there in one
  go, instead of touching somewhere further along. Clicking the middle of the line still
  lets it touch anywhere.
- **Constraint badges on a point near the edge of the view stay in the view.** The Fix,
  Coincident and Point-On badges flip to the other side of their point when their usual side
  would put them off screen, and only then, so they do not jump about while you pan.

### Modelling

- **Mirror works across a construction plane, not only XY, XZ and YZ (#64).** Mirror (under
  Move in the Modify group) lists your construction planes after the three base planes, and
  right-clicking a plane offers Mirror across this plane. The mirror follows the plane when
  you change its offset or the face it sits on. If the plane comes after the mirror in the
  timeline, the mirror says so instead of showing an internal id. Your first rebuild after
  updating is a slow one.
- **Primitives have a position.** Box, Cylinder and Sphere show Centre X, Y and Z in the
  panel, which a parameter can drive, and a new one rests on the grid instead of straddling
  the origin and stays on it as you resize it, until you type a Centre Z. Primitives in
  saved documents stay where they were.
- **A shell with no opening face now makes a closed hollow part.** You get a sealed cavity
  inside walls of the thickness you set, not a smaller solid. STL, 3MF and print exports
  keep any sealed cavity as a void, so the slicer no longer prints it full.
- **A hollow part exported as STL or 3MF imports back as one hollow body.** The cavity used
  to come back as a second, inside-out body.
- **A textured model exported as STL imports back as the bodies it was.** It used to come
  back with extra empty bodies of one sliver face each.
- **A detailed textured STL now imports as valid solids, not open shells.** It can take
  longer: about 4.5 minutes for a 120,000-triangle textured file, where the old fast path
  left two of its four bodies broken. A textured cylinder that used to take over 20 minutes
  now takes about 3.
- **Section waits for Fillet and Chamfer.** Opening Inspect > Section while Fillet or
  Chamfer was open put a second tool on the model, with the fillet's edges drawn through the
  cut away half. It now says to finish or cancel first. Starting Fillet inside a section
  still works.
- **A click right after something appears now lands on it.** A construction plane that was
  just made or moved, and the drag arrow of Section, Move, Press/Pull, Offset,
  Fillet/Chamfer and Split, could miss a click that came before the view had redrawn. Picks
  now test where things are, and the arrows are placed the moment the tool opens.

### Interface

- **Dialogs and the command palette no longer blur the model behind them.** The view still
  dims, so it is clear the window behind is not live.

### Installs

- **When the geometry engine cannot start on Windows because a file is blocked, the log now
  says which one.** If numpy's DLLs refuse to load, the engine writes the Windows version
  and every DLL it tried into its log before it stops, so a report tells me which file your
  antivirus or a damaged install stopped.

## 0.1.259 (2026-10-17)

### Support

- **The title bar shows how this month's running costs are funded.** A small heart pill
  ("Funding 44%") opens a panel with the progress, PayPal, Ko-fi and TinkerAtlas, and the
  welcome screen shows the same card. Nothing pops up by itself; the panel can hide the
  pill for good, and Help > Support SindriCAD still opens it after that.

### Sketching

- **Large sketches stay quick to work in.** Hovering, drawing and dragging slowed down with
  every line in the sketch, and dragging a whole line re-solved the entire sketch on every
  frame. A drag now solves and redraws only the geometry it can move, and snapping no longer
  measures the window once per point. On a 400-line sketch a line drag takes about a fifth
  of the work it did, and hovering about a tenth.
- **A big sketch no longer switches the constraint solver off.** A sketch with a hundred or
  so dimensioned shapes ran the solver out of memory on its first solve, and from then on
  nothing solved and drags stopped following until a restart. I now solve each independent
  part on its own, and if one connected part really is too big, I say so once and keep
  solving everything else. One connected part can now be about four times bigger before
  that happens: up to about 1,000 joined, dimensioned lines (it was about 280). While you
  drag a part that big, it follows the cursor unsolved and settles when you let go,
  so the view never freezes mid-drag.

### Welcome screen

- **The offline message is plain, and its Retry button is button-sized.** It used to
  stretch the full height of the pane.

## 0.1.254 (2026-10-17)

### Files

- **Closing the window asks before it throws your work away.** The X, Alt+F4 and the
  window manager's close quit at once with unsaved changes. They now ask Save, Discard
  or Cancel, like New, Open and Close, which gain a Cancel button too. On macOS, Cmd+Q
  still quits without asking.
- **Undo can no longer step back across File > Open, the recent list or Recover.** One
  undo too many brought the previous document back under the new file's name, and Save
  then wrote it over that file.
- **The welcome screen's recent files ask before replacing unsaved work.** A click on a
  recent file replaced the open document without the save prompt File > Open shows.
- **Recovered work is not offered again once you have saved it.** Recovering left the
  old snapshot behind, so the next launch offered the same work again.
- **Moving the timeline marker counts as a change.** The marker's position is saved in
  the file, but moving it never marked the document as changed, so closing could drop it
  without asking.

### Sketching

- **Copy in a sketch brings the constraints and dimensions along.** Every constraint and
  dimension between things you copied is on the copy too, with the same values, so the
  copy holds its shape when you drag or edit it. One that ties to something you did not
  copy, or to the origin, stays behind. A dimension driven by a parameter comes over as
  its current number.
- **A slot's length and a polygon's radius can be locked.** Lock Dimension used to say
  there was nothing to lock, and a drag stretched the slot anyway. Typing a value into
  either now locks it, as it already did for a rectangle's width.
- **Mirroring a rectangle across a slanted line gives its true mirror image.** The copy
  used to come out square to the sketch axes, up to 16 mm off. It is now four lines kept
  square to each other, as Rotate makes; across a horizontal, vertical or 45 degree line
  it is still a rectangle.
- **A point placed on a line's end, midpoint, a corner or a centre stays joined to it.**
  The Point tool snapped there but recorded no join, so the point was left behind when
  that geometry moved.
- **Showing all sketches no longer stalls on projects with many of them.** Clicking the
  Sketches eye, or the Bodies eye while sketches were shown, redrew every sketch from
  scratch. A sketch is now only redrawn when it changes.

### Modelling

- **Chamfers and fillets on bodies with many edges no longer stall on every value.**
  Dragging the size or clicking in another edge started a fresh helper process each
  time, about 2 seconds here and up to 16 on some Windows machines. One helper now stays
  ready and each step takes milliseconds. It holds about 270 MB while it waits and
  closes itself after ten minutes unused. Your first rebuild after updating is a slow
  one.
- **A STEP file with a sweep or revolve in it imports again.** Exporting such a model to
  STEP and importing it back crashed the geometry engine, and the error then called the
  file too heavy. The file was fine: a surface-tidying step I ran on import hit a crash
  inside the OpenCascade kernel, and that step is gone. If a STEP import ever crashes the
  engine again, I retry it once without that step and say plainly what happened.
- **Shell says so when it cannot hollow a body.** Shelling through a face whose rim
  blends smoothly into its neighbours (a fillet, a rounded sketch corner, a slot's flat
  side) left the body unchanged while the feature showed green. It now turns red and
  tells you to shell first and round the edges afterwards.
- **Clicking a body after a fillet lights the right body.** After a fillet or chamfer
  added faces to one body, clicking or hovering that body could light up the next body
  instead.
- **A fillet that runs into a corner an earlier fillet already rounded says which one.**
  On the tip of a pointed part, filleting the top edges first and the tip edge afterwards
  failed with "try a smaller value or use max_fillet()", though only about a tenth of the
  size fits there. The message now names the earlier fillet by its step in the timeline
  and gives the two ways that build at full size: add the edge to that fillet, or move
  this one in front of it.
- **Fillet and Chamfer wait for a running rebuild.** Started or reopened while the model
  was still rebuilding, they offered the old model's edges, or the blend's own edges.
  They now wait for the new model and say so.

### Languages

- **The SOLID tab, the view buttons, Fit and the Units label now follow your language.**
  They stayed in English in every language because the step that translates them never
  ran.

### Bug reports

- **Bug reports keep your username out in more places.** Paths on removable drives
  (`/media`, `/run/media`), names with accented letters in the engine log, and the
  import and texture file paths inside an attached document are now scrubbed too. Your
  body names and text are sent as you wrote them.

### Security

- **urllib3 2.7.0 to 2.8.0** ([GHSA-8988-9cw3-xx77](https://github.com/advisories/GHSA-8988-9cw3-xx77) and
  [GHSA-vxq7-64xx-v4gw](https://github.com/advisories/GHSA-vxq7-64xx-v4gw), high;
  [GHSA-gh4c-6fx4-qh6g](https://github.com/advisories/GHSA-gh4c-6fx4-qh6g), medium). urllib3 ships inside the
  bundled Python runtime, but the geometry sidecar never opens an HTTP connection, so none of the three was
  reachable in a shipped build.
- **vitest 4.1.10 to 4.1.11** ([GHSA-82fw-gwwq-j7x9](https://github.com/advisories/GHSA-82fw-gwwq-j7x9), medium),
  **source-map-js 1.2.1 to 1.2.2** ([GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q),
  high) and **nanoid 3.3.16 to 3.3.20** ([GHSA-2v37-7h3g-55p8](https://github.com/advisories/GHSA-2v37-7h3g-55p8),
  high). All three are test and build tools that are not part of the app you download.

## 0.1.251 (2026-10-16)

### Sketching

- **Circles and arcs that cross other shapes fill and select cleanly again.**
  0.1.248 cut a circle's touch point into every side of a rectangle or spline it
  crossed, which drew fan-shaped artifacts and left regions you could not select.
  A mirrored pocket now gets its own region too.
- **A centre rectangle and a 2-point circle lock what you type.** The typed
  width, height or diameter was lost when the box closed. It is now a locked
  dimension, as it already was for the other drawing tools.
- **Zoom, pan and orbit work with the pointer over a dimension.** The scroll
  wheel and a middle or right drag on a dimension or constraint badge now move
  the view. A right-click without moving still opens the badge's menu.
- **Dimension arrows stay the same size while you zoom.** Arrowheads and
  endpoint dots no longer grow or shrink until the next edit.
- **A fixed arc centre stays put** when you drag a line joined to the arc.
- **Coincident moves the point you picked, not the shape you put it on.**
  Putting a circle that is lined up with other circles onto a line could shift
  the rectangle around that line as well.
- **Horizontal and Vertical between two points show as H and V**, in the sketch
  and in the list, instead of a 0 distance named after the other axis.
- **Drawing from a line's midpoint holds the new point at the middle.** It used
  to keep the point only somewhere on the line.
- **Mirror keeps slots and polygons.** Mirroring one used to leave a single
  point.

### Modelling

- **Fillet and chamfer pick only real edges.** While the tool was open, edges of
  its own preview could be clicked or pulled into a chain, and they then landed
  on other edges of the part: a corner filled all the way down, a chamfer that
  tapered, or an "ambiguous edge" error. Picks and chains now come from the part
  as it was before the feature.

### Bug reports

- **Your Windows user name stays out of bug reports.** One line of the engine
  log attached to a report showed it. That line, and logs already on disk, are
  now scrubbed.

## 0.1.248 (2026-10-12)

### Sketching

- **Typing a number keeps the line where it is.** An angle dimension typed onto
  a line that already sat at that angle could flip the line to the other side.
  The number is now always the angle you see, and the line keeps its side.
- **Angle dimensions read the angle you see.** A line drawn right to left used
  to show the supplement (150 instead of 30). The angle now follows where the
  label sits, and right-click on an angle offers **Flip side**.
- **A typed size is locked.** A width or height typed for a rectangle, or a
  diameter typed for a circle while drawing, becomes a locked dimension.
- **No more duplicate constraints.** Clicking Parallel, Perpendicular, Equal,
  Collinear, Concentric or Tangent on a pair that already has it does nothing
  instead of stacking a redundant copy. This also covers a tangency kept by Trim
  or added while drawing, which is where a second, amber Tangent came from.
- **Tangent anchors at an end** that already touches the other curve; clicking
  elsewhere still gives a free tangent.
- **Horizontal and Vertical work on two points**, lining them up on that axis.
- **Drag a dimension that sits on a line.** A click still picks the line, but a
  drag now moves the dimension.
- **The point under a Coincident or Point-on badge stays clickable.** Those
  badges sit just beside the point now.
- **Equal, Parallel and Perpendicular badges show on both lines or arcs.**
- **A Legend in the Sketch Palette** names every constraint badge and explains
  that amber means redundant and red means conflicting.
- **Snapping:** a circle's centre wins over its rim, curves snap where they
  cross, polygon and slot sides snap at their midpoints, and a midpoint snap has
  its own triangle marker.
- **Dimension arrowheads are one small size** at any length and zoom.
- **Dragging a circle that is tangent to a slot** stops at the end of the side
  whether you grab its centre or its rim.
- **Naming a dimension is easier to find:** each unnamed row in Parameters has a
  name button (typing name=value or double-clicking the label still works).
- **A parameter no sketch can meet is refused.** I keep the old value and name
  every sketch and constraint that blocks it, instead of leaving the model out
  of step with the number.
- **Parameter rows light up** when one side or point of a shape is selected.
- **Toggling a sketch's eye** updates the screen straight away.
- **Keep the sketch visible after Extrude** is a new setting (off by default).
- **View > Side Panels** hides the Browser, Parameters and help for more room
  on a small screen.
- **The sketch Copy button** has a tooltip so it is easier to find.

### Modelling

- **Extrude at a touch point.** A closed shape that ends exactly on a circle or
  arc now forms a region you can extrude, and the Extrude and Press/Pull
  preview always matches what gets built.
- **A small taper on a round extrude works** in both directions.
- **A cut that would empty a body is refused**, naming the body, instead of
  leaving it silently empty.
- **Extrude defaults to New Body** when the sketch does not touch any solid.
- **Fillet and Chamfer:** the radius box drags along the edges, and clicking a
  selected edge anywhere along it deselects it.
- **Saving a texture mid-rebuild** waits for the rebuild instead of saving off
  the preview, and a texture is saved on the face you clicked, not on the
  preview's crest (which could fail as an "ambiguous face reference").
- **Edges between two different bodies** always stay drawn, and hiding a body no
  longer erases a neighbour's outline.
- **After placing a primitive**, a one-time hint says Move (M) repositions and
  rotates it.

### Units and messages

- **Inch mode:** the right-hand panel and Text on Face take fractions like 1/16
  and show your unit.
- **Errors and warnings have a copy button.**
- **A message you are reading** is no longer pushed away by new ones.

### Installs

- **Installed builds use the tuned selection settings**; they had been running
  the defaults, and every build now fails if a file the engine needs is missing.
- **On Windows, an engine that fails to start because a DLL would not load**
  says that antivirus or a damaged install is the likely cause.

## 0.1.244 (2026-10-09)

### Fixed

- **The geometry engine starts again.** 0.1.241 left out a file the new Thread
  tool reads when the engine starts, so on every computer the engine could not
  start and nothing could be built, opened or imported. The installer now
  includes it, and every build checks the engine can start before it ships.
- **A scan imported into an empty document shows up.** A mesh big enough to
  come in as a read-only scan was dropped from the view when nothing else was
  in the document, so the import seemed to do nothing. It only appeared once
  the document had a solid in it.

### Changed

- **Trim keeps the curve it trimmed.** The piece you keep is still that curve,
  so what was built on it keeps working. A pattern of it copies the trimmed
  pieces, where it used to be removed. An extrude that starts from or runs up
  to one of its ends still finds that end, on whichever piece has it now. An
  extrude on an area beside the trimmed curve stays on that area, or on the
  bigger area the trim merged it into, as it did before. What you trimmed
  away is still gone, as before: an extrude that ran up to an end you trimmed
  off asks you to pick again, and a projection of the curve in another sketch
  keeps its last shape and says it lost its source.

- **Ctrl-click adds to the selection in a sketch.** In Select, Ctrl-click
  (Cmd-click on a Mac) adds a curve to the selection or takes it back out, as
  Shift-click does, and a box dragged with Ctrl held adds what it covers.
  While you draw, Ctrl still turns snapping off. The hint at the top of the
  view says which key does what. Asked for in
  [#17](https://github.com/MakerViking/sindricad/issues/17).

- **A drawing tool's size box no longer covers the tool icon at the pointer.**
  Rectangle's width and height box, and the boxes the other drawing tools, the
  hole and pattern tools and Offset open beside the pointer, sat right where
  the armed tool's icon rides, so one hid the other. The box now opens just
  below the icon.

- **Construction geometry is dashed in the colour of the rest of the sketch.**
  It was dashed orange, and selected it turned solid in the selection orange,
  so a selected construction line looked exactly like a selected ordinary one.
  It is now dashed in the same colour as the lines around it, and dashed in
  the selection colour when selected. A selected construction point gets a
  square around it.

- **A join whose only match was hidden says so.** An extrude, revolve, loft,
  sweep or thicken set to Join still adds a new body when the only bodies it
  reaches were hidden when you made it, the same as always, but it now warns
  and names the body instead of leaving you looking at an unexplained extra
  body with no word said.

- **Thread accepts a hole drawn at its nominal size, matches the size panel
  to it, and has its own Modify button.** A 6 mm hole threaded as M6x1 used
  to refuse: "the hole is 6 mm across, too far from M6x1's tap drill of 4.92
  mm." Most people modeling for printing draw a hole at the size they want
  the thread to read, not at the tap drill a machinist would leave, so a
  hole now matches a standard by either diameter, whichever it sits closer
  to; one drawn at nominal gets the tap-drill material filled back in first,
  so the cut lands the same thread either way, and the size panel's own
  guess at a picked face follows the same rule. A hole that matches neither
  names both sizes it would accept. A shaft still has to sit at nominal size,
  as before. Threads also now support multiple starts, and Tr8x8 is fixed to
  the real 4-start lead screw almost every printer uses: I had it as a
  single-start 8 mm pitch thread, which a real Tr8x8 nut (2 mm pitch, 4
  interleaved starts, 8 mm lead) will not fit. The size panel shows the
  start count in the label (e.g. "Tr8x8 (P2, 4 starts)") and lets you
  override it (1-8) for a custom lead screw; an old thread feature with no
  stored starts count still resolves to the standard's own natural value.
  Thread also moved out of Shell's dropdown to sit next to Fillet and
  Chamfer in Modify, so it's easier to find.

- **Import Mesh is now just Import.** It has always taken STEP files as well as
  meshes, and the old name hid that. Its tooltip lists the formats it reads.

- **Project says what it does.** The Project button in the sketch ribbon keeps
  its name and now explains itself in its tooltip: it brings edges of bodies
  and other sketches into the sketch, linked so they follow their source.

- **3D Mouse Settings says whether it found your 3D mouse.** A line at the top
  names the device it is reading, says that no 3D mouse was found, or names one
  it found but can't open and points to the fix. The test cube moves only with
  the puck of a 3D mouse, never with an ordinary mouse, and its heading now says
  so.

- **A bug report sent after a failed import says what went wrong.** The error
  message you saw when an import, export, open or save failed now goes into the
  report. And when the geometry engine crashes in the middle of an operation,
  the log now records which operation it was running and how far it had got.
  Before, a report sent right after a failed import could arrive with nothing in
  it that explained the failure.

- **Section's check button does something you can see.** The check, or Enter,
  puts the arrow away and keeps the cut on screen so you can sketch and work
  inside it. Before, it left everything as it was and looked like it did
  nothing. A kept cut now shows a chip at the top left of the view, such as
  "Section Z 12 mm", and the cross on it takes the cut away. Esc does the same
  once nothing is selected and no panel or menu is open, and so does Section
  again. The first time a cut stays on, I say so.

- **Section's number is where the cut is, not how far it moved.** The box
  used to call the middle of the model 0 and count from there. It now shows the
  cut's distance from the origin plane across the chosen axis, which is its X,
  Y or Z position, and labels the box with that axis. Dragging the arrow moves
  that number in round steps, and typing a number puts the cut there, below the
  origin too.

- **Snapping an endpoint onto the middle of a line, arc or circle holds it
  there.** Snapping onto an existing point already added the constraint that
  keeps the join from drifting apart; snapping onto the middle of a curve,
  not one of its named points, did not, so the join could still pull open
  on the next edit. A rectangle corner, or a line, arc or spline end, placed
  on a curve's middle by snapping now gets the same treatment: it stays on
  that curve, wherever the curve itself moves to. Asked for in
  [#17](https://github.com/MakerViking/sindricad/issues/17).

- **Dragging a point in a sketch with a lot of other geometry is faster.**
  Every drag frame used to re-solve the whole sketch, so a big sketch dragged
  slower than a small one even though the drag only touches the geometry
  connected to the point you're holding. A drag frame now solves just that
  connected piece, and everything else stays exactly where it is. Letting go
  still runs the full solve, so the final result is the same either way.
  Measured on a 400-entity sketch: about 5x faster per frame. Part of
  [#17](https://github.com/MakerViking/sindricad/issues/17).

- **The Bodies and Sketches folders have their own eye icon.** Click it to hide
  every body or every sketch in one go. Click it again and each one comes back
  exactly as it was — a body or sketch you had already hidden on its own stays
  hidden, instead of everything showing again.

### Fixed

- **A second Thread on an already-threaded hole or shaft now refuses, instead
  of silently cutting a second, badly misaligned thread into the middle of
  the first.** A thread's face reference can go stale once the hole is
  threaded, since there's no longer a plain cylindrical wall left to point
  at. If a second Thread lands back on the same hole anyway, I now check its
  axis against every thread already cut on that body and refuse, naming the
  feature that's already there, rather than cutting a short, out-of-phase
  second thread wherever the stale reference happened to land. Editing the
  existing thread, or deleting it first, both still work as before. A
  document with a single Thread on a hole or shaft rebuilds exactly as it
  did before this change.

- **A mesh heavy enough to crash the import outright now still comes in, as a
  scan.** One report had a scan STL fail with "the geometry kernel crashed on
  this operation" and no further explanation, twice in a row. That wording was
  for a different failure (an environment problem), not this one, and the
  import just stopped there. Now, if building a solid from the mesh takes the
  whole geometry engine down, I retry once on the path that never touches
  solid-building at all, the same one an over-dense mesh already uses, and the
  file comes in as a read-only scan instead of failing. You can see it, snap
  sketch points to it and measure it, but the modelling tools won't change it.
  Only a second, rarer failure (an unreadable file, or one too dense even for a
  scan) still fails, and it says so plainly instead of blaming the kernel.

- **Shift-drag at a Break only pulls apart what Break actually cut.** It used
  to pull apart the end of any line, arc or spline, or any sketch point,
  that shared a spot with another curve's end, so Shift-dragging a polyline
  corner opened it too, and that no longer reproduced itself once the sketch
  was reopened. Shift-drag now pulls ends apart only where Break cut a line
  or an arc, and a straight joint that looks exactly like one: two lines
  drawn end to end in one straight line, or two arcs of one circle meeting
  end to start. Anywhere else, like a polyline corner, Shift-drag moves the
  point as a plain drag does. Right-click Disconnect still works anywhere an
  end shares a spot with another curve's end and no constraint holds it
  there.

- **An operation stopped by another one no longer says the kernel crashed.**
  When more than one window or tool is connected to the geometry engine,
  cancelling an operation in one of them, or one that stalls or runs out of
  time, restarts the engine and stops whatever the others were running or
  waiting on. Those said "the geometry kernel crashed on this operation", as if
  something was wrong with the model, and a rebuild could blame one of its
  features for it. They now say they were stopped because another operation
  was cancelled, and to try again. One further back in the queue got no answer
  at all, so the app waited on it until it was closed; it now gets the same
  answer.

- **Filleting one edge no longer drags in edges nowhere near it.** Clicking an
  edge of a fillet or chamfer follows it into whatever blends smoothly from
  it, same as before, but that used to also catch a side edge or a
  near-duplicate ring a tessellation artefact leaves a hair off the true one,
  whenever its angle at the shared corner happened to read as smooth too. It
  now also has to stay on the same flat loop, when that loop has a rounded
  corner to tell its plane from. A perfectly straight-sided loop (no rounding
  anywhere yet) still can't be told apart this way, so I added Shift-click: it
  adds just the edge you clicked, skipping the chain every time.

- **Opening a STEP or mesh file no longer asks you to save first.** File > Open
  adds those to the document you have open, so it now asks "Save your changes
  before opening another document?" only when you pick a SindriCAD document,
  the one thing Open replaces. Before, answering Discard also threw away the
  recovery copy of a document that was never closed.

- **A sketch on a construction plane is drawn where the plane is.** Changing
  the Offset of the construction plane a sketch sits on moved what the sketch
  made, but the sketch's own lines stayed drawn at the old height, and opening
  the sketch to edit it put you on the old plane. Both follow the plane now.

- **`1/16` typed into a sketch dimension in inches is 1/16 inch.** It used to be
  a sixteenth of a millimetre, and `1/16 in` came out as one divided by 16
  inches.

- **Offset says which side it is on, and a typed distance stays on the side
  you already picked.** The box only ever showed a magnitude, so while
  dragging there was nowhere to read which way the offset was going to land.
  It now says "inward" or "outward" right in the prompt. Typing a plain
  positive number used to force the offset outward no matter which side a
  drag had already chosen; it now only sets the distance and leaves the side
  alone. A minus sign still means "the other side," literally.

- **Offset's preview and side no longer wait on the mouse after Tab.** Tab
  locked the field at the right value, but the preview and the inward/outward
  prompt kept showing wherever the cursor last was until you moved the mouse
  again. Locking a field now redraws immediately.

- **Offset honours the Construction checkbox.** With it ticked, Offset still
  created ordinary solid geometry. The copy it makes is construction now,
  like every other tool's.

- **A rectangle's dimension badges stay outside it after a corner fillet.**
  Filleting or chamfering a corner turns the rectangle into separate lines
  and an arc, and the sides that were not touched had their badges default
  to the inside of the shape instead of the outside.

- **A coincident constraint on a polygon prefers its centre over a vertex
  that happens to sit nearby.** A hexagon sized so a corner landed close to
  the point being picked bound that corner instead of the centre, so a
  locked distance to that point grew the hexagon rather than moving it.
  Picking near a shape's centre now favours the centre whenever it is in
  reach at all, even when a vertex is closer.

- **Equal and Tangent from the right-click menu hold on circles and arcs.**
  Equal on two circles, and Tangent on an arc or on two circles, added a
  constraint that did nothing and was dropped by the next edit. They now add
  the same constraints the Equal and Tangent tools do.

- **Move, Rotate and Scale no longer move the origin's axes.** A click at 0,0
  in Select picks an axis, and moving a selection that included one moved the
  axis too. For the rest of the session, anything put on that axis or made
  collinear with it followed an axis that no longer ran through the origin.

- **Longer text in a sketch shows while you type it.** A card-length text typed
  at a normal pace went blank after about 40 characters and could take more than
  a minute to appear after Add, and Finish Sketch waited behind it. While a text
  is being drawn I now skip the keystrokes in between instead of queueing every
  one, and keep the last outline on screen until the new one is ready. A long
  text also stays on screen while you drag it, instead of disappearing until you
  let go. Two identical texts in one sketch now each show in their own place
  instead of one on top of the other.

- **A text the font cannot draw says why, and you can still get to it.** One
  character the font has no glyph for, such as 🎉, means the whole text cannot be
  built. It used to vanish with nothing said until Finish Sketch, and once added
  there was nothing to click, so it could not be fixed. The text panel now names
  the characters the font cannot draw, and a font that can when one is installed,
  and a text already in the sketch says it in a message. The text shows as a
  dashed frame where it would be, which you can select, drag, delete or
  double-click to edit. Changing the text or the font tries again, and so does a
  text that failed because the geometry engine could not be reached.

- **Extruding an area with a loose line end in it gives a sound solid.** A line
  that overshoots into a closed shape left its end inside the area, and
  extruding that area made a damaged solid with extra faces in it. I ignore
  the loose ends for every area now, not only for sweep and loft profiles, and
  an extrude you already made picks the same area as before.

- **Press/Pull works on a drafted body after you have pressed one of its
  sides.** A face that meets one neighbour at a shallow angle, like a draft or
  a lead-in chamfer, was refused as one facet of a curved surface. I now refuse
  only a face in a run of shallow angles, the way the facets of a curve I did
  not recognise sit. Offset Face on such a face is tried in a sandbox first and
  says so if it would have crashed the geometry engine.

- **An old revolve, loft, sweep or thicken cuts what it cut when you made it.**
  These used to go by which bodies were hidden right now, so hiding a body
  could make an old revolve fail with "Cut removed nothing" the next time the
  document opened, with a message about an extrude. Like an extrude, each one
  now leaves alone only the bodies that were hidden when you made it, and one
  made in an older version leaves none alone. A cut that only reaches hidden
  bodies is now a warning that names the body and says how to cut it, instead
  of an error, and a cut that reaches nothing names the feature you made.

- **A projected straight edge no longer turns into a circle.** When a body
  changed under a sketch, a projected edge could come back as the rim of a
  cylinder next to it, and every dimension to that edge quietly stopped
  working: a hole placed 10 mm from a plate's edge stayed put when the plate got
  narrower. A projected line now only follows straight edges. When all I can
  find for it is round, or it already turned into a circle in a sketch you
  saved, I mark it as lost and say so instead of swapping it; project the edge
  again and dimension to it. Geometry dimensioned to projected edges now also
  follows them in the sketch you have open, and a parameter that moves an edge
  a long way moves the geometry dimensioned to it along with it, instead of to
  the far side.

- **A projected edge that lost its source says how to fix it.** The warning
  named the sketch by an internal code you could not find anywhere, and was
  gone in three and a half seconds. It now names the sketch the way the Browser
  lists it, stays up long enough to read (so do the other warnings about a
  document, like a dimension expression I had to drop), and says what to do:
  edit that sketch, delete the amber edge, pick the edge again with Project and
  put back any dimension that was on it. A Cut whose profile is placed by such
  an edge, like a hole dimensioned from it that stayed off the part, now says
  so and names the sketch every time the file opens, instead of only telling
  you the extrude doesn't reach any body and to drag the other way.

- **A dimensioned point drags in a sketch with a projected arc.** In a sketch
  that held a projected arc, like the rim of a cylinder, dragging a hole held
  by a dimension by its centre did nothing, and a moment later said projected
  geometry is fixed, as if you had grabbed something else. It now drags, along
  the line its dimension allows.

- **A Combine of many small pieces no longer makes the engine look stopped.**
  Checking each piece against the body could run for a minute and a half without
  a sign of life, so the engine was restarted as if it had hung, on every retry.
  It now reports progress through that check. A join made before this version
  still leaves out a piece under a thousandth of the joined body's size that
  does not touch it, even by a few microns, but no longer silently: I say how
  many pieces I left out and why, in a message after the build and on the
  feature's amber timeline chip. A Join extrude, revolve, sweep, loft or thicken
  made before this version says the same, and that includes a small body nearby
  that it took in and left out, which used to vanish from the Browser without a
  word. Its shape is unchanged. One case is still silent: when I cannot tidy
  such a joined body into clean solids, tiny floating pieces in it are dropped
  at the end of the rebuild with no warning. A join you make now keeps every
  piece; see the next entry.

- **A join takes in only what it touches, and keeps every piece.** A Join
  extrude used to take in every body whose bounding box it reached, so a lip
  joined under a lid pulled in the box it sits inside and welded the lid onto
  it, although the lip never touched the box. A Join from an extrude, revolve,
  sweep, loft or thicken, and an Intersect, now act only on the bodies they
  touch or overlap. A join, a Combine join included, also keeps every piece
  you give it: a piece that does not touch the rest, even by a gap too small to
  see, stays in the body as a separate piece instead of being dropped, and the
  feature's amber timeline chip says how many, so you can make it overlap or use
  Separate into bodies. Joins you made before this version build as they always
  have, so your documents keep their shape, and editing one keeps its old rule.
  To give an old join the new rule, delete it and make it again. Reported in
  [#41](https://github.com/MakerViking/sindricad/issues/41).

- **A moved body is drawn where you moved it.** If an earlier cut had left a
  tiny hidden chip in a body, moving that body could draw it at its old place
  until the document was next rebuilt from scratch.

- **Fillet and Chamfer no longer ignore a click on a rectangle, polygon or
  slot.** These shapes are one piece, not separate lines, so the tools lit the
  whole outline red and then ignored the click. Now they light only the side
  under the pointer, and a rectangle's or polygon's corner can be rounded or
  bevelled (see Added). A slot says it has no corner to work on. A click right
  next to a corner now also takes the line that is highlighted, instead of doing
  nothing.

- **Rotate keeps a rectangle's constraints.** A rotated rectangle became four
  loose lines, and every dimension and constraint on it was deleted, so a corner
  drag afterwards bent it out of square. Its lines now stay square to each
  other, and its locked sizes, a corner on the origin and anything else on it
  carry over to the lines. A note says the rectangle is lines now. A rectangle
  held by a constraint to something you did not select, such as a corner on the
  origin when you turn it about its middle, is not rotated at all, and I say
  what to do: the constraint would have pulled it back part of the way, to an
  angle you did not type.

- **Move and Rotate leave a tied shape where it is, and say why.** Moving a
  rectangle, polygon or slot that a constraint ties to something you did not
  select, such as a rectangle with a corner on the origin, used to go through
  and then stretch or resize the shape to put the corner back. Now nothing
  moves and I say what to do: select that geometry too, or remove the
  constraint. A move the constraint leaves free still goes through, such as
  along the line a corner is held on, or sideways when only a vertical
  distance holds the shape. Rotate does the same for a polygon or slot as for
  a rectangle.

- **Fillet and Chamfer keep a corner that was held to a point.** A corner joined
  to the origin, or to the end of another line, came loose without a word when
  it was rounded off. Now both lines are held through that point, so the shape
  stays where it was. If a dimension measured to that corner, a note says it now
  measures to where the fillet or chamfer starts, and that the shape may move.

- **Fillet and Chamfer say when they do not fit.** Two parallel lines, or a size
  too big for the lines, used to do nothing at all after you typed the size.

- **A pattern of lines copies a fillet or chamfer made on them.** Each copy was
  left with a gap at the corner, so it no longer closed and its area dropped out
  of the sketch.

- **An offset between two lines that are both Horizontal, or both Vertical, no
  longer shows amber.** The offset also told them to be parallel, which they
  already were.

- **A Tangent where two curves meet is no longer drawn amber.** Every Fillet
  ties its arc to the two lines with a Tangent at each end, and a Tangent between
  a line and an arc, or two arcs, that share an end was read as one constraint
  too many: the badges showed amber, the sketch counted a freedom it did not
  have, and a drag nearby could fail. It now holds the angle between the two
  curves at the point they share.

- **Clicking on while the sketch is still solving no longer turns the solver
  off.** A point clicked before the solve of the last one had finished stopped
  constraint solving for the rest of the session, with "The 2D constraint solver
  stopped responding". Now the solve simply runs again with the new geometry.

### Added

- **Select one point or one side in a sketch, and constrain it from the
  right-click menu.** In the Select tool a click now takes the point under it
  (the end of a line or arc, a corner of a rectangle or polygon, a centre), or
  else one side of a rectangle, polygon or slot, instead of the whole thing,
  and the point or side lights up as you point at it. On a small circle or a
  short line the point gives way: its rim or its middle takes the whole circle
  or line. Double-click, on a point too, for the whole shape, or for the whole
  chain of lines as before. Shift-click or Ctrl-click adds to the selection,
  and so does a right-click with Shift or Ctrl held, so the last pick can be
  the one you right-click. Right-click for what fits what you picked:
  Coincident for two points, Coincident and Midpoint for a point and a line,
  Coincident for a point and a circle, Symmetric for two points and a line,
  Parallel, Perpendicular, Equal and Collinear for two lines or sides, Equal
  for two neighbouring sides of one rectangle (which makes it square), Fix for
  one point, Horizontal and Vertical for one line or polygon side, and Equal
  for three or more lines or circles, which takes them all to the size of the
  last one you picked. Dimension is on the menu too whenever the selection can
  take one: it opens the Dimension tool with your picks, ready for a value.
  Delete, Move, Rotate, Mirror and the rest act on the whole line or shape a
  selected point or side belongs to. A click near the middle of a rectangle,
  polygon or slot now takes its centre, so pick the area inside a small shape
  away from its middle. Requested in
  [#17](https://github.com/MakerViking/sindricad/issues/17).

- **Name a sketch's dimensions, and see which one is which.** The Parameters
  panel names each sketch dimension by what it measures, like "Rectangle 1 ·
  Width" or "Line 2 · Length (construction)", instead of a column of identical
  "Width" and "Length" rows. Double-click a row's label to name the dimension,
  or type `wall=60` as its value, in the panel or on the canvas. A named
  dimension is a parameter you can use in other values (one named while its
  sketch is open, once you finish the sketch), and only the ones you name
  become parameters. Naming a rectangle's width or height locks it at the size
  it has. Pointing at a row lights up its geometry and its dimension on the
  canvas, and selecting geometry in an open sketch highlights its rows. While a
  sketch is open, the panel lists that sketch's dimensions as you work,
  including the ones you have just added.

- **Project a point.** The Project tool in a sketch has a Points filter: click
  a corner of a body, or a point of an earlier sketch (a sketch point, an end
  of a line or an arc, a centre, a corner of a rectangle or a polygon), and it
  comes in as a fixed point. A sketch point clicked with the Sketch curves
  filter comes in the same way. It snaps, a line drawn from it is joined to
  it, Coincident joins a point to it and Dimension measures from it. Like a
  projected edge, it follows when the body or that sketch changes, and Break
  Link turns it into an ordinary sketch point. An older beta cannot show a
  projected point, so it warns that a file holding one was made by a newer
  version.

- **Projected curves come in smooth.** A circle tilted to the sketch, an
  ellipse or a spline edge used to come in as a chain of short straight
  pieces, so extruding it made a side of over a hundred flat faces and an area
  slightly short of the real one. What you project now builds as one smooth
  curve: a projected ellipse extrudes with a single curved side, and its area
  is within a hundredth of a percent of the true one. Edges projected before
  this keep building exactly as they did, so a model you already have does not
  change; project the edge again to make it smooth. An edge with a sharp corner
  partway along stays in straight pieces, so the corner is kept. So does a
  curve a line was trimmed or extended to, so the areas split exactly where
  the sketch shows them. A body's silhouette builds smooth when you pick its
  areas; used as a whole sketch, with no area picked, it keeps its straight
  pieces.

- **Thread.** Click a hole wall or a shaft and cut a real modeled thread into
  it: ISO metric coarse and fine, UNC/UNF, or metric trapezoidal, with the
  standard and size chosen in a panel. I preselect the nearest matching size
  off the face you clicked and say how far it is from the nominal (for
  example, a 5 mm hole next to M6's 5 mm tap drill). Fit is Exact or Print,
  where Print backs the flanks off by a clearance I remember as your default
  and also store with the thread; left-hand threads work the same way. Length
  defaults to the whole face, or set how far it runs. Editing the hole or
  shaft's diameter re-threads it, or refuses in words when nothing close
  enough is left to thread.

- **Insert > Part from File.** Copies the visible bodies of another SindriCAD
  document into the one you have open, so a screw, standoff or insert you
  modelled once can be checked for fit in every project that uses it. Several
  bodies sit together under the file's name in the Browser, and a single body
  takes the file's name. Each keeps a name you gave it there, and its colour,
  matched to the nearest filament in this document's palette; when this palette
  has no such colour, I say which colour became which. They move like any other
  body, and one undo takes the part out, colours included. It is a copy: later
  changes to that file do not follow it in. If some of that file did not build,
  or a body had a texture or coloured text, which does not come across, I say
  so. It is in the INSERT group of the ribbon and in the File menu.

- **A section shows solid parts, not hollow shells.** Where Section cuts a
  body, the cut face is filled in that body's own colour, a shade darker, so
  two parts that meet are easy to tell apart. The fill stays when you put the
  arrow away and work inside the cut, and it follows the cut as you drag it,
  flip it or switch to orthographic. Pointing at the cut picks what you see
  there: the half the cut took away can no longer be hovered or clicked
  through it, also when you pick a corner or a sketch point for where an
  extrude starts or what it runs up to. An open mesh, which I can't fill
  cleanly, keeps the hollow look, and so does the model while you sketch, when
  it turns see-through.

- **Copy a sketch onto another plane.** Right-click a sketch in the Browser or
  on the timeline and choose Copy sketch to plane…, then click a base plane, a
  construction plane or a flat face. The copy keeps its constraints and
  dimensions, and a dimension set by an expression keeps that expression. A
  dimension you named, like `width`, drives the copy's matching dimension too,
  and a dimension that refers to another one in the same sketch refers to the
  copy's own. Projected geometry comes across as ordinary curves. A copy on a
  construction plane or a face follows it when it moves.

- **Move a sketch's plane after the fact.** Right-click a sketch and choose
  Move sketch plane…, then drag the arrow or type a distance. The sketch moves
  along its own normal, and extrudes and lofts made from it follow. Fillets,
  chamfers and press/pulls further down the timeline find their edges and
  faces by position, so after a move one can land on a different edge: when
  there are any, I say so, so you can check them. I put the sketch on a
  construction plane just before it in the timeline, or move the one it
  already sits on when nothing else uses it, so from then on that plane's
  Offset in the Inspector, or a parameter, moves it again. When other features
  share the sketch's plane, the sketch gets a plane of its own and I say so.

- **Importing a mesh now recognises cones, spheres and blends that wrap around
  a corner.** Asked for in [#49](https://github.com/MakerViking/sindricad/issues/49).
  A countersink or a chamfer round a hole or a boss comes back as one cone, the
  fillet round the rim of a hole or round the top of a boss as one torus (the
  ring-shaped surface a fillet makes when it turns a corner), and a rounded box
  corner, the round end of a pin or the bottom of a ball-end pocket as one
  sphere. Until now these came back as a run of narrow cylinders with made-up
  radii, or stayed flat facets. It works wherever the part sits in the file,
  including out on a print bed where a slicer puts it, and whichever way up it
  is. Where a corner fillet meets a flat face, the edge between them is now one
  true arc, so that flat face can be pushed and pulled.

  On the cover from #49, every corner now comes back as the shapes it was
  designed with: the 1.3 mm top fillet turning the corner as one torus, a
  radius-3 sphere underneath and the corner's radius-3 cylinder between them.
  The two bodies go from 782 and 700 faces to 558 and 476, and the import takes
  about as long as before. A box I rounded on every edge comes back as exactly
  its 26 faces. On that cover the bottom face, which meets the corner spheres
  along true arcs, can now be pushed and pulled; the long side walls still
  refuse Press/Pull, as they did before.

  The limits: I only recognise these where they share an axis with a round
  hole, boss or fillet that was recognised, so a dome or a cone on its own
  still comes back as before (a dome on the end of a round pin is recognised),
  and so does a cone that ends in a point, like the tip of a drilled hole.
  Where fillets of different sizes meet in one corner, the patch that joins
  them comes back as before: flat facets and narrow cylinders whose radii are
  approximate, so do not dimension those. Two sizes are enough for that when
  the fillet along the edge is more than half the corner's radius, because the
  patch is then a torus that passes through its own axis, which I do not
  build. The chamfer at the top of a counterbore also still comes back as
  narrow cylinders, and on a very finely tessellated mesh a hole can stay flat
  strips beside a rim fillet that was recognised. If a body does not come out
  clean with these shapes, it gets the cylinders the import found before
  rather than nothing. Press/Pull still only moves flat and cylindrical faces,
  and on a cone, sphere or torus it now says that.

  Only new imports get this. A document you already have keeps the faces it was
  saved with, and so does a Clean Up already in it, because changing them would
  move every face your later features point at. Import the original mesh again
  to get the new surfaces. A Clean Up you add from now on also looks for them,
  on a body that is still entirely faceted.

- **Sweep around a helix, for threads and coils.** Draw a circle in a sketch
  (a construction circle works, and so does a hole's edge projected into the
  sketch), select a profile area and press Sweep, and pick that sketch as the
  path. Type the pitch and the number of turns, then choose Cut, Join or New
  Body. The helix starts where the profile is drawn and winds around the
  circle's axis for that many turns. When the profile reaches into a part, or
  a part lies a pitch from it, Cut is offered first and the helix runs into the
  part, so a circle drawn on a top face still cuts down into it. A coil made as
  a New Body or a Join grows away from the part instead. Pitch, Turns,
  Left-hand and Flip direction are in the Inspector afterwards, and a Cut that
  misses the part says to flip it. A Cut runs one turn further than you type at
  each end, so a thread drawn on a part's face runs cleanly out of that face and
  out of the far side, with no ledge where a screw has to enter: 10 turns from
  the top face thread a 10 mm deep M6 hole all the way through. In a blind hole
  that also means the thread goes one turn deeper than you typed, so type one
  turn fewer there. An M6x1 thread cut into a block that way removes the
  textbook thread volume to within ten parts in a million, and a 20-turn thread
  took about a second and a half to build on my machine. A profile taller than
  the pitch, whose turns would overlap, is refused with a message instead of
  leaving a broken body. If the path sketch also has lines or arcs, Sweep asks
  whether to follow them or wind a helix. Selecting the hole's edge itself
  before Sweep still sweeps along that edge, as before; it does not wind a
  helix.

- **An Extrude panel, so every extrude value can be typed while you make it.**
  Extrude now opens a panel on the right with Start (on the sketch, or an offset
  away from it), Direction (one side or symmetric), Extent (a distance, or up to
  a face or plane), Target offset, Taper and Operation. Before, only the distance
  could be typed while extruding and the rest had to be set in the inspector
  afterwards. The arrow and the box beside it still set the distance. Clicking
  the face or plane to extrude up to now fills the panel instead of finishing
  the extrude, so you can type a target offset first, and clicking another face
  or plane aims there instead; Enter or OK finishes it. The operation is chosen
  in the panel, so there is no question after the click any more. A taper or an
  up-to target previews as the real result, and if it cannot be built, or the
  distance is 0, the panel says why before you press OK. Double-clicking an
  extrude reopens the panel on its saved values. Asked for in
  [#41](https://github.com/MakerViking/sindricad/issues/41).

- **Start an extrude from a face, a plane, a point or a line, and extrude up to
  a point or a line.** In the Extrude panel, Start now has Object: click a flat
  face, a construction plane, a corner of a body, a point in a sketch, or a
  line, and the extrude starts there instead of on its sketch, with any start
  offset measured from it. Up to now takes a corner, a sketch point, an edge or
  a sketch line as well as a face or a plane, and the XY, XZ and YZ planes show
  while you pick so you can click them too. A line or a face has to be parallel
  to the sketch; a tilted or curved one is refused with the reason. A sketch
  line can be one drawn with the Line tool or one side of a rectangle, polygon
  or slot, and a sketch point can be a corner or the centre of one of those
  shapes. It stays on what you picked when you trim, break or explode that line
  or shape, or round or bevel its corner, as long as it is still drawn, and
  when a polygon gets a new number of sides it goes to the nearest corner or
  side, as a constraint on it does. The extrude follows what you picked: make
  the box taller and the lid you started from its top face moves up with it.
  After a change like that the timeline may mark the extrude amber, saying it
  used the closest match to what you picked; the extrude is in the right place,
  and picking the face again in the extrude's panel clears it. Selecting a flat
  face and pressing Extrude now starts the extrude from that face, once you
  pick a shown sketch profile parallel to it; with no such profile, Extrude on a
  face still pushes the face as before. The inspector shows where an extrude
  starts, with a button that puts it back on its sketch. Asked for in
  [#41](https://github.com/MakerViking/sindricad/issues/41).

- **Symmetric extrude.** Choose Symmetric in the Extrude panel and the sketch
  sits in the middle: 25 mm symmetric is 12.5 mm each side. It stays symmetric
  when you change the distance later, and the inspector shows it, with a switch
  to turn it on or off. With a start offset, the offset plane is the middle.
  With a taper, both ends narrow (or widen) alike. Symmetric cannot be combined
  with an up-to target.

- **A Move panel, so a move and a rotation can be typed while you make it.**
  Move now opens a panel on the right with Move X, Y and Z, Rotate X, Y and Z,
  and what the rotation turns about: Centre, the middle of what you are moving,
  where the arrows sit, or Origin. Before, only a distance along the arrow you
  had dragged could be typed while moving, and a rotation could only be typed
  in the inspector afterwards, where it always turned the body about the
  origin, so a body away from the origin swung round it instead of turning in
  place. The arrows still drag, and the box beside them still takes a distance
  for the arrow you dragged last. The bodies show where they will land as you
  type, and a move that only rotates can now be made. Double-clicking a move
  reopens the panel on its saved values. Centre is saved with the move as a
  point, so if an earlier step later moves the body, the move still turns about
  that point; reopening the move then says so, and picking Centre puts it back
  on the middle. Moves made before this keep turning about the origin.

- **Arithmetic in the value boxes.** Type `31.53+2*1.62` and get 34.77 in the
  box beside the cursor, while drawing or in a modeling tool, and in the Extrude
  panel. In those boxes and in sketch dimensions, plain arithmetic is read in
  your display unit, so `1/16` in inches is a sixteenth of an inch, and a unit
  at the end applies to the whole thing, so `1/16 in` is a sixteenth of an inch
  in any unit. An expression that names a parameter (`wall*2`) is read the way
  the Parameters table reads it. In the box beside the cursor and the Extrude
  panel it is worked out once, when you press Enter, and does not follow the
  parameter afterwards; a sketch dimension keeps the link. Text that is not a
  number is never cut short to the number it starts with, and the Extrude
  panel and the box beside an extrude refuse it and turn red. The inspector is
  unchanged for now: an expression typed there is kept as a formula and read in
  millimetres, as the Parameters table reads it.

- **Projected geometry can be construction geometry.** With Construction turned
  on in the sketch, what you project with Project comes in as construction lines,
  for reference only, instead of joining the profile. It draws dashed in the
  projected colour, so you can tell it apart.

- **Round or bevel a rectangle's or polygon's corner.** Pick two sides that meet
  with Fillet or Chamfer and type the size. The shape turns into separate lines
  first and a note says so. It keeps its shape: a rectangle stays square, a
  polygon stays regular, and a locked width or height still holds, measured
  between the opposite sides so the rounded corner does not change it. Its
  constraints and dimensions move to the lines, and a pattern of it rounds every
  copy. An extrude made from it keeps the area it had when you finish the
  sketch, also where a line crosses the shape or another shape shares a side
  with it, and an extrude that starts from or runs up to one of its corners,
  its sides or its centre keeps it (the corner you round moves it to where the
  rounding starts). Two sides that do not meet are refused at the second click.
  A polygon or slot whose size comes from a parameter stays a shape, and I say
  why.

- **Explode to lines.** Right-click a rectangle, polygon or slot and choose
  Explode to lines to turn it into the lines (and a slot's arcs) it is drawn
  with, held in the same shape by constraints. A polygon gets two construction
  circles, one through its corners and one touching its sides, and a slot a
  construction line across each end. Nothing about its size is fixed unless you
  had locked it. An extrude made from it keeps its area, and an extrude that
  starts from or runs up to one of its corners, its sides or its centre, from
  any sketch, keeps it; a rectangle gets a construction point at its centre for
  that. Where a later sketch projects the shape, the projection of its first
  side follows that line, and the other sides keep their last shape and say
  they lost their source, instead of all landing on the first side.

- **Constrain and dimension the corners, centres and sides of rectangles,
  polygons and slots.** A rectangle's centre, a polygon's corners and centre
  and a slot's two centres are points that every constraint and dimension tool
  takes, and a polygon's sides and a slot's sides and centre line are lines.
  Horizontal on a polygon side turns the polygon, Coincident puts its corner or
  centre on a point, a dimension on one side sets its size, and Midpoint of a
  slot's centre line on the origin centres the slot. The pointer lights what a
  click would take, a line drawn from a polygon corner or a slot centre is
  joined to it, and a centre rectangle started on a point has its centre joined
  to that point. A polygon or slot moves as a whole and keeps its size and its
  turn unless a constraint needs them changed, so Vertical on a side of a level
  hexagon turns it about its centre, and of two shapes the one you pick first
  is the one that moves. A rectangle still stretches from a corner, as before.
  A polygon or slot number that a parameter sets stays at that value: a
  constraint that would change it is refused, and the message names that
  number. A slot's width is still set on its own width dimension. When a polygon's side count changes, what is
  constrained to its corners and sides moves to the nearest ones. With a
  selection, right-click on a shape's side or corner for the constraints that
  fit it: Parallel to a selected line, Horizontal and Vertical for a polygon
  side, Coincident and Midpoint for a corner and a line, Fix for a corner on
  its own. Two sketch points get Coincident there, and a lone one Fix. A sketch
  that uses this still opens in an older beta, but those constraints hold
  nothing there, and that beta drops the ones on polygons and slots the next
  time you edit the sketch. So I now mark a file that uses them as made by a
  newer version: an older beta says so when it opens it and warns that saving
  it there may lose data, though it does not stop you editing. Every other file
  is saved as before and opens in an older beta without that warning. In that
  beta, a dimension you add to such a sketch can be given the same inner id as
  one it already has; opening the file here again gives each its own.
  Requested in [#17](https://github.com/MakerViking/sindricad/issues/17).

- **Put a point on a line, circle or arc.** Coincident now takes a point and a
  curve, in either order: click an end, a corner, a centre or a sketch point,
  and a line, a rectangle side, a circle or an arc, and the point stays on that
  curve while it can still slide along it. The point is what moves; when it
  cannot, as the origin cannot, the curve moves to it instead. A line counts as
  endless, as in other CAD programs, so the point may sit past its end, and an
  arc counts as its whole circle. A polygon or slot side takes a point too, and
  so do the origin's axes, and the origin itself can go on a curve. When a
  polygon's side count changes, a point on one of its sides moves to the side
  it is nearest. Where two shapes share a corner or an
  edge, the click takes the one that works instead of refusing. A small ∈
  badge marks the constraint; right-click it to delete it. With a sketch point
  and a curve selected, the right-click menu offers Coincident for the same
  thing. Two lines clicked in their middles still become Collinear. Until now
  Coincident asked for a second endpoint, and there was no way to do this at
  all. A sketch that uses it still opens in an older beta, which just does not
  hold the point there. A point on a rectangle, polygon or slot side also
  makes an older beta warn when it opens the file, as above.

- **The constraints are in the Sketch Palette.** Every constraint, and Lock
  Dimension, has its own button in a grid at the bottom of the Sketch Palette,
  one click each, lit while it is the armed tool. The ribbon folds them into
  its Constrain button, which is the first group to go into More on a narrow
  window, so they were two or three clicks away. The ribbon's Constrain button
  stays as it was. Perpendicular and Circular Pattern now give their full names
  in their tooltips.

- **Perpendicular and Tangent while you draw.** Asked for in
  [#17](https://github.com/MakerViking/sindricad/issues/17). A line drawn on
  from the end of another line, within 3 degrees of square to it, is made square
  and gets a Perpendicular. A line drawn on from the end of an arc, or an arc
  drawn on from the end of a line or another arc, within 3 degrees of carrying
  straight on, is made to carry straight on and gets a Tangent. Horizontal and
  Vertical come first: a line within 3 degrees of either gets that and no
  Perpendicular, and a Tangent as well only where it already holds. Nothing you
  snapped moves: a line turns about the end that sits on the other curve and
  keeps its length, and an arc keeps both its ends and changes only how far it
  bulges. The badge shows before you click, as Horizontal and Vertical already
  did, and one undo takes the line or arc away with everything it was given.
  Auto Constrain in the Sketch Palette turns this off, Horizontal and Vertical
  included; joins at snapped points stay either way.

- **Trim keeps the cut joined to what it was cut against.** When Trim stops at
  a crossing or at a tangent touch, the end it leaves is now held on the curve
  it was cut against: with a Coincident where that curve has an end or a corner
  there, and on the curve where it runs through. A belt or a keyhole outline
  stays closed and tangent when you change a dimension later; before, that end
  was free and the outline opened at the cut. A Tangent the trimmed curve had
  stays on the piece that touches, and is not drawn amber. One undo takes the
  trim and its joins away together. If the sketch cannot take the joins, I keep
  the trim, leave its ends free and say so. An end cut against a spline or a
  slot's round end stays free, as before. While Trim is picked, the points
  where two curves held by a Tangent touch show as dots, because a trim stops
  there too, and the drawing tools snap to them.

- **Join two lines back into one.** Join, next to Break in the sketch ribbon,
  makes two lines that meet end to end in a straight line one line again: click
  one of them where they meet. It takes back a Break, also one made before the
  sketch was closed and saved. What held the two outer ends stays on them, a
  Horizontal or a tangency holds the whole line, and a curve that ended where
  the two met stays on the line. A length on one of the two, or a dimension to
  the point where they met, no longer applies and is removed, and a note says
  how many. An extrude built on the area beside them, or one that starts from
  or runs up to one of the two lines or an outer end, follows the new line.
  Lines that meet at an angle, run back over each other, or where only one is
  construction geometry are left as they are, and I say why.

- **Close a spline on itself.** Once a spline has three points, click its
  first point again: the click snaps there and the spline closes round with no
  corner where it joins, ready to extrude like a circle. Clicking the last
  point again or pressing Enter still finishes an open spline. A closed spline
  opens in an older beta as an open curve.

- **Make a spline tangent where it meets a line, circle, arc or another
  spline.** With Tangent, click a spline and the curve its end sits on, in
  either order: the spline leaves that curve smoothly, carrying on the way it
  runs instead of folding back over it. Whichever you click first is what
  turns, about the joint, which stays where it is; when that one cannot turn,
  like a line held Horizontal, the other one does. The end has to be on the
  curve already, snapped there or joined with Coincident, and I say so when it
  is not. When it sits partway along the curve rather than on its end, I hold
  it there with an On constraint as well (the ∈ badge), so it cannot slide
  off. With both selected, the right-click menu offers Tangent too, and turns
  the spline. A T badge beside the joint marks it; right-click it to delete
  it. It works on splines drawn from this version on, since an older spline
  builds as a slightly different curve; I say to draw it again. A sketch that
  uses it still opens in an older beta, which just does not hold the
  tangency.

## 0.1.232 (2026-10-02)

### Changed

- **Section remembers where you left it.** While the document stays open,
  Section keeps the last axis, the cut's position and which side was flipped,
  and offers that axis first, so one Enter puts the cut back where it was. A new
  or reopened document starts fresh.

- **Error messages stay up long enough to read.** An error or a warning now
  stays up longer the longer it is, up to 30 seconds, and any message stays
  while your pointer is on it. When a feature you just made fails, its message
  stays until you close it. Show now selects the failing feature, flashes it in
  the timeline and leaves the message up, and the Inspector shows the full
  message for the selected feature, where you can select and copy it.

- **Dragging in a sketch keeps up with the pointer better.** Each mouse move
  does less work and reaches the screen sooner. Dimension badges and constraint
  glyphs now move with the geometry instead of jumping when you let go, and the
  armed tool's icon is part of the mouse pointer, so it no longer trails behind
  it. Reported in [#17](https://github.com/MakerViking/sindricad/issues/17).

- **Inch values show four decimals.** A length in inches now reads to
  0.0001", so 1/16" reads 0.0625 and 1/32" reads 0.0313, where they used to
  read 0.063 and 0.031. Millimetres and centimetres still show three.

- **Dimensioning one slanted line follows the cursor, like two points do.**
  Pick a slanted line with Dimension and drag the label: above or below the
  line gives its horizontal extent (DX), beside it gives its vertical extent
  (DY), and off to its side gives its length. A horizontal or vertical line
  always gives its length. Pick, type a value and Enter still sets the length,
  and once you have typed a value, placing the label anywhere keeps it a length.

- **Selected construction geometry shows that it is selected.** A selected
  construction line, arc or circle draws solid in the selection colour instead
  of staying dashed orange, and a selected construction point gets a square
  around it.

- **The hint at the top of the view no longer blocks clicks.** It is text only,
  and a click on it now reaches whatever it covers, such as a dimension or a
  line drawn under it.

- **Snapping a line or arc end onto a point joins them.** When you snap an end
  onto an existing point, I now add a real Coincident constraint, so the join
  holds when you move, dimension or re-solve either side. This works on line and
  arc ends, circle centres and projected edges, a rectangle corner started on a
  point, the start of a centre-point arc, and every corner of a chain of lines,
  the closing one included, so moving a single segment of a polyline no longer
  opens its corners. Pressing on a join's Coincident badge still drags the join,
  and right-clicking it offers Disconnect to pull the join apart. Trimming a
  corner off takes its join with it, without a note about a removed constraint.
  Reported in [#17](https://github.com/MakerViking/sindricad/issues/17).

- **Right-clicking a construction plane no longer cuts every visible body in
  one click.** Cut all bodies is now Split bodies with this plane…, which opens
  the Split Body panel with that plane as the tool, so you say which bodies to
  cut. Selecting a plane and pressing Split Body used to make the same instant
  cut; now it fills the panel too. The list of every body by name and the
  "keep which side?" question are gone.

- **A split that only separates parts, or leaves damaged parts whole, says so.**
  If the plane lies between the parts of a body and cuts none of them through,
  the parts on each side still become separate bodies, and a yellow note names
  the body and says nothing was cut through. With Above or Below it says the
  parts on the other side were removed. If some of the parts it crosses are
  imported parts too damaged to cut, it cuts the rest and the note says how
  many were left whole. Damaged parts are never repaired behind your back. A
  body you picked that the plane leaves as it was gets a note too, naming it.
  A split across many bodies gives one note that counts them and names the
  first few, like "2 in Skjermdeksel, 1 in Bolt, 3 in Nut, and 59 more", and
  the split's timeline chip names every one of them.

- **Keep Both gives one body per piece, and parts that touch stay one piece.**
  A plate and the pin through it come out as one body on each side of the cut,
  not four. On the Ender 3 assembly, splitting Skjermdeksel at its datum now
  gives 19 bodies.

- **Undo and redo on a heavy model are about eleven times faster.** On a
  100 feature plate with 49 through holes, undoing a radius change took 717 ms
  of engine time and now takes 64 ms; redo went from 722 ms to 65 ms. The engine
  used to consult its saved history only when nothing in memory matched, so a
  short match in memory could force it to replay 38 features it had already
  built and stored. It now prefers whichever of the two goes deeper. This is
  engine time on one machine and one model, not the whole round trip to the
  screen, and the gain needs a usable saved checkpoint to exist.

- **A diameter change that would break the part is refused in words, not built
  quietly.** Over the 2,009 part import, changing a diameter used to hand back
  nine broken bodies with no error at all: six that fail a validity check
  outright, one where an 89 face part came back as 2 faces with 96% of its
  volume gone, and two where moving one 4.85 mm wall also moved nine unrelated
  cylinders elsewhere in the part. All nine are now refused with a sentence, and
  your model is left as it was. Nothing that worked before stopped working: the
  count of walls handled by the two exact paths is identical, 59 and 61 of 183,
  and not one correct answer was lost.

- **Offsetting one wall no longer quietly offsets the rest of the part.** Pick
  one wall of a slot and ask for 0.15 mm, and what you used to get was both
  walls and both end radii moved, four times the change you asked for, reported
  as a success. Any wall that is not a full circle went down this path, which is
  a third of the round faces in a typical import. The result is now checked
  against the part it came from: the face you picked may move, and a chamfer or
  fillet along its edge may follow it, and anything else moving means you get a
  sentence instead of a model.

- **A pin standing in a bore is seen even when it sticks out of the bore.** The
  check that stops a wall being driven through a neighbouring part needed the
  neighbour to sit entirely inside the bore's depth, which a dowel in an
  assembly almost never does. Growing a 3 mm bore by 0.6 mm around a 2.6 mm pin
  gave two parts overlapping by 31 mm³, with every other check green.

- **Kernel failures now say something.** Four of those 183 attempts used to
  surface as `Standard_ConstructionError` with nothing after the colon. And the
  message for a face the sandbox refuses no longer claims the amount is
  irrelevant: sweeping one face over six distances at both signs shows the same
  face passing at 0.05 mm and crashing at 0.15, and another crashing at 0.15 and
  passing at 0.30, so the amount does matter and the sentence no longer pretends
  otherwise. A ring cut that would delete a solid also stopped telling Offset
  Face users to "pick a target inside it", which is Press/Pull's advice for a
  control Offset Face does not have.

- **Changing a plain diameter got about a fifth cheaper.** The same body was
  being handed to the validity checker three times per edit; one of those was
  redundant and is gone. On a 1,433 face part that is 0.47 seconds of a cost you
  pay on every keystroke of a drag.

- **Press/Pull on a round wall and Offset Face now work on imported parts,
  including bores and bosses with a chamfer or a fillet on the rim.** The
  entries below give the detail; the short version is that everything about
  changing a diameter on a STEP import is different. The test part I use is a
  4 mm chamfered bushing lifted straight out of a vendor's file: before this,
  changing either of its diameters killed the geometry engine, and the session
  went with it. Now both build in a few milliseconds, and the 0.3 mm chamfers
  come back at 0.3 mm. Where a face genuinely cannot be served, you get a
  sentence naming what is in the way, your model is left exactly as it was, and
  the app is still running. Two answers that used to look completely fine are
  now caught: a chamfer that quietly resized itself from 0.3 mm to 0.45 mm while
  the opening it belongs to stayed put, and an offset that reported success
  having moved every face of the part, adding 67.17 mm³ of material where the
  change you asked for was 3.90 mm³. One thing worth saying plainly, because it
  surprised me: a part read in from a file and the same part built inside
  SindriCAD are not interchangeable here. Identical face count, identical volume
  to nine decimal places, and only the imported one crashed. So the tests for
  this run against real imported files rather than against shapes I build to
  match them.

- **Changing a diameter now refuses the changes that would quietly break the
  part, and checks that far faster than before.** Moving a round wall and its
  chamfer together is exact, but "exact" is not the same as "safe", and I found
  four ways it could hand back a body that passes every arithmetic check and is
  still wrong. A chamfer sitting on a counterbore floor only 0.2 mm wide walks
  off the outer edge of that floor once you grow the bore 0.25 mm, leaving an
  inward overhanging knife edge that no machine can cut; the result is a valid,
  watertight, single solid with the right volume and a perfectly preserved
  chamfer. A bore grown 0.2 mm into a cross hole that was 0.2 mm clear of it
  produces a solid that self intersects, and because the face layout never
  changes, every face still meets its own edges and the volume still agrees with
  what the change should have produced. A bore in one part of an assembly can be
  driven straight through a neighbouring part, which is invisible to any check
  that looks at one solid at a time. And a long shallow taper looks exactly like
  a chamfer to every test I had: coaxial, fully round, meeting the wall at the
  right radius, one flat face beyond it. On a 22 mm eight degree taper that
  meant its wide end silently moved from 6.09 mm to 5.94 mm, which is not a
  change of bore diameter, it is a redesign. Three of the four are now refused
  by name, with a sentence saying what is in the way rather than a kernel
  message, and the model is left alone. The taper is the exception and it turned
  out to be good news: the fallback path holds the taper's angle and its wide
  end where they were and just lengthens it, which is the answer you want, so
  that one builds. Nothing that used to work stopped working: over the same
  2,009 part import the number of round walls handled is unchanged at 119
  of 183.

- **The safety checking behind that is between 3 and 19 times cheaper on a real
  import.** It matters because the whole model rebuilds on every frame while you
  drag a distance, so this is a cost per keystroke, not per edit. Proving a
  change clears the rest of the body used to mean measuring the distance from
  the moving faces to every face whose bounding box was anywhere near them, and
  on a threaded part that came to 1.7 seconds for an edit that itself takes
  three milliseconds. Now the region a wall actually sweeps through is worked
  out first, as a ring around its own axis, and almost everything is ruled out
  by comparing two numbers. What survives is measured against the axis, which is
  nine times cheaper than measuring it against the moving faces and is usually
  enough to settle it. That threaded part is now half a second, a 148 face
  casting went from 92 to 5 milliseconds, and across the whole import the
  typical edit is 5 milliseconds. One body of the 2,009 got slower, by about a
  seventh of a second, because its eight large freeform panels defeat every
  cheap test and end up measured anyway.

- **Changing the diameter of a plain bore or boss is now exact, and an offset
  that would crash the geometry kernel is caught before it reaches your model.**
  Press/Pull on a round wall, and Offset Face, used to hand the whole job to
  OCCT's surface offsetter. On imported STEP geometry that is broadly broken:
  over 198 bodies of a real import I measured 17 of them crashing the kernel
  outright, five running for 29 seconds or more, and most of the rest simply
  refusing. Worse, two came back reporting success having quietly moved every
  face of the solid, or having grown a chamfer from 0.3 mm to 0.45 mm while the
  opening it belongs to stayed put. A straight bore or boss, meaning a full
  round wall whose neighbours are flat and square to it, now changes radius by a
  direct boolean instead. That is exact to the last digit, takes about ten
  milliseconds, and is checked against the radius the kernel actually produced
  rather than against a volume that can look right for the wrong reason.
  Anything else is tried in a throwaway process first, so a face that would take
  the kernel down gets you a sentence about what is actually wrong instead of a
  dead session.

- **A bore or boss with a chamfer or a fillet on the rim now keeps that chamfer
  or fillet when you change its diameter.** This was the worst of the offset
  bugs because it looked like it worked. Growing a 1.3 mm chamfered bore by
  0.15 mm gave back a perfectly valid solid in which the chamfer had silently
  grown from 0.3 mm to 0.45 mm, while the opening it belongs to had not moved at
  all. The fillet version was worse again: on one imported part it reported
  success having thickened the entire solid, and on another it replaced the
  fillet with a surface that is no longer a torus, so nothing downstream could
  read its radius any more. A round wall and the chamfers or fillets sitting on
  it are now moved together as one feature, by changing their radius directly
  rather than by rebuilding the body. The chamfer keeps its angle and its size,
  the fillet keeps its radius and its sweep, and the face count comes back
  identical, so selections and later features still point at the same faces.
  Measured over every body of a 2,009 part import, it handles 119 of the 183
  round walls I tried, all of them valid, in about 5 milliseconds each. It also
  checks its own answer three ways before handing it back, including against the
  volume the change should have produced worked out in closed form, and hands
  the job back to the old path if any of them disagrees. Walls it cannot take,
  such as a half cylinder or one whose neighbour is a freeform surface, are
  unchanged from before.

- **A dirty mesh export is rebuilt from its real planes instead of imported
  facet by facet.** Some STL exports shatter every flat surface into thousands
  of slivers whose normals are off by a fraction of a degree, which is enough to
  defeat the exact-coplanar merge, so a building made of a few hundred walls
  arrived as a hundred thousand faces that took minutes to open and crawled in
  the viewport. Those files now come in rebuilt: I find the planes the triangles
  actually lie on, snap the vertices onto them and build one face per plane. The
  architectural STL that started this went from 102,618 faces in about four
  minutes to 404 faces in under four seconds. This only runs on files that
  today already fail to import as something editable, and only when the mesh
  really is made of planes. A curved or scanned mesh is left alone, because
  flattening a sphere into plates would be a worse answer than the one it gets
  now. It is an approximation, not a faithful copy: vertices move up to
  0.36 mm to land on clean planes.

- **A mesh that is too detailed to edit now imports as reference geometry
  instead of being refused.** If a file had more detail than I can turn into an
  editable model, the import failed and you got nothing: a message explaining
  why, and no geometry. Now the body comes in read-only, the way a
  non-watertight mesh already did, with a note saying which limit it passed and
  that Thicken turns it into a solid you can model with. You can measure it,
  sketch against it and export it. Reported on an architectural STL that had
  21,326 distinct facet directions; the limits themselves have not moved, only
  what happens when a file exceeds one. Files too large to read at all are still
  refused up front, because that guard protects against a crash rather than
  judging how editable the result would be.

- **Move, Copy, Rotate and Scale in a sketch tell you what to select, and let
  you select it in the tool.** Pick one of them with nothing selected and it
  says so straight away, then a click selects what you want to move, Shift or
  Ctrl-click adds more, and Enter moves on to the point. Before, the tool lit
  the curve under the pointer red and only told you to select something first
  once you had clicked it. A selection you make before picking the tool is used
  as it is, the way Mirror uses one. The point to move, turn or scale about now
  snaps to endpoints, centers, shape corners and the origin with the same
  marker as drawing, instead of lighting up lines, and the angle or scale box
  opens next to that point rather than wherever the last box was. If you click
  an end, corner or center before pressing Enter, the tool keeps what you
  selected and reminds you to press Enter, instead of swapping your selection
  for the shape under that point. A click inside a shape, or an area you
  selected before picking the tool, gets a note that these tools work on lines
  and curves, not areas.
  An arc's center, the + it shows, is now a snap point too, for drawing as well.

### Fixed

- **An offset of a polygon stays tied to the polygon, and an offset follows a
  size you type.** Offset made a polygon's copy a free shape, so it could be
  dragged away from the polygon it came from. It now stays tied to it the way
  an offset of separate lines does: drag either one and the other comes along,
  and a radius, side count or rotation typed for either one, or set by a
  parameter, carries over to the other. Typing a width or height for a
  rectangle that has an offset, on the sketch or in the Inspector, left the
  offset where it was, and its sides could end up inside the rectangle; the
  offset now follows. The same held after a Fillet or Chamfer on a corner
  turned either shape into lines, and that follows now too, rounded corner
  included. A typed size that would leave nothing of an inward offset is
  refused, and I say why; a parameter that does it keeps its value, and I say
  the offset could not follow. A polygon whose offset was turned into lines
  keeps its side count, because its lines cannot take another. A slot's offset
  is still a free copy.

- **A spline builds exactly as you drew it.** The solid a spline made followed
  a slightly different curve from the one drawn in the sketch: a few
  millimetres off on a long spline, and leaving its ends at a different angle.
  A spline you draw now builds as the very curve you see. Splines already in
  your documents keep building as they did, so nothing you have made changes
  shape.

- **Every sketch dimension shows in the Parameters panel.** A dimension on an
  arc, an angle, or a distance between two pieces of geometry never appeared
  there; only the sizes of single shapes did. They are all listed now, and a
  value typed into any of them changes the sketch.

- **Typing a value into an arc's diameter on the canvas changes it.** The
  dimension took the number and nothing happened.

- **An inward offset stays inward when a parameter drives it.** Naming an
  offset's dimension, or giving it a formula, moved the copy to the other side.
  A parameter now sets an offset's distance and never its side, even when its
  formula goes below zero.

- **Opening a STEP or mesh file no longer asks you to save first.** File > Open
  adds those to the document you have open, so it now asks "Save your changes
  before opening another document?" only when you pick a SindriCAD document,
  the one thing Open replaces. Before, answering Discard also threw away the
  recovery copy of a document that was never closed.

- **The Sketch Palette's switches do what they say.** Sketch Grid and Show
  Profile change the screen as soon as you click them: the grid used to stay
  until the mouse next moved over the canvas, and Show Profile never hid the
  shading of the sketch you were editing. While it is off, the hidden areas
  cannot be picked either. The Construction box now shows the geometry you
  have selected: select a construction line and the box is ticked, untick it
  and the line becomes normal, the same as right-click > Make normal. A
  selection that is only partly construction shows a dash. The same click also
  sets what you draw next, and with nothing selected the box shows that. After
  a click on any box, Escape, Delete and Ctrl+Z work straight away; they used
  to do nothing until you clicked the canvas. Reference Dim now follows the
  Dimension tool's own right-click menu, and every item in the palette has a
  tooltip saying what it does.

- **A dimensioned line keeps its dimension when you make it construction.**
  Locked or not, its value and its dimension and extension lines stay, as they
  do on any other line. Before, only the number was left.

- **The tangent symbol sits where the curves touch.** Between an arc and a line
  or between two arcs, the T is drawn at the point of tangency instead of
  somewhere between the two curves. Two symbols on the same spot, like a
  tangent and a coincident where an arc leaves a line, sit side by side instead
  of one on top of the other.

- **Break keeps the constraints of the curve it splits.** A Coincident at either
  end, and Horizontal or Vertical, now carry over to the two halves instead of
  disappearing. Length and Equal no longer apply to a half, so those are removed,
  and I say how many.

- **Pressing X in the middle of a drag no longer leaves an undo step that does
  nothing.**

- **Typing in the parameters panel while a tool is open no longer changes an
  earlier feature.** The panel kept showing the last feature you clicked, so a
  Start offset typed there while extruding a side face changed your first
  extrude instead of the new one. While a modeling tool or a pick is running,
  the panel is now read-only and says why, and starting a tool takes the last
  feature out of it.

- **The extrude preview no longer hides which areas you picked.** The selected
  areas get an orange outline drawn on top, and the preview is fainter, with its
  edges drawn, both when you create an extrude and when you edit one.

- **Section closes with its document.** New, Open, Close and Recover now take
  down the cut and its arrow, so the next document is never cut by a plane you
  cannot see.

- **Section's offset box sits beside the model instead of on the cut.** Its
  buttons go with it, and flipping the side with F or typing an offset now shows
  straight away instead of waiting for the mouse to move.

- **The bug report button no longer covers Cancel.** It sat over Cancel, the
  busy label and the failing-features badge in the bottom right corner, so a
  click on Cancel could open a bug report instead of stopping the work.

- **Sweeps and lofts no longer fail with "Standard_OutOfRange" when a line in
  the profile overshoots the closed shape.** I ignore the loose ends now.

- **Sketch geometry dimensioned to projected edges follows the body when it
  changes size.** It used to jump to a mirror image on the far side of the edge.
  If I cannot find a solution on the same side, I keep the sketch where it was
  and say so, instead of moving it to the wrong side.

- **Cancel stops an import.** Cancelling while an imported file is still being
  built now takes the import back out, and a cancelled rebuild is no longer
  shown as an error.

- **Move keeps a distance you type before picking an arrow.** It asks which
  direction you mean, and pressing Enter with nothing moved now says so instead
  of closing without a word. A click in empty space with nothing moved still
  closes Move.

- **Pressing Enter on a value you did not change no longer changes it.** Values
  are shown rounded, and opening one and pressing Enter used to save the
  rounded number: in inches a 1/16" sketch dimension became 0.063" (1.6002 mm
  instead of 1.5875 mm), and re-opening an extrude, a fillet, a chamfer or an
  offset plane moved it slightly the same way. Now an untouched value keeps
  its exact number, and so does a new dimension you accept without typing, so
  accepting the measured length of a line does not move it. A number you type
  is taken as typed, even when it is the number already shown.

- **Dragging a rectangle that is constrained to the origin no longer drags the
  origin along.** The origin slid away with the rectangle and could not be
  picked at 0,0 again until the sketch was reopened. Now a fully dimensioned
  rectangle stays put, and one with free sides stretches, with its corner held
  on the origin.

- **Trim lights up the piece it will remove, not the whole curve.** With Trim
  picked, hovering a line lit the whole line red, which said the whole line was
  about to go. Trim removes only the part between the nearest crossings, and
  now only that part lights up, on lines, arcs, circles and the sides of a
  rectangle. A curve nothing crosses still lights up whole, because Trim
  deletes it whole.

- **Trim cuts where a curve touches another one.** A tangent touch, like a belt
  line meeting a pulley, was never a cut point, so Trim deleted the whole curve
  instead of trimming it to the touch. A touch now counts as a crossing for Trim
  and Extend. A line trimmed against an arc also ends exactly on the arc; it
  could end up to 0.009 mm off it before.

- **Trim keeps the constraints that still apply to what is left.** Trim treated
  every piece it kept as a new curve, so every constraint on the old one was
  deleted without a word: an offset link, a tangency, a horizontal. The pieces
  now keep them. A constraint that can no longer apply, like a length on a line
  that just got shorter or a Fix on an end that was cut off, is removed, and a
  note says how many.

- **The two halves of a Break can be pulled apart.** Break left the halves
  joined at the cut, with nothing on screen to show the join or to delete, so
  dragging the cut always moved both. In Select, Shift-drag from the cut toward
  the half you want to move, or right-click the cut, pick Disconnect and drag,
  and only that half's end leaves. Break now says how when it splits a curve.
  Shift-drag does this anywhere the end of a line, arc or spline, or a sketch
  point, shares a spot with another curve's end and no constraint holds it
  there, not only at a cut. A rectangle, polygon or slot corner, a centre or
  projected geometry is never the part that moves. An end a Fix holds stays put.
  So does an end a Coincident constraint holds, under Shift-drag: every corner
  of a chain of lines, and a line or arc end you snapped onto a point. To pull
  one of those apart, right-click its Coincident badge and pick Disconnect,
  then drag; the join goes with that end, and one undo brings both back.

- **Offset with Chain Selection takes the whole outline when construction lines
  run to its corners.** They counted as part of the outline, so every corner
  they reached stopped the chain. If three real curves meet and the chain has to
  stop, I now say where, instead of quietly offsetting only the curve you
  picked. Double-click chain select no longer picks up construction lines
  either, unless you double-click a construction line.

- **The distance you type after using the Offset right-click menu goes into the
  box again.** Before, the menu took the typing away from the box, so the
  distance went nowhere and Enter did nothing.

- **Coincident can join two ends that sit a hair apart**, for example after a
  trim: click the spot twice.

- **Joins between points that already touch are no longer drawn amber.** A
  Coincident between two ends at the same spot showed as if the sketch had too
  many constraints.

- **Fillet and Chamfer say why they can't use a rectangle, polygon or slot.**
  These shapes are one piece, not separate lines, so the tools lit the whole
  outline red and then ignored the click. Now they light only lines, and a click
  on one of these shapes says what to do instead: draw the sides with the Line
  tool. A click right next to a corner now also takes the line that is
  highlighted, instead of doing nothing.

- **A polygon's side count shows in the preview as you type it**, before you
  click the tick. Typed radius, width and diameter values redraw straight away
  too.

- **Chaining a line that snaps almost vertical or horizontal no longer opens a
  tiny gap at the joint behind it.**

- **Fillet and Chamfer no longer flip the line they shorten**, so constraints on
  its far end stay on the right point. A coincident on the corner you round off
  goes away with the corner instead of pulling the profile out of shape.

- **Separate says when it drops loose surfaces.** A surface with no thickness
  cannot become a body, and Separate dropped every one it found without a
  word. A yellow note now says how many it dropped and from which body, and
  that any part of the shape made only of those surfaces is now open or
  missing. On a body made only of surfaces, Separate makes a body from each
  of them, and the note is about the loose faces that belong to none. The
  bodies it makes are the same as before.

- **A note after an export no longer reads as a failed export.** The list
  shown after an export put every note under the same line as a feature that
  failed. So an STL written in full, with unmatched edges a slicer might
  complain about, said a feature had failed and its result was not in the
  export, and the title said the export had warnings. Notes now read
  "Note: ..." and the title only says there are warnings when a feature really
  is missing from the file. A feature that is missing is named the way the
  timeline names it, like "12 · Extrude", instead of by an internal id, and its
  reason is written the way the timeline writes it, with the body's name filled
  in. The same goes for the print project export and for publishing to
  TinkerAtlas.

- **Split Body cuts an imported assembly kept as one body.** It used to hand
  the whole body to the geometry kernel in one go. On the Ender 3 assembly's
  Skjermdeksel (908 parts) that failed with "Null TopoDS_Shape object" or ran
  for over 13 minutes, and a failed cut of all bodies left the bodies before
  the failing one cut. Now each part is cut on its own (about 9 seconds for
  Skjermdeksel), and if one body fails nothing is changed. Splits saved before
  this build still cut the way they did, so the bodies after them keep their
  numbers. Where that old way fails, such a split stays red and says so: edit
  it and press OK to cut it part by part. Where it cut damaged parts and the
  pieces do not add up to the body, a yellow note says that too.

- **A split that changes nothing says so.** If the plane misses the body, lies
  on one of its faces, or crosses only damaged parts, the split is red with a
  message saying which, instead of looking done. Older files can have such a
  split, saved as if it worked: it shows red now. A body the plane does not
  reach is also no longer broken up into one body per part. And a split whose
  bodies were removed earlier in the timeline says so, instead of cutting fewer
  of them without a word.

- **Redo after adding a feature to a large model no longer re-meshes all of
  it.** On the Ender 3 assembly, redoing a split rebuilt the display of all 340
  bodies (over 2 minutes, one part alone 55 seconds), long enough for the app to
  report that the geometry engine stopped responding. It now takes 8 seconds.

- **"N bodies selected" clears when the selection does.** After an undo the
  prompt could go on counting bodies that were no longer selected.

- **An error about a body calls it by the name you gave it.** Rename a body in
  the Browser and a failed feature's message still used the name it was built
  with, for an import the product name inside the file, which appears nowhere
  on screen. Messages and the timeline's notes now use your name.

- **A model with a few unusual imported surfaces no longer blanks the whole
  view.** On a 340 body Ender 3 assembly, seven imported parts each had a
  cone-shaped face that was never cut into triangles, and the size reported for
  the model came back as effectively infinite. The 3D view believed it: Fit and
  every window resize threw the camera so far away that nothing was left on
  screen, not even the grid, and pressing Fit again could not bring it back.
  The view now measures the model from what it actually draws whenever a
  reported size is not believable, and Fit always puts the camera back where the
  model is. Three related changes came with it. Opening or recovering a document
  frames it again: since early August an opened document came up wherever the
  camera happened to be, often showing nothing at all. File > New and Close now
  come back to the origin, instead of framing the document you just closed. Fit
  frames the bodies you can see, so after Isolate it goes to that one body
  instead of the whole assembly. And a document that opens with most or all of
  its bodies hidden now says so, with a Show all button, instead of leaving an
  empty view to puzzle over.

- **The installers now include the full license texts of the libraries inside
  them.** NOTICE.md has always said these texts ship under `LICENSES/`, and no
  build before this one actually included them. Every build now collects 61
  texts from the libraries it bundles, plus the Open CASCADE license and
  exception, and the build fails if a required text is missing.

- **A 3MF with colours in it opens again, including the ones SindriCAD writes.**
  Any 3MF carrying colour or material information failed to import at all, with
  a raw "Resource not found" or "unknown error" from the mesh library. That is
  most files a slicer saves, and it was every coloured project file SindriCAD
  exports, so the multicolour export wrote files the app itself could not
  reopen. Ten of ten real 3MF files on my machine failed. They now open, and the
  colour comes with them and lands on the nearest slot in your palette instead
  of being thrown away. A 3MF that already opened is read exactly as before.

- **A sketch you renamed keeps its name when you edit it.** Renaming a sketch in
  the Browser and then opening it to change something put the generic
  "Sketch3" name back the moment you pressed Finish. Editing a sketch rebuilds
  it from what the sketcher is holding, and the name was the one thing the
  sketcher never held, so it was dropped on every edit. Reported by Doug Smith.

- **Closing or replacing a document no longer leaves a phantom recovery
  prompt.** Starting a new document offered only "discard", with no way to save
  first, and opening another document replaced the current one with no warning
  at all. Either way the autosave snapshot of the abandoned work stayed on
  disk, so the next launch offered to recover a document you had deliberately
  walked away from. New, Open and the new Close all ask whether to save first,
  and discarding clears the snapshot, so a recovery prompt again means what it
  says: the app stopped with work you never saved. Reported by Doug Smith.

- **A text height of zero could take the geometry engine down.** Zero or a
  negative size crashes the kernel outright, and the live preview reaches it on
  every keystroke, so typing "0" as the first character of "0.5" was enough. It
  is refused now, both in the app and in the geometry engine itself.

- **"Open in OrcaSlicer" lands on your U1 preset again.** If your active
  Orca printer preset was made from scratch rather than copied from the
  Snapmaker one, the handoff silently gave up and Orca opened the file on a
  throwaway printer named after it, with a blank process and zero line widths.
  Such a preset now flattens like any other, its process and filament are
  matched by what the printer is rather than what the preset is called, and if
  Orca's active printer is itself one of those throwaways the handoff picks
  your newest U1 preset instead. When the preset cannot be read at all,
  SindriCAD now says so in a warning instead of only in the console.
- **Body colours now survive opening a 3MF project in PrusaSlicer.** A body
  assigned to a palette slot other than the first came into PrusaSlicer on
  extruder 1, while painted faces on it kept their colour. PrusaSlicer ignores
  the per-object extruder that Orca and Bambu Studio read, but it honours
  per-triangle paint just like they do, so a body on any other slot now carries
  its slot on every triangle. Verified on PrusaSlicer 2.9.6; Orca reads the
  file the same as before.
- **A tapered extrude no longer takes fifteen seconds to rebuild.** Reported
  from Windows: the taper appeared about twenty seconds after typing the angle.
  Every change to the taper angle or the distance was starting a fresh Python
  process just to safety-check the shape against a kernel hang, and that
  process start-up was the entire wait; the taper itself takes about six
  milliseconds. The check now runs only on the profiles it was built for
  (curved or many-edged ones), and the geometry is unchanged.

- **The grid no longer floats up with an extrude's start offset.** Reported
  from Windows: with a start offset the grid plane moved up by the offset,
  leaving the origin hanging in space, and showing the sketch moved it back.
  The grid stays on the XY plane where the origin is, and only drops below it
  to stay under a model that sits under the origin.

- **Orbit no longer swings around a point far from the model after zooming
  out.** Reported on a long imported laptop stand: after a few wheel notches
  the view orbited around empty space instead of the part. Zooming toward the
  cursor pins the point under it by scaling the camera and the orbit centre
  about that point; over empty space that point is invented at orbit distance,
  so every zoom-out notch with the cursor off the model carried the orbit centre
  further away, and nothing ever brought it back. The orbit centre now stays
  within a ball around the model; when a zoom would push it out, it is pulled
  back and the camera moves with it, so the zoom and view direction you asked
  for are unchanged. Panning still moves the centre freely, and Fit resets it.

### Added

- **Center Arc.** The Arc button in the sketch ribbon has a second arc: click
  the center, click the start (that sets the radius), then sweep to the end
  and click. The arc goes the way you swept, so it can be longer than half a
  circle. The 3-point Arc is still the default and still on A.

- **The arrow keys turn the view in 15° steps.** Left and Right turn it
  around, Up and Down tilt it, the same way a drag would. Lock to Plane in a
  sketch still holds the view, and the keys do nothing while you are typing in
  a field. They are listed under `?`, and Help > Customize Shortcuts can move
  them to other keys.

- **Drag several sketch entities at once.** Shift-click or drag a box to select
  them, then drag any one of them and the whole selection moves together, as one
  undo step. Geometry joined to the selection stretches along. If one of them is
  held by a Fix, I refuse the whole drag and say why.

- **Switch existing geometry between construction and normal.** Right-click a
  selection and choose Make construction or Make normal, press X, or tick the
  Construction switch in the Sketch Palette while geometry is selected. A note
  says what changed. Making a closed outline construction removes its profile,
  and making it normal brings the profile back.

- **Lock Dimension is in the Constraints menu.** With geometry selected it locks
  every measured dimension on it at its current value; with nothing selected it
  waits for you to click geometry. It is also on the selection's right-click
  menu, and a dimension's own right-click still has Lock. I skip any dimension
  the sketch already implies, so a hand-drawn rectangle gets one width and one
  height, not four lengths that over-define it.

- **Edit a polygon after drawing it.** Double-click a polygon, or right-click it
  and choose Edit polygon, to change its radius, number of sides and rotation. A
  value driven by a parameter shows its formula there and stays bound unless you
  change it.

- **A polygon's centre and corners, and a slot's two end centres, are snap
  points**, so Rotate and Move can pivot exactly on them.

- **Merge into one solid fuses the solids of a body into one.** Right-click a
  body in the 3D view (a face of it, in Faces selection mode), or its row in
  the Browser, and choose Merge into one solid, next to Separate into bodies.
  With several bodies selected it merges each of them into a solid of its
  own, and says so; Combine is what joins bodies. It is for imported parts built from
  solids that overlap, with loose surfaces lying on or between them, which
  export as an STL a slicer calls broken: Skjermdeksel on the Ender 3 file is 50
  solids, most of them overlapping, and 87 loose surfaces. The body keeps its
  name and its place in the Browser. Surfaces with no thickness cannot be
  printed, so the merge drops them and a yellow note says how many; if part of
  the shape existed only as those surfaces, that part is now open or missing,
  and the note says so rather than calling the result complete. Damaged solids
  are left out, never repaired behind your back, and a note counts them and
  says what they covered is missing. Pieces that do not touch all stay in the
  body, and a note says Separate into bodies splits them apart. Merging a body
  that is already one solid, or already solids that do not touch, fails in
  words: it says there is nothing to merge. Before anything is changed I check
  that the merged solid holds every solid that went in; when the geometry
  kernel loses part of one, which it can on solids that nearly coincide, the
  merge fails in words and the body stays as it was. Parts imported from a mesh
  (STL, 3MF) whose solids overlap usually fail that way today, and so does a
  very large body: the Ender 3 case as one body, 908 solids, fails within
  seconds, while Skjermdeksel, cut out of it with Split, merges. A flat text
  or a face colour on the body survives the merge.

- **Split Body is a panel now, and you fill it by clicking the model.** It has
  two fields, Body to split and Splitting tool, and the one waiting for a click
  is lit. Click a body in the 3D view or its row in the Browser to fill the
  first (Ctrl-click adds or removes one, or tick All visible bodies), then a
  flat face, a construction plane or an origin plane for the second. Drag the
  arrow or type an Offset to move the cut, pick which side to keep (Both, Above
  or Below), and press OK or Enter. Nothing is cut before that. Once both fields
  are filled a click in the model changes nothing, so a press that misses the
  arrow cannot move the cut; click a field first to pick it again. If the plane
  misses a body you picked, OK says which one. Bodies and a plane you had
  already selected fill the fields when it opens, and Cancel gives back the
  selection it took. The plane is drawn across the bodies it will cut, with a
  label on the side Above means. When the tool is a face, the cut follows that
  face if the body changes earlier in the timeline. Afterwards every piece is
  selected, and the new pieces of a body you renamed are named after it, like
  "Bracket (2)", through undo, redo and reopening the file. Double-click the
  split in the timeline to change it, or edit its Offset in the inspector. If
  the plane it used has since been deleted, suppressed or moved after it, the
  Splitting tool field opens empty and says why.

- **Right-click a body ▸ Split Body….** In the 3D view or the Browser, with
  that body already in the Body field.

- **Right-click ▸ Find in Browser.** Right-click a body, or any face or edge of
  one, and choose Find in Browser: the Browser opens the Bodies folder and every
  assembly group above that body, scrolls it into view if it is off screen, and
  selects it with a short flash so you can spot it in a long list. On an
  imported assembly that means going straight from a part on screen to its row,
  however deep it sits in the tree.

- **Separate into bodies.** Right-click a body that holds several parts which
  do not touch (a whole imported assembly, or a join of pieces that never
  overlapped) and choose Separate into bodies: each part becomes its own body,
  so you can hide, move, colour or export it on its own. The first part keeps
  the body's name and the rest are numbered after it. It is a step in the
  timeline, so undo or deleting it puts the body back together. Parts that
  touch or were fused into one solid cannot be separated this way; Split cuts
  those.

- **Export one body, and single one out, from its right-click menu.**
  Right-click a body in the Browser or the 3D view and choose Export ▸ STL… or
  3MF… to save just that body, named after it, without the which-bodies
  question File ▸ Export asks. The Browser's body menu also gains Isolate body
  (hide every other body, to work on this one) and Show all bodies to bring
  them back.

- **Right-click a face ▸ Find in Timeline.** Selects the feature that last
  shaped that face and scrolls the timeline to it if it is off screen, with the
  same short flash.

- **File ▸ Close (Ctrl+W).** Puts the current model down and hands you an empty
  document, asking whether to save first if there is anything unsaved.
  Requested by Doug Smith.

- **Chain select in a sketch.** Double-click any line, arc or curve and the
  whole connected contour comes with it; G does the same from the keyboard for
  everything already selected. It follows the geometry through corners, so a
  profile of straight edges and fillets selects as one thing, and it stops at a
  gap rather than jumping across it. A closed shape such as a circle or
  rectangle is a contour on its own and is never pulled into a neighbour's
  chain. Requested by Doug Smith.

- **A sweep can follow the edges of a solid.** Select one or more body edges,
  select a profile, and Sweep follows those edges instead of needing a path
  sketch drawn for the purpose. The path does not have to lie in a plane, which
  a sketch path always did, so a profile can now travel around a contour that
  turns in three dimensions. If the edges you picked do not meet end to end the
  timeline says so rather than quietly following the longest run of them.
  Requested by Doug Smith.

- **A section cut stays put, and you can sketch inside one.** The cut used to
  vanish the moment anything rebuilt the model, which included finishing a
  sketch, and no tool could be started while the section was open. The cut is
  now kept until you switch it off, and starting any tool puts the drag arrow
  away while leaving the model open so you can work inside it. Toggling
  Inspect ▸ Section again puts the model back together.
  Requested by Doug Smith.

- **Typing a comma as the decimal separator now works everywhere.** "12,5" and
  "12.5" both mean twelve and a half, in every numeric field, whatever your
  language is set to. Before, a comma was silently truncated: typing "12,5" as
  an extrude depth built a 12 mm wall and said nothing about it. A comma is
  always the decimal separator in a dimension field and never a thousands
  separator, so "1,500" is one and a half. Fullwidth digits from a Japanese
  input method are read too. Anything that is not a number in any language is
  refused with a message rather than guessed at, and the tools that used to
  fall back to a hidden default when they could not read a number now refuse
  and say so.

- **Japanese text renders without installing anything.** A subset of Noto Sans
  JP ships with the app and is used only for characters the rest of the font
  stack cannot draw, so English text is unchanged. Text on a face and sketch
  text now check that the chosen font can actually draw what you typed, and
  refuse with the characters named instead of embossing empty boxes into a part
  you then print.

- **An input method no longer loses what you typed.** Pressing Escape to cancel
  a kanji conversion used to close the panel and throw the text away, and the
  Enter that confirms a candidate used to commit a half-typed name. Keyboard
  shortcuts now stand aside while a conversion is open.

- **SindriCAD can now be translated.** Every label, menu, tooltip, dialog and
  message goes through a locale catalogue (`locales/en.json`), with English as
  the fallback for anything a translation lacks. Edit → Settings… picks the
  language; the app follows the system language on first run. A pseudo-locale
  is included for finding hardcoded or clipped text. Errors from the geometry
  engine and the shell that carry a stable code are translated by code; the
  rest stay in English. Bug reports now record the language they were filed
  from, and the reporter has a "translation" category that captures the string
  you were pointing at. How to add a language: `locales/README.md`.

- **Sketch dimensions can be locked.** Right-click any dimension badge and
  choose Lock dimension: it becomes a driving dimension at the value it already
  shows, and the geometry stops drifting out from under it. This works on a
  rectangle's width and height too, which previously could not be constrained
  at all. Unlock turns a driving dimension back into a measurement; Delete
  removes it. Asked for from the in-app reporter, who had no way to hold a
  value the sketch was already showing.

### Changed

- **The first rebuild after this update is slower, once per document.** The
  glyph check above has to discard geometry cached before it existed, or a
  document that already contains unrenderable text would keep restoring from
  the cache with no warning while the same file opened fresh elsewhere was
  refused.

### Fixed

- **A dimension badge now tells you whether it holds anything.** A solid
  border drives the geometry, a dotted one only measures it, and a dashed one
  is a reference dimension. A rectangle's width and height were drawn as
  though they were driving when nothing held them, which is why an Equal
  constraint could turn a 50 x 100 rectangle into a square with two dimensions
  apparently in place. A rectangle dimensioned with the dimension tool now
  reads as driving, and typing a new width retypes the dimension that holds it.

- **Changing a dimension's value now moves the thing you dimensioned.**
  Reported from the in-app reporter: retyping a circle's diameter let the
  solver split the correction across whatever the circle touched, so a
  rectangle the circle sat tangent inside changed size for no visible reason.
  Placing a dimension with Reference Dim switched on also says so now, in the
  prompt and in a message if the value you typed was discarded.

- **Editing a dimension the sketch cannot satisfy is refused and explained
  instead of turning every line red.** Reported from the in-app reporter: a
  circle held by two tangents to a fixed rectangle, with its centre fixed as
  well, cannot change size, and typing a new diameter left the whole sketch red
  with the impossible value in place. The edit is now put on trial the way a
  constraint is: the sketch goes straight back to how it was, the dimension
  keeps its old value, and the message names what is holding it. An angle in
  that message reads in degrees, not millimetres.

- **A sweep now follows the whole path.** Reported from Linux: "I expected
  Sketch 3 to follow around the contour of Sketch 2". A path sketch built from
  projected geometry was being cut into pieces by a rounding gap of a millionth
  of a millimetre, and the sweep silently followed only the longest piece, in
  the wrong place. Sweeps along a closed path also came out with no volume; they
  are solid now. If a path really is in disconnected pieces, or the sweep cannot
  build a solid at all, I say so instead of quietly adding a wrong or empty
  body.

- **A tangent circle no longer jumps to the far side of the line it was
  touching.** Reported from the in-app reporter: a 30 mm circle held in the
  corner of a fixed box by two tangents flipped outside the box when a
  concentric constraint was applied with the other circle picked first, and
  ended up touching one edge's extension rather than the edge. Tangency was only
  enforced against the infinite line the edge lies on, so a mirrored answer
  scored as satisfied. A tangent now means tangent to the line you drew: a
  solve that pushes the touch point off the end of the segment, or onto the
  other side of it, is re-solved from the side it started on, and refused with
  a reason if no answer on that side exists.

- **Pressing T in Extrude or Press/Pull while the depth box has focus arms the
  up-to target pick instead of typing a letter into the box.** Reported from
  the in-app reporter. The same goes for S in Thicken and F in Section. Once you
  have typed a value, letters stay in the box as before.

- **Construction and offset planes brighten under the cursor anywhere in the
  model view**, not only while an extrude is picking an "up to" target, so it is
  obvious when a plane is there to be clicked. Reported from the in-app
  reporter. A body face under the cursor still wins over a plane behind it, and
  in Bodies selection mode a click on a plane now selects it instead of doing
  nothing.

- **The ribbon's More-tools and split-button dropdowns no longer cover the
  Sketch Palette.** Reported from the in-app reporter. The palette steps aside
  while a dropdown is open and comes back when it closes.

- **Panning follows the mouse instead of trailing it.** Reported from Linux as
  a perceptible delay between moving the mouse and the movement on screen. A
  right-drag pan was smoothed toward its target over an eighth of a second,
  about seven frames behind the hand; orbiting and wheel zoom never had that
  lag, which is why it only showed on some gestures. The smoothing is now a
  single frame, so nine tenths of a move is on screen within two frames.

- **The geometry engine no longer fails to start on a machine that is short of
  memory.** Reported three times from one Windows session: extrudes were
  committed, showed up in the timeline, and then vanished from the model, with
  "geometry engine connection lost" arriving every few seconds. The engine had
  never started at all. numpy's BLAS sizes its scratch buffers from the CPU
  count when it loads, ran out of memory doing it, and took the engine down
  before it could open its socket. The engine now starts its maths library
  single-threaded, which is all it ever needed: heavy work is split across
  processes, not across BLAS threads.

- **When the geometry engine cannot start, SindriCAD says so once, instead of
  "connection lost" forever.** The old message described the symptom, repeated
  it every twelve seconds, and never said the engine had failed to start, so a
  session with a dead engine looked like a modelling bug. A failure before the
  engine is up is now one message that names what happened, quotes the engine's
  own last words so a screenshot is enough to diagnose it, points at the bug
  button in the corner, and stops the reconnect attempts until you press Try
  again.

- **A fillet or chamfer the kernel refuses now says so.** Reported from the
  in-app reporter: a chamfer came out the same size whatever number was typed,
  the status bar said "Meshing" and never finished, and Ctrl+Z did nothing. On
  that body OpenCASCADE declines a chamfer on most edges at any size, and a
  failed feature is a recorded no-op whose error I was hiding for the whole
  time a tool preview was live. The tool now shows the kernel's own reason
  ("try a smaller length value(s)") in its prompt while it is open.

- **The status bar no longer calls a slow feature "Meshing".** A feature was
  announced only once it had finished, and a build that reuses the cached
  history of everything before it announced nothing until the new feature was
  done, so the whole wait wore the previous build's label. Every feature is now
  announced before it runs, every job starts from a clean slate, and a phase
  with nothing to count says "building".

- **Ctrl+Z works while a fillet, chamfer or extrude is open.** The tool puts
  the caret in its on-canvas dimension box and keeps it there, and every
  keystroke aimed at a text field was handed to the WebView, whose own text undo
  ate it. Undo and redo now reach the app whenever nothing has been typed into
  the box since it took focus, and they close the open tool first.

- **A fillet or chamfer size that is still being typed no longer rebuilds
  every frame.** Typing "0" on the way to "0.5" left the model rebuilding
  continuously with a build indicator that never cleared. The safety check that
  protects against a blend the kernel can hang on also runs once per edge
  selection now instead of once per size, so retyping a value is no longer
  several seconds of waiting per number.

- **A constraint could not be deleted when its symbol sat on the line it
  holds.** Reported from the in-app reporter: "could not delete a parallel
  constraint, tried double clicking it". A constraint symbol is drawn on the
  geometry it constrains, so clicking it selected the line underneath and
  redrew the symbols, and the click never reached the symbol. Nine of the
  fourteen relationship types were affected, and right-click and Delete did
  nothing either. A symbol now takes a right-click, which offers Delete
  constraint, and a double-click. Clicking the line under a symbol still
  selects the line.

- **A line's length and a circle's diameter could not be deleted, only
  replaced.** Reported from the in-app reporter: "trying to delete a dimension
  in a sketch, nothing happens". Those two dimensions live on the shape's own
  badge, which offered Delete dimension greyed out while the Delete key deleted
  the shape instead. The badge now knows which dimension drives it: right-click
  and Delete both remove it, and pressing Delete straight after clicking a badge
  removes the dimension rather than clearing text you have not typed yet. A
  badge that nothing drives is drawn with a dotted border, so a measured
  diameter and one you set no longer look identical.

- **A horizontal or vertical smart dimension drew nothing at all.** Placing one
  by dragging the label sideways created the dimension and the sketch obeyed
  it, but no badge appeared, so it could not be seen, edited, moved or deleted.
  These now draw across the gap they measure and keep their sign, and can be
  dragged and switched to a reference dimension like every other dimension.

- **A Fix constraint now actually holds.** Reported from the in-app reporter:
  a circle pinned with Fix moved anyway when grabbed by its rim. A rim click
  sits a radius away from the centre, so it never became a point drag, the one
  path that already refused a fixed point. It became a whole-entity drag that
  never consulted the solver, and because a Fix stores no position, the solve
  afterwards re-pinned the point wherever the drag had left it. The drag is now
  refused before anything moves, and Move, Rotate and Scale refuse a pinned
  selection too.

- **Dragging a filleted side keeps its fillets tangent while you drag.**
  Reported from the in-app reporter. Grabbing a side tore every joint open
  until you let go: the drag moved the line and its neighbours' endpoints by
  arithmetic and only asked the solver to sort it out on release. Every frame is
  now solved with the side you are dragging held under the cursor, and a
  release that lands while the last frame is still solving settles properly.

- **A sketch fillet keeps the radius you typed.** The fillet tool drew the arc
  and forgot the number: nothing was labelled or editable, and the next solve
  was free to resize it. A fillet now records its two tangencies and its
  radius, so the radius shows as an ordinary dimension you can edit. If those
  constraints cannot coexist with the rest of the sketch, the fillet still lands
  and I say what could not be applied. An arc's centre can also be grabbed and
  dragged now, not only its endpoints.

- **Editing a sketch dimension from the inspector now behaves like editing it
  on the canvas.** Reported from the in-app reporter: outside the sketch the
  number changed but attached circles and tangent lines stayed put, and inside
  the sketch the edit was silently thrown away on Finish. The value now becomes
  a real driving dimension and the sketch re-solves, so attached geometry
  follows; while the sketch is open the edit goes into the live sketch instead
  of a copy. Rectangle width and height, slots and polygons still edit their
  coordinates directly.

- **Sketch dimension labels and constraint icons stay inside the 3D view.**
  Reported from the in-app reporter: with a sketch open, the badges and
  constraint icons were drawn over the ribbon and the side panels, and clicking
  a panel could open a dimension box instead. Both layers floated over the
  whole window with nothing stopping them at the edge of the canvas. Labels are
  now clipped to the 3D view, a label whose anchor leaves the view is not drawn,
  and they sit below the sketch palette. The one label that stays is the one
  you are typing in.

- **A press/pull no longer comes untied from its up-to plane when the sketch
  under it moves.** Reported from the in-app reporter: moving a circle in the
  sketch made the column above it throw an ambiguous-reference warning and snap
  back to its plain extrude height. A saved face pick is stored as a point, and
  once the face slides sideways out from under it, the nearest point on that
  face lands on the rim it shares with the wall beside it, so both report the
  identical distance and the pick was refused. A face that has slid off its
  point is now recognised by the surface it still sits in and the feature keeps
  its up-to plane; the timeline flags it amber so you can see the reference
  drifted and re-pick it. When a pick really is ambiguous the message now also
  says where to repair it.

- **Clicking a sketch profile area now works before there is a solid.** On a
  document holding a sketch and nothing else, clicking a profile area to
  pre-select it for Extrude did nothing at all. The viewport switches picking
  off while a chunked reply is being drawn, and every reply is chunked,
  including one whose mesh is empty, so a build with no geometry opened that
  stream and nothing ever closed it. The stream now ends whenever the model is
  dropped, not only when a model arrives.

- **The camera no longer flips a quarter turn per step when you orbit or zoom
  from the Top or Bottom view.** Reported from the in-app reporter. Dragging or
  scrolling from those two views snapped the picture through about 90 degrees
  on every mouse move and every wheel notch instead of orbiting. Top and Bottom
  left the orbit up-vector lying exactly along the line you were looking down,
  so there was no well-defined "up" left to turn around and the view was rebuilt
  from floating-point noise each frame. Top and Bottom now use the same
  up-vector the navigation cube already showed for them, and orbit refuses to
  sit on a degenerate axis at all.

- **Coincident, Midpoint and Symmetric can now grab a circle's or an arc's
  centre.** Reported from the in-app reporter: clicking a circle's centre with
  Coincident did nothing, and the message that came back talked about
  endpoints. A centre was always a valid target for a dimension and for Fix, but
  the constraint tools kept their own list of pickable points with no circle in
  it, the solver would not have resolved such a constraint anyway, and the next
  edit would have deleted it. All three now read the one list the rest of the
  app uses, so a centre is a point like any other.

- **A constraint tool now highlights the one side of a rectangle you are
  pointing at.** Hovering a rectangle side with Collinear or Parallel lit all
  four sides red while the distance tool lit just the one, so a rectangle looked
  like a single indivisible thing. The click was always per side; only the
  highlight was not. Move still highlights the whole shape, because that is
  what it acts on.

- **Constraints on a rectangle's sides and corners are no longer refused as
  conflicts.** Midpoint, Symmetric and Collinear on a rectangle mostly came back
  with "that constraint conflicts with the ones already on this sketch" and
  changed nothing, and whether they worked depended on which corner you picked.
  Nothing was in conflict: the solver takes the shortest path downhill from the
  shape as drawn, and that path is often to squash the rectangle to nothing or
  shrink a line to zero length, which the app then refuses. A refused solve is
  now retried once from a start that holds every line at the length it already
  has, leaving rotating and moving as the only ways to satisfy the constraint.
  Measured across 36 starting angles per tool, every one of those cases now
  applies; a constraint that genuinely cannot be satisfied is still refused.

- **Tangent now moves the circle you picked instead of growing it.** Reported
  from the in-app reporter: arming Tangent, clicking a circle and then the edge
  it should touch made the circle bigger rather than sliding it over, while the
  same gesture after typing a diameter moved it correctly. While a constraint is
  applied the picked entity's size was held only for edge-to-edge distance
  dimensions; a tangent was not on that list, so the circle paid for the
  correction half in position and half in radius. Tangency now counts as a
  positioning gesture like those dimensions, so the circle keeps its size and
  moves, with or without a dimension on it. A picked arc no longer grows either.

- **A dimension on a shape centred on the origin can be clicked again.**
  Reported from the in-app reporter: on a rectangle drawn around the origin,
  clicking the vertical dimension did nothing except turn the horizontal origin
  axis dotted. A badge asks whether geometry under the cursor wants the click
  first, and the origin axes were answering yes: a centred rectangle puts its
  height badge exactly on the X axis and its width badge on the Y axis. The
  origin axes no longer take a click that landed on a badge, and a selected axis
  draws solid in the selection colour instead of going dotted.

- **Double-clicking a dimension badge, a patterned copy or a piece of text
  works again.** All three waited on the browser's own double-click, which
  never arrived: in the Chromium webview a second press on an element the first
  press rebuilt produces no click event at all. I now recognise the second press
  myself.

- **The Sketch button now uses the face you already selected.** Reported from
  the in-app reporter: you had to click Sketch first and then the face, while
  Press/Pull two buttons away already worked off a selected face. Selecting one
  planar face and pressing Sketch, a sketch tool, or S now enters the sketch on
  that face straight away, on the same plane and grid a click gives, and the
  sketch follows the face on later edits. Selecting nothing, several faces, or a
  curved face still asks you to pick.

- **Finishing a sketch you never drew in no longer leaves an empty sketch
  behind.** Creating an offset plane opens a sketch on it, and if you only
  wanted the plane, Finish Sketch used to add an empty sketch to the Browser
  that you then had to find and delete. The guard against that had been dead
  since sketches gained a fixed origin: entering a sketch adds the origin point
  and axes, so "nothing has been drawn" never fired. The check now runs at
  commit time, where it can tell real geometry from the origin.

- **Rolling the timeline marker back before an offset plane now hides that
  plane.** Reported from the in-app reporter. It stayed drawn after the marker
  moved past it and was still a live pick target: you could select it, sketch
  on it, or press/pull up to a plane the model had not built yet. The rebuild
  was always right; only the on-screen overlay read the whole document instead
  of the part up to the marker. A suppressed plane is hidden now too.

- **Construction planes no longer draw a line across your part.** Reported
  from Linux. If a part was wider than 80 mm the translucent plane square
  stopped short of its edges, and because the plane floats above the face, that
  boundary slid across the surface as you orbited and read as a stray line
  hanging in space. The square was a fixed 80 x 80 mm. It is now sized from the
  model and re-sized whenever the model changes. Bug reports also record the
  depth-buffer precision the machine granted, the one GPU fact Linux webviews
  do not fake.

- **"Extrude up to" now shows you what you are aiming at.** Reported from the
  in-app reporter. Pressing T in Press/Pull or Extrude armed the target pick and
  then nothing lit up: sweeping across a face or an offset plane looked like
  sweeping across empty space. Both tools now highlight the face or plane under
  the cursor while T mode is armed, in the same body-first order the click
  uses. Esc or finishing the operation puts the highlight out.

- **Menus now size themselves to their contents.** Reported twice from Windows
  11: every dropdown had a wide empty margin down its right-hand side, and
  longer entries broke across two lines. The popup was sized to its widest
  single word and then padded to a fixed 220 px, so how it looked came down to
  whichever font the operating system substituted. Each menu is now exactly as
  wide as its longest line, on any font. The view cube's right-click menu also
  no longer hangs off the edge of the window.

- **The window no longer flashes white when you drag it bigger on Windows.**
  Reported from a machine that was low on memory. The window is drawn without
  system decorations, so the whole client area belongs to the WebView, and the
  WebView had no background colour of its own: the area a native resize exposed
  showed white until it got around to painting. The window now declares the
  app's own background colour.

- **The 3D view comes back by itself when the graphics driver takes its
  context away.** A lost context happened in silence, the view stayed blank
  until you happened to orbit, and then came back black because rebuilding the
  context threw away the background colour. Losing the context now tells you
  what happened and leaves a note for the bug reporter, and getting it back
  repaints the view immediately, in the right colour.

- **Stretching the bug report box and letting go outside it threw the report
  away.** Reported from the in-app reporter. Dragging the box's resize grip far
  enough down and releasing over the dimmed background closed the dialog with
  everything typed. The browser reports a drag that ends outside the dialog as
  a click on the background. The dialog now closes only when the press and the
  release both land on the background, and what you typed is kept and put back
  if the dialog closes before you send it.

### Added

- **Cancel Sketch, next to Finish Sketch.** There was no way out of a sketch
  that was not a commit: Escape only returns you to the select tool, and any 3D
  command finishes the sketch first. Cancel leaves the sketch without saving it,
  and an offset plane you just created stays. It asks first only if you drew
  something. Offset Plane and Datum Plane also say which is which on hover:
  the first creates the plane and starts a sketch on it, the second creates the
  plane only.

### Fixed

- **Extruding an area whose boundary is shared by two sketch shapes built a
  different area instead.** Reported from the in-app reporter: a square sitting
  flush in the corner of a rectangle, pick the corner area, and the extrude
  skipped it while a later cut landed somewhere else in the sketch. Where two
  shapes draw the same edge, the geometry engine recorded that edge as belonging
  to only one of them, so the area no longer matched the name the app had stored
  for it and the pick drifted onto a neighbour. That edge now counts as belonging
  to both, and an area is recognised by name again. A file affected by this
  rebuilds with the areas you actually picked.

- **Clicking a sketch profile area now highlights it right away.** Clicking an
  area in the model view selected it, and the status bar said so, but the fill
  stayed the pale hover colour until the mouse moved, so it looked like the click
  had missed. The viewport only draws a frame when something asks for one, and
  the area-click path never did. The repaint request now lives in the one place
  a region's fill changes colour, so the click paints immediately, and so do the
  Escape clear, sketch mode's area picks and the extrude tool's area toggles,
  which had the same gap.

- **A number typed into the inspector now rebuilds the model.** Reported four
  times from the in-app reporter: a target offset on a press/pull, a sphere's
  radius, a sketch dimension. The value took, the panel showed it, and the
  model did not move until the timeline marker was dragged back and forth or
  Compute All was pressed. The edit wrote the new number into the feature in
  place, and the rebuild that followed only sends the sidecar the features
  whose object changed, so it sent nothing. Every numeric edit now replaces the
  feature it lands on, and the rebuild carries it.

- **A sketch drawn on a body's face now follows that face.** Reported in
  [#52](https://github.com/MakerViking/sindricad/issues/52). Sketching on the top
  of a 10 mm box and cutting a pocket, then changing the box to 20 mm, left the
  sketch at the old height: the pocket was cut 10 mm inside the part, where it
  sealed a hidden cavity that printed as a hollow. Nothing warned, because the
  sketch only remembered a position, not the face it was picked on.

  A sketch, or a datum plane, made on a face now remembers the face as well and
  finds it again on every rebuild, so the sketch moves with the face when
  something upstream changes. The sketch's own coordinate system stays put: no
  in-plane shift, no rotation, and the grid it snaps to is the same one as
  before. Sketches on the base planes and on offset planes are unchanged.

  When the face can no longer be found with confidence, because it was cut
  away, tilted, or split into two faces on different planes, the sketch stays
  where it was and the timeline shows an amber marker on it saying so, with a
  Re-pick button to point it at the right face. It never guesses. Sketching on a
  curved face still works as before, on a flat plane touching the surface, and a
  note at pick time says that such a sketch will not follow later edits.

  **Documents saved before this build keep their sketches where they were.** The
  face was never recorded, so there is nothing to follow, and an existing sketch
  cannot be converted in place. To get a sketch that follows, draw it again on
  the face (right-click the face, "Sketch on this face") and point the extrude
  at the new sketch.

- **A cut that closes a cavity inside a body is now flagged.** The shape above
  is exactly what an older document with a stale sketch produces, and it is
  invisible from outside: same volume, one body, one more shell. Any extrude,
  revolve, loft or sweep cut that seals a void now shows an amber marker on the
  feature reading "This cut closed a cavity inside the body." It is a note, not
  an error, since a deliberate hollow is legitimate.

  The same amber marker now appears on any feature that built with a warning:
  a saved reference that resolved loosely, a sketch region whose stored point
  no longer lands in a profile, or a feature skipped because the body it points
  at is gone. Those situations are not new and used to pass without a mark;
  hovering the marker shows the reason.

- **A mesh file with more than one object was refused as too detailed to
  import.** Reported with a two-object Bambu Studio 3MF. The check that asks
  whether an imported mesh reduced to something editable was measuring the
  whole file at once, so two objects that each passed comfortably were refused
  as a pair, and a plate of a dozen parts was charged twelve times the budget
  of the same parts imported one at a time. Each body is now judged on its own,
  including a body that is an open shell rather than a solid, and when one
  really is too faceted the message says which one it is instead of quoting a
  total. A separate, much higher whole-file limit still stops a file that would
  be too much to draw at once, with a message that says that is what it is.

  Counting the triangles in a 3MF was wrong on the same kind of file for the
  same reason: Bambu Studio, Orca and PrusaSlicer put each object in its own
  part and leave the top-level part as a list of references, and only that
  first part was being read. A 9,268 triangle file counted as 122, which sized
  its loading deadline from almost nothing. Every part is counted now.

- **An extrude aimed at a face or plane could never go back to a plain
  distance.** Nothing in the app could remove an up-to target once it was set,
  and because Taper is hidden while a target exists, taper was out of reach for
  good on such a feature. The inspector now shows an "Up to" row naming the
  plane (or "Picked face") with a button that clears it; clearing puts the
  feature back on a plain distance, 10 mm if it had no depth left, and brings
  Taper back. In the Extrude tool, Shift+T clears the target during the depth
  step, and the prompts now say that T picks one. Press/pull features get the
  same row.

- **Tilting the SpaceMouse also zoomed the view.** A 6DOF puck leaks a few
  counts onto its neighbouring axes when pushed hard, and about 30 counts of
  push/pull during a firm tilt was enough to clear the 24-count deadzone and
  start a slow, continuous zoom. Every axis was conditioned on its own, so
  nothing could tell a leak from a deliberate nudge. Motion is now filtered
  across axes as well: an axis weaker than 25 percent of the strongest axis in
  the same frame is ignored, so the tilt orbits and nothing else happens. A pure
  push/pull still zooms, and two strong axes at once still both work. There is a
  "Cross-axis filter" slider under Deadzone in 3D Mouse Settings to make it
  stronger, weaker or off, the live axis bars dim an axis the filter is
  ignoring, and the settings preview cube uses the same filter as the real view
  so the two can no longer disagree.

- **Right-clicking a sketch line at its midpoint threw away a multi-entity
  selection.** The line's length badge sits right there, and its press handler
  acted on any mouse button, so a right-click replaced the selection with that
  one line and the menu offered Horizontal and Vertical instead of Parallel,
  Perpendicular, Equal and Collinear. Only the left button acts on a badge now.
  Multi-select in a sketch is Shift+click or a box drag; Ctrl+click still
  replaces the selection.

- **Importing some 3MF files reported "the geometry kernel crashed".** Reported
  with a project file written by Bambu Studio. The file was fine: the crash was
  in the cleanup pass that turns imported triangles back into flat, editable
  faces. On some parts that pass builds a solid the geometry kernel considers
  invalid, and the face-merging step that follows would take the whole geometry
  process down rather than return an error. That process dying is what the
  generic crash message was reporting.

  Invalid solids are now detected before that step, on both of the paths that
  could reach it, and the import falls back to the uncleaned mesh instead of
  dying. The same crash was reachable without importing anything, through the
  Clean Up command, and that route is fixed too.

  Note this stops the crash rather than making every file import. A mesh that
  does not reduce to a clean editable model is still refused, now with a clear
  message saying so.

- **Editing an extrude threw away its start offset, taper and target offset.**
  Those three are typed in the inspector panel, and the Extrude tool has no
  field for any of them. Re-opening a feature with the tool and committing any
  change, even a small depth adjustment, deleted every one of them. They now
  ride through an edit untouched. Values typed in the inspector always survived
  saving and reopening the file; it was only the tool edit that lost them.

- **Dimensioning two points always gave a horizontal or vertical distance, never
  the direct one.** Which of the three you get is meant to follow the cursor as
  you drag the label, and the choice was instead being made once, at the moment
  of the second click. At that moment the cursor is sitting on the point just
  clicked, which is the one place the direct distance can never be chosen, so it
  was unreachable.

  Dragging the label now switches between them live: above the pair gives the
  horizontal distance, beside it the vertical, and out to the side the direct
  distance, with the label reading DX, DY or D to match.

- **Text in menus sat in the wrong place.** Reported on Kubuntu, but it was
  wrong on every platform. Rows without a keyboard shortcut pushed their label
  hard to the right, and rows with one left it stranded in the middle, because
  the label had no rule telling it to take up the leftover space beside the
  check-mark slot.

### Added

- **Importing a mesh now recognises the round holes and rounded edges in it.**
  Asked for in [#49](https://github.com/MakerViking/sindricad/issues/49). An STL
  or 3MF only carries triangles, so a 3 mm bore used to arrive as sixty-odd flat
  strips. You could select one of them, but nothing treated it as a hole: it had
  no radius to search for, picking it picked a strip, pushing it dented that
  strip, and a fillet on its rim failed.

  Importing now looks for the curved surfaces those triangles came from and
  rebuilds them as real geometry. Flat faces were already recognised; what is
  new is cylinders, which covers bores, round bosses, and the fillets that run
  along a straight edge. A rim comes back as one circle rather than a ring of
  short lines, so it can be filleted, chamfered and dimensioned. On a 40 mm
  plate with a 3 mm hole, 23 faces become 7 and the hole reports its radius as
  3.000.

  What cannot be recognised stays exactly as it was, face by face, so a partly
  round part still imports and the parts of it that were understood are usable.
  Cones and spheres are not recognised in this version, and neither is anything
  the file left too coarse to read. Blends that wrap around a corner are not
  recognised as one surface yet, and that includes the fillet around the rim of
  a hole and a rounded corner: they come back as a run of narrow cylinders whose
  radii are approximate, so do not dimension those. The true bores and bosses,
  and the fillets that run along a straight edge, are exact. When curved
  surfaces were recognised, a message after the import says how many, and how
  many faces stayed faceted, so you know which kind of model you have before you
  start editing it. An import that recognised nothing says nothing, and looks
  exactly like an import did before this build.

  **A face that meets its neighbour at the shallow angle of a tessellation facet
  now refuses Press/Pull, Offset Face and Thicken** rather than moving that one
  facet and leaving a dent in the wall. A real flat face on a mesh body is
  unaffected, including the flat top of a body whose sides are still faceted:
  its neighbours meet it at a right angle. The test is the angle, not where the
  body came from, so it also refuses on shapes you drew yourself where two flat
  faces meet at less than 25 degrees, such as a polygon of fifteen or more sides
  or a shallow ridge. The message says so in those words rather than blaming an
  import.

  **Documents imported before this build can be re-fitted with Clean Up.** The
  triangles are long gone by then, so the recovery is partial and a hole may
  come back very slightly wide; re-importing the original mesh gives the exact
  answer. Clean Up rebuilds the faces, so a saved reference to a face of that
  body may need re-picking afterwards. It only helps a body that is still
  entirely faceted: once some curved surfaces have been recognised, Clean Up
  leaves that body alone. It can also re-read a many-sided prism you drew
  yourself as a cylinder, which moves its volume by about a percent, so keep it
  for bodies that need repairing. When it does recognise curved surfaces, an
  amber marker on the feature says how many, so a body that was meant to stay
  flat is never changed in silence: delete the Clean Up to get it back.

- **Extrude can start away from the sketch plane, and its walls can taper.** A
  start offset moves the beginning of the extrude along its direction of travel,
  a target offset does the same for an up-to target, and a taper angle slopes
  the walls. All three are entered in the inspector panel after the extrude
  exists, rather than while drawing it. These shipped some builds ago and were
  never written down here, which is why nobody knew to look for them.

### Fixed

- **On some machines SindriCAD opened showing only the logo, with no menus at
  all.** Reported on Debian with a 2009 graphics card. The 3D view is built
  before the rest of the interface, so when the graphics driver could not
  provide it, everything after it stopped and the window was left showing the
  bare page behind the app.

  Instead of that, there is now a panel explaining what happened, what the
  driver reported, and two things to try, with a button that sends the details
  so the machine can be identified. The window keeps its buttons, so it can
  still be closed. SindriCAD also retries once with simpler graphics settings
  before giving up, which is enough on its own for some drivers.

  If you know your machine needs it, `SINDRICAD_FORCE_SOFTWARE_GL=1` applies the
  workaround at startup so it can go in the launcher rather than a terminal.

### Changed

- **The window title bar is gone, and its space with it.** SindriCAD was drawing
  a full menu row directly under the system's own title bar, which showed the
  same name a second time — about 65 pixels of the screen spent saying
  "SindriCAD" twice. The app now draws its own title bar: the menu row carries
  the window buttons, drags the window, and maximizes on a double-click, and all
  of that height goes to the model instead.

- **The app icon is the SindriCAD mark.** It had been the placeholder from the
  day the project was created.

### Added

- **Text on a face has a third style: Flat.** The letters sit flush with the
  surface and are told apart by filament alone, so a plate or a lid can carry a
  label without a raised or sunken edge to catch on. Nothing about the shape
  changes — the glyphs are cut into the face as their own regions, and the part
  keeps its exact silhouette and volume. Works on flat and curved faces, the
  same as emboss and engrave.

  Because flat letters are invisible without their own filament, choosing the
  style picks one for you: the first color in the palette that isn't the one the
  body already prints in. Depth and bevel disappear from the panel, since
  neither means anything to a letter with no height.

### Fixed

- **Exported models no longer come up as non-manifold in a slicer.** Two separate
  faults, both in how the mesh was written rather than in its shape.

  The file listed the same corner point several times over — once per face
  touching it — and a slicer that reads the file literally counts that as
  thousands of unjoined edges. Points that sit in the same place are now written
  once and shared, in STL and both kinds of 3MF.

  Underneath that, some triangles on a textured surface were wound the opposite
  way round from their neighbours, so the two disagreed about which side was
  outside. Every triangle is now turned to agree with the ones it touches, and
  each closed shell to face outward.

  Neither moves anything: same triangles, same volume, same size, down to the
  last digit. Exports also warn now if a mesh is still open, so it is reported
  here rather than found in the slicer.

- **A textured model exported with holes along every face edge.** Reported by a
  tester whose textured cube opened in OrcaSlicer with thousands of non-manifold
  edges. A textured face adds vertices along its own border — that is what keeps
  the pattern crisp right up to the edge — but the face on the other side still
  spanned that border in one step, so the two sides no longer met vertex for
  vertex and the slicer read the mismatch as a hole. Nothing was ever missing
  from the surface, which is why the model still looked right on screen.

  Both sides of a shared edge are now stitched to the same points, so STL, 3MF,
  GLB and the Orca project file all export closed. This applies to any textured
  face, whether its neighbour is textured or plain, and the model's shape,
  volume and colors are unchanged.

- **Colors set in SindriCAD now survive into OrcaSlicer.** Reported by a tester
  whose cube had three textured faces on three different filaments: the viewport
  showed three colors and Orca opened it in one. Nothing was broken on the way
  in — the colors were assigned, and the sidecar already published them per face
  for the viewport — but the project writer could only say "this whole object
  prints on that extruder". It had no way to name a single face.

  Faces now carry their own filament through the file, written as per-triangle
  paint the way Bambu and Orca store painting themselves. Body color still sets
  the object's filament, and a face color overrides it, so the two layer the way
  you would expect. Whole faces only, which is what keeps the file to the plain,
  well-understood form of that encoding.

- **Importing an STL on a Japanese-locale Windows machine failed with a codec
  error, and took the geometry engine with it.** Reported from a Japanese
  Windows install: an import ended in `'cp932' codec can't encode character`,
  which is not an import problem at all. The message was the stall watchdog's own
  log line failing to print — and because it failed before the watchdog could
  recycle its worker, the engine stayed wedged for the rest of the session.

  The sidecar now speaks UTF-8 regardless of the machine's language, its
  diagnostics can no longer fail in a way that skips recovery, and a slow mesh
  import reports progress from inside the long stages so it is no longer cut off
  while it is still working. Import deadlines are now sized by triangle count
  rather than guessed from file size, which was wrong by up to 1.8x on ordinary
  ASCII STL and OBJ files.

- **Text on a face started vertical on any wall.** Text ran bottom-to-top on
  every face that was not roughly horizontal, because the frame it is laid out
  in took its direction from world up. Text now reads horizontally on walls, and
  top faces are unchanged.

- **A dimension moved the wrong thing.** Reported with a 40x40 rectangle and a
  circle: dimensioning the circle 6 mm from the rectangle's edge resized the
  *rectangle* instead of moving the circle. In an under-constrained sketch the
  solver was free to spend the correction anywhere, and nothing expressed a
  preference. The entity you pick FIRST now moves, and everything you measured
  from stays put. Where that cannot be satisfied, the old behavior is used
  rather than refusing the constraint.

- **Double-clicking most features in the timeline did nothing and said nothing.**
  Reported as "editing has no effect" on a primitive cylinder. The editor was in
  fact already open — the inspector, on the right — but nothing said so, and the
  row's own tooltip promised "double-click to edit" for all thirty feature
  types, including the eight that have no editable values at all. Double-click
  now says where to edit and puts the cursor in the first field, and the rows
  that cannot be edited no longer claim they can.

- **Press/Pull up to a target could quietly produce wrong geometry.** Three
  cases, all silent: a cylindrical face shrank instead of extruding, a target
  past the far side of the body deleted it, and a tilted target produced a
  flat-topped solid that was simply incorrect. Tilted targets are now trimmed
  properly, and the two cases that cannot be meant are refused with a reason.

  Two narrower versions of the same thing are closed with them: a cut that left
  a solid as a crumb small enough for cleanup to sweep away afterwards, and a
  target so close to edge-on that reaching it would build something far larger
  than the part — which slipped through when the face was small and the body
  large.

### Added

- **Extrude up to a plane, with an offset.** Requested by a tester who made an
  offset plane, picked a face, and found no way to extrude to it. Press/Pull can
  now target a construction plane as well as a face, and either target takes an
  offset measured along the direction of travel, so "3 mm past that plane" is one
  operation.

- **Place text on a face exactly.** Text placement is now editable as two
  numbers, draggable directly on the face, and snaps to the face's middle, the
  midpoints of its sides and its corners. The offsets read across and up the
  face, so they mean the same thing on a wall as on a top face.

- **A print export that would come out single-color now says so first**, instead
  of after the slicer has already opened. It also no longer stays silent when
  the printer is unreachable, which is exactly when it used to say nothing.

### Added

- **Press/Pull now acts on whatever you click, not just a body face.** Reported
  by a field tester who wanted to press/pull a single hole in a bolt circle and
  found it impossible: the tool understood faces and nothing else, so a click on
  a sketch profile fell straight through and orbited the camera instead.

  Press/Pull is now a dispatcher. A body face is pushed or pulled along its
  normal exactly as before, a sketch profile opens Extrude on that profile, and
  an edge opens Fillet on it. The same holds for a selection made before
  reaching for the tool, so both routes agree.

  Which one a click means follows the ordinary selection rule already used
  everywhere else in the model view: an edge wins when the cursor is on the
  line, then a visible sketch profile, then the face behind it. Nothing about
  pushing a face changed.

- **Option/Alt + left-drag now orbits, for mice and trackballs with no middle
  button.** Reported on a Mac trackball. Panning was fine, because that is
  right-drag, but nothing could free-orbit: the view could only ever jump between
  the standard views on the ViewCube, which is not a way to model.

  Holding Option (Alt on Windows and Linux) makes the left button behave exactly
  like the middle one, Shift-to-pan and the sketch's lock-to-plane included, so
  there is one rule to remember rather than a second set of gestures. It is the
  same combination Blender and FreeCAD use for the same hardware.

  Left-click still selects whenever Option is not held, and the mouse map is now
  worked out from the click itself rather than tracked as you press and release
  the key, so switching away from the app mid-drag cannot leave the button stuck
  in a mode where clicking no longer selects anything.

- **Rectangle corners and edges can be constrained now, not only dimensioned.**
  Asked for by a user who found that clicking a rectangle corner with Coincident
  armed did nothing at all. Dimensioning that same corner already worked, so the
  two behaved differently for no reason visible from the outside.

  A corner is now an endpoint for Coincident, Midpoint, Symmetric and Fix, and
  each of the four sides is a line for Horizontal, Vertical, Parallel,
  Perpendicular, Collinear, Equal and Tangent. The side you get is the one under
  the cursor. Corners are also drawn as dots now, the way every other endpoint
  is, so it is possible to see where they are before clicking.

  The point under the cursor lights up yellow while a tool that takes one is
  armed, whether it is a rectangle corner, the end of a line or an arc, a
  standalone point, or the end of a spline. A point and the curve that owns it
  are often both under the cursor, and a click takes the point, so the point is
  what needs to be legible. Tools that work on whole shapes, like Trim and
  Fillet, deliberately do not light points up: a highlight there would offer
  something those tools cannot use.

  A rectangle keeps its sides square to the sketch axes, so a few combinations
  are settled before you ask: Horizontal on a side that is already horizontal is
  reported as redundant rather than applied, and Vertical on that same side is
  refused. Clicking the side at right angles to it does what you would expect.

### Fixed

- **Slots and polygons count as closed shapes again. An older file containing one
  can change shape the first time it is edited, and the section below says
  exactly how.** Reported from the field: "The slot is not recognized as a closed
  area." A slot drawn on its own offered no profile to extrude at all, and a slot
  drawn inside another profile was not shaded as a hole in it, so the shape on
  screen was not the shape that would be built. Polygons had the same fault for
  the same reason.

  Only the shading was wrong. Sketch shading listed the closed shapes by name and
  neither slot nor polygon was on that list, nor on the list of open curves that
  get chained into loops, so both fell between the two in silence. The geometry
  kernel never had the problem: it has always built a slot face, and has always
  treated a slot lying inside a profile as a hole in it.

  **Read this if you have saved a file with a slot or a polygon in a profile you
  extruded.** Because the shading was the half that was wrong, the picture on
  screen and the solid in the file have been disagreeing. Take a 40x20 rectangle
  with a 20x6 slot through it, extruded 10 deep and saved by an earlier build: on
  screen it is a plain block with no slot in it, and what actually builds is the
  slot on its own, 1482.74 mm3 of it. After this fix both halves say the same
  thing, the rectangle with the slot cut out, 6517.26 mm3.

  That correction is written into the file the next time that extrude is
  committed. Opening the file is not enough and neither is saving it: the extrude
  has to be edited, and nudging its depth counts. So a file that has looked
  settled for weeks can produce a different solid the first time it is touched.
  The new solid is the one the kernel was always going to build, now drawn
  honestly, so nothing that was ever really there is being lost. If an old model
  depended on the old result, extrude the slot as its own profile to get it back.

- **The sketch Select tool has a button and a key, and re-opening a sketch starts
  in it.** Reported from the field: "There doesn't seem to be any way to select
  elements (lines, rectangles, etc) in sketch mode, although there is a list of
  editable lengths in the right-hand sidebar."

  That was accurate. A sketch always opened with Rectangle armed, the sketch
  ribbon had no Select entry, nothing was bound to a key, and right-clicking
  while a drawing tool was active did nothing. Escape was the only way back, and
  it is the last branch of a chain that clears in-progress points first and the
  selection second, so it could take two presses, from a user who had to guess
  the key in the first place.

  Select is now the first button on the sketch ribbon, where it stays put however
  narrow the window gets, it is bound to S, and it is searchable in the command
  palette (Ctrl+K). Re-opening a sketch to edit it starts in Select rather than
  Rectangle, so a click picks the geometry instead of drawing over it. Creating a
  new sketch still arms Rectangle, and starting one with L, C, R, A or P still
  arms that tool.

- **The yellow depth arrow is a handle now: it changes the extrude only while
  you drag it.** Two reports, opposite complaints, one cause. The first, on
  creating an extrude: "I select it then select extrude, the yellow arrow is
  automatically attached to my mouse so the extrude goes wherever I move my
  mouse to." The second, on editing one: "I can change the height by typing a
  number in but I cannot grab the yellow arrow that is visible."

  Starting an extrude from a profile selected beforehand went straight to the
  depth step with the depth still tracking the cursor, so the solid grew and
  shrank on a bare mouse move, with no button ever pressed. Worse, moving across
  the sketch plane took the depth negative, and a negative depth means Cut, so
  the operation could swap between Join and Cut without a click. Re-opening a
  committed extrude had the mirror-image problem: the saved height held the
  depth so firmly that the arrow, which was drawn and pointing the right way,
  could not be moved at all.

  Both now work the same way, and the way Press/Pull's handle already did: press
  on the arrow, drag, release. Hovering changes nothing on either path. A typed
  value wins over the pointer right up until you actually drag, so typing a
  height and then clicking to commit keeps the number you typed. The arrow can
  be taken hold of anywhere on the profile when you are looking straight down
  it, which is where Finish Sketch leaves you and where the arrow points at the
  camera and has no length on screen. And an extrude now commits on the release
  of a click that did not move, so a press that misses the arrow and turns into
  a drag no longer commits the feature you were still editing. Cut versus Join
  follows the depth you actually set rather than one you passed through on the
  way to the menu.

- **A sketch that fails on a bad line, arc or spline now says which one, and
  where.** Reported by a field tester whose sketch looked like a finished closed
  profile and whose five revolves all failed: "This sketch appears to me to be a
  closed profile, but the error message says it is incomplete", and "I cannot
  rotate it about the X".

  Both symptoms were one cause. The sketch held a line whose two ends were in
  the same place. A line like that draws nothing, so there was nothing on screen
  to find, and the profile was shaded and selectable because sketch shading
  already leaves such a line out. The geometry kernel could not build it, and
  reported only `sketch failed (StdFail_NotDone)`. Every feature after it then
  reported that its sketch was missing, which is why the revolves looked broken.

  A zero-length line, an arc whose three points are in a straight line or on top
  of each other, and a spline that repeats a point are now each refused by name,
  with the coordinates of the entity at fault, so geometry that draws nothing can
  still be found and deleted. Zero-size circles and rectangles were already
  refused by name and now carry their coordinates too, which is what the
  reporter needed next: their sketch also held a 0x0 rectangle, and the old
  message did not say which of twenty entities it meant.

- **Symmetric now shows both points it is holding.** The tool takes three
  clicks, a point, another point, then the line to mirror across, and only the
  first click left a mark on screen. The middle of the gesture looked like
  nothing had happened. Clicking the same point twice by mistake also did
  nothing and said nothing; it now says which click it is waiting for.

- **Editing an extrude applies the depth you typed, even when none of its areas
  can be shown.** If every stored area was ambiguous or out of date, typing a new
  depth and pressing Enter did nothing at all: no change, no message, and the
  tool closed. The areas are kept and the new depth is applied.

- **Constraint tools no longer report a pick that worked as a pick that failed.**
  Four separate ways a working gesture could read as a broken one, all found by
  attacking the sketcher after rectangle corners became selectable.

  The first click of Tangent, Equal and Concentric said "Nothing to constrain
  there" while quietly holding the pick it had just made. It stays quiet now, and
  speaks only when a click really did find nothing.

  Equal on a line and a circle used to take both clicks and then do nothing at
  all, without a word. It now says what it needs: two lines, or two circles, a
  length and a radius not being comparable.

  Coincident on two corners of the same rectangle did nothing and said nothing.
  It is still refused, because joining them would collapse the rectangle, but it
  now says so.

  Arming a constraint on one side of a rectangle lit up all four sides. Only the
  side you picked lights up now.

- **A constraint that cannot be satisfied turns red again.** When a constraint
  could only be met by flattening a line or a rectangle, the sketch correctly
  refused to apply it, but nothing on screen said which constraint was
  responsible: no red badge, only a message. The refusal now names it, so the
  offending constraint can be found and deleted rather than hunted for.

  This affected lines as well as rectangles, and both are fixed by the same
  change.

- **An older extrude is no longer dropped when its profile sits on top of
  another.** An extrude saved before 0.1.123 records its areas as points, and if
  such a point falls inside two overlapping shapes at once, the tool cannot tell
  which one was meant. It used to report that the sketch had changed and offer to
  replace the area, on a document nobody had touched: a plate with text on it, or
  two shapes drawn exactly on top of each other, was enough.

  The area is now kept as it was saved. Picking still replaces it, and now says
  so first. The message also stops blaming the sketch when the sketch is not at
  fault, while still saying so when it genuinely has changed.

- **A rectangle can no longer be solved out of existence.**
  Found while opening the constraint work above, and present long before it. A
  constraint that could only be satisfied by flattening a rectangle to nothing
  was applied and reported as successful: the shape collapsed to zero width or
  zero height, and nothing said so. A plain line in the same contradiction was
  already caught, so this was specific to rectangles.

  There was a second and quieter version of the same thing. A constraint that
  pulled one corner past the opposite one could be satisfied by mirroring the
  rectangle, and because a rectangle is stored as a position and a size rather
  than as four separate corners, its corners were silently relabelled by that
  mirror. The constraint then meant something different from what it was drawn
  to mean, and the next edit collapsed the shape.

  Both are refused now, and the sketch is left exactly as it was rather than
  half solved. Dragging a corner of an unconstrained rectangle past the opposite
  corner still works and still follows the cursor, because nothing in that
  gesture depends on which corner is which.

- **An extrude saved before 0.1.123 no longer loses an area when its depth is
  changed.** Files from before that release record the areas of an extrude as
  points rather than as the sketch geometry bounding them. If the sketch moved
  after the extrude was made, a stored point could end up outside the area it
  named, and reopening the extrude dropped that area without a word: a two-area
  extrude came back as one, and typing a new depth wrote the loss to the file.
  One ordinary gesture, no confirmation.

  An area the tool cannot find is now kept exactly as it was, and the message
  says how many were kept and what would drop them. Changing the area set on
  purpose still works and still replaces what it says it replaces.

  This narrows the problem rather than ending it, and it is worth knowing the
  rest. A stored point that has drifted into a different area, most often into a
  hole in the profile it belongs to, still resolves to the wrong one. Nothing in
  a file that lacks the newer references can tell those two cases apart, which is
  why the references exist. Re-saving an older file records them.

- **An empty document no longer reports that the geometry engine stalled.**
  Reported from the field with a screenshot: "one operation stalled for over
  60 s, the geometry kernel was restarted" on a document with no bodies and no
  sketches, on a machine slow enough to be drawing in software.

  Nothing was stuck. The engine runs one worker, and the first job after launch
  waits behind that worker's own start-up, which loads the geometry libraries
  and takes a moment. That wait was being counted against the job's own time
  limit, so on a slow enough machine the first rebuild ran out of time before it
  had started, and restarting the engine only sent the next attempt to the back
  of the same queue. An empty document was the shape that showed it, because it
  has no features to report progress from.

  Waiting for the engine to come up is no longer counted as the job being stuck.
  A job that really does wedge is still stopped on the same limit as before.

- **Small faces can be selected again, and at a shallow angle they can be
  selected at all.** Reported from the field: a small face is nearly unclickable,
  and tilting the view takes away the last of it.

  Clicking near a face's border has always been read as clicking its EDGE, within
  a fixed 3-pixel halo. How much of a face that leaves depends entirely on how
  big the face is on screen. At a typical working distance a 3mm face is about
  11 pixels across, so a 3px halo inside each of its four borders eats four
  fifths of it — and tilting to 60 degrees squashes it to 11 x 5 px, where the
  halos meet in the middle and not one pixel of it is a face any more.

  The halo is now a fifth of the face rather than a fixed number of pixels, and
  it is still capped at 3px, so anything comfortably clickable today picks
  exactly as it does today. The two faces above go from a fifth clickable to a
  third, and from nothing at all to about half.

  There is a floor of 0.75px as well, because scaling the halo all the way down
  would leave a very small face's bounding edges unselectable, which is the same
  complaint from the other side.

- **"Check for Updates" on a `.deb` or `.rpm` install now points at the
  downloads, instead of at a package manager that has nothing to offer.** It used
  to say the install updates through your package manager. There is no apt or dnf
  repository, so that was advice with nowhere to go: those packages are release
  assets, and the only way forward is to install a newer one.

  It now says so, and offers a button that opens the releases page — and says
  where the page is if no browser opens, rather than looking like it worked. One
  reporter on a package install stayed on 0.1.111 for a week, hitting three bugs
  that had already been fixed in 0.1.117. He would still have had to go and ask:
  this is what **Help > Check for Updates** answers, and the quiet check at
  startup stays quiet. The AppImage is unaffected and still updates itself in
  place.
- **Extruding the wall of a shape with a hole in it no longer extrudes the
  hole.** Reported from the field: "two rectangles like a shell cross-section,
  extrude the shell wall, and the result is never the shell but the inside loop
  extrusion." Picking the wall gave a solid block the size of the hole.

  The area was remembered by the shapes that formed it, but only the outer one,
  so rebuilding it produced a solid face whose middle is inside the hole. The
  hole's own shapes are now remembered too and cut back out, which leaves exactly
  the material that was picked.

  **This changes what already-saved documents build.** A holed area saved by any
  build from 0.1.123 on carries the outer shape only, and those documents have
  been extruding the hole all along, with nothing moved. They now extrude the
  wall, so a document that was quietly wrong comes back right on the first
  rebuild after updating. Nothing needs re-picking.

  **Reopening the extrude is fixed too.** The edit tool used to find the area by
  the point that was clicked when the feature was made, so a holed area whose
  sketch had since moved reopened on the hole rather than the wall. Committing
  that edit, even just a new depth, wrote the hole back as the stored area, and
  from then on the feature really did extrude the hole. There was no confirmation
  step: it looked like an ordinary depth change.

  The edit tool now finds the area by the shapes that formed it rather than by the
  point that was clicked, and re-records the point from wherever that area is now.
  So a holed area that has moved reopens on the wall, and the edit repairs the
  stale point rather than acting on it. This covers every way of reopening the
  feature, because they are all the same tool: double-clicking it in the timeline,
  Edit on its right-click menu there, and Edit Extrude on the right-click menu of a
  face in the viewport.

  When the shapes an area was formed from are gone from the sketch, the tool no
  longer guesses from the stale point. It leaves that area unpicked, says how many
  areas are affected, and **keeps them exactly as the document has them** when the
  edit is committed, so an area the tool cannot find is not deleted by a change of
  depth. The same holds when the shapes name several areas at once and the stored
  point is inside none of them: that reference is kept untouched instead of being
  attached to whichever piece came first. The one thing that does drop these areas
  is holding Ctrl, Shift or Cmd and clicking to change which areas the feature
  uses, since that is the user stating the set by hand, and the banner says so at
  the moment it happens. If none of the areas can be found the tool asks for a
  fresh pick, and what gets picked replaces the lot.

  **Reopening an extrude can no longer pick up an area from a different sketch.**
  A second sketch drawn on the same plane as the one a feature was built from used
  to be selected alongside it on reopening, because areas were matched by position:
  its area was written into the feature on commit, and the feature could even be
  re-pointed at that other sketch. A shell wall of 18,000 mm³ became 50,000 mm³
  that way, or 800,000 mm³ when the other sketch came first in the timeline, on
  nothing more than reopening and changing the depth. An edit now uses only areas
  from the sketch the feature names, and clicking an area from another sketch says
  so rather than taking it. Creating a new extrude is not covered by this: areas
  are still matched by position there, so a click on one sketch can still take in
  an area of another sketch lying on the same plane.

  One case is untouched, and it is the oldest documents. An extrude saved before
  the shapes were recorded at all, in any build before 0.1.123, has nothing to
  match on, so reopening it still resolves its areas by their stored points
  alone. If such a sketch has moved, one of those points can now land outside
  the area it named, and committing writes back only the areas that were found:
  a two-area extrude can come back as one, on nothing but a depth change. That
  is not new and this release does not change it, but nothing warns about it
  either, so it is worth knowing before reopening an old file. Saving the
  document once with this build records the shapes and takes it off this path.

  Two things this does not claim. The edit tool and the builder still resolve a
  reference by different rules, so they can still reach different answers: the
  builder accepts a reference whose named shapes no longer bound the area on their
  own, and it falls back to the stored point in cases where the edit tool refuses.
  Where they disagree, committing an edit writes the edit tool's answer, so a
  feature can still move to a neighbouring piece of a profile. And when the shapes
  genuinely cannot tell two areas apart, for example the two halves of a square cut
  by a line, the stored point still decides between them, so a sketch moved far
  enough can still reopen on the neighbouring half. That is the old behaviour,
  unchanged, and it is now fenced in: the point only ever chooses among areas the
  shapes already allow, which is why it can no longer land in a hole.

  A holed area saved by any build from 0.1.123 until this one records its outer
  shape but not the hole's, so if that sketch has since been moved the build still
  falls back to the stored point and can still produce the hole. Reopening the
  extrude now shows the wall correctly; commit once and the hole's shapes are
  recorded, after which the build agrees. That commit changes what such a document
  builds: a 32,000 mm³ block that was the hole becomes the 18,000 mm³ wall that was
  picked. That is the repair, and it is why a bare depth change can make the solid
  smaller.

  Loft profiles are not covered. They are stored as points with no shapes
  recorded at all, so there is nothing yet for either half to re-anchor to.
- **Text on a curved face is no longer refused when it fits.** Reported from the
  field: embossing "SindriCAD" around a 25 mm cylinder was rejected with "the
  text runs off this face (one letter only 99% on it)", which is its own
  contradiction, and the advice it gave could not help. The text was correct all
  along.

  The check that guards against a letter being silently sheared off measures how
  much of each glyph lands on the face. That measurement carries a small error,
  and how large it is depends on the typeface: a heavy weight reads about one and
  a half percent low while fitting perfectly. The limit had been set from a single
  sample in one font, close enough to a perfect score that ordinary error crossed
  it, so correct documents were turned away.

  The limit is now set from a spread of measurements instead. Text that genuinely
  hangs off a face reads around a third of a glyph, so the gap between the two is
  wide and nothing about the protection is weaker: text running off the edge is
  still refused, and still refused for the same reason.

  Two details worth knowing if this ever bit you. The error suggested making the
  text smaller, and that could never have worked, because the reading does not
  change with size: the same document was refused identically from 1.5 mm up to
  10 mm. And a letter clipped by only a few percent is still not detectable this
  way, because a clip that small cannot be told apart from the measurement error
  itself.

- **Textured surfaces no longer export broken geometry, and build twice as
  fast.** Two faults, both in the mesh a texture produces.

  The mesh contained triangles with no area at all: 458 on a 110mm hexagon-
  textured plate, 220 on ribs. They were invisible on screen, but each one made
  the mesh **non-manifold**, which is the kind of defect a slicer is entitled to
  refuse. A further 9,906 triangles on the same plate were not quite flat, and
  1,450 of those collapsed to nothing anyway once written into an STL or 3MF,
  because those formats store less precision than SindriCAD works in. Both
  sources are gone: the mesh now measures zero degenerate triangles across every
  pattern, sharpness and angle.

  **This changes the exported mesh for any document with a texture**, which is
  the point, and it means the first rebuild after updating is a slow one for
  those documents while the texture cache refills.

  The same work made large textures much faster. Repairing the pattern across a
  crease was measuring the surface one candidate at a time, which on that plate
  meant 181,224 separate measurements and 96% of the whole build. It now measures
  a whole pass at once: **10.2 seconds down to 4.2 seconds** on the same plate,
  with the same result.

- **Edges on the far side of a model no longer steal clicks from the face in
  front of them.** Selecting a small face was unreliable, and it got worse the
  more the view was tilted: an edge you could not see, on the back of the body,
  could still take the click. It was never drawn where it was winning, so there
  was nothing on screen to explain why the click missed.

  Edges hidden behind the surface are now ignored when selecting, which is
  exactly how they already behave when drawn. Edges you can see are unaffected,
  including the ones lying on the face they bound.

- **"Open in Orca" now finds OrcaSlicer when it is installed as a Flatpak.**
  Reported on Fedora 44. There were two reasons it found nothing, and the second
  one mattered more: only the system-wide Flatpak location was checked, and
  Fedora's Software app installs per-user by default; and the app id being looked
  for was OrcaSlicer's old one, retired before 2.3.2, so an Orca installed today
  was missed in both locations. All four combinations are checked now, and a
  Flatpak found this way also has its presets read from the right place, so the
  handoff opens on your own printer instead of on nothing.

  If Orca still is not found, the message now names the settings file you can put
  a path in, rather than quoting one specific AppImage you have probably never
  heard of.

## 0.1.128 (2026-08-12)

### Changed

- **Properties measures the model, not its picture.** Volume, area and centre of
  mass were read off the on-screen triangles, which under-report anything curved:
  a sphere by about 1.4%, a cylinder by about 1%. The figures still appear
  instantly, then settle to the exact answer from the geometry kernel. Flat parts
  never differed; curved ones were quietly wrong every time.
- **A body that is not closed no longer reports a volume of zero.** An imported
  part whose surfaces do not seal into a solid has no volume to measure, but the
  Properties figures showed `0` for it — and a centre of mass at the origin, which
  on one real part sat 36 mm outside the part itself. Such a body now says it
  could not be measured, and why, instead of showing numbers that look real.
  A part with no measurable extent no longer drags the model's overall size to a
  nonsense value either.

- **Shell, Draft, Offset face and Texture no longer grab a rounded face you did
  not pick.** Picking a flat face records it by its direction, and that test was
  being applied to curved faces too, where a single direction does not mean
  anything. A cylinder lying on its side reports "up" at one point on its
  barrel, so selecting the flat top of a bracket with a horizontal boss quietly
  selected both boss barrels as well. On a real machined part in the test
  corpus, asking for the upward faces returned two flat faces and a 587 mm²
  cylinder, and handing that to Shell failed with nothing more than "offset
  Error".

  **This changes what some existing documents select.** The direction test now
  only applies to flat faces. Almost every model is unaffected. But if a feature
  in an older document was reaching a rounded face this way, that face is no
  longer included, so the feature either starts working (it was probably failing
  before) or reports "no face found" and asks you to pick again. In that case
  you will need to delete and redo the feature. Selecting a curved face by
  clicking it still works as it always did.

  Two things that used to happen quietly now speak up. A Shell whose opening no
  longer resolves refuses, instead of returning a sealed solid that exports and
  prints with no hint anything was lost. And a texture whose face has been
  consumed by a later feature reports that it was dropped, instead of leaving a
  smooth surface you would only find after slicing.

  **The first time you open each saved document after this update it will
  rebuild from scratch.** That is a one-off and has nothing to do with the
  document.

- **Texture cells no longer break up around embossed text, or against any
  edge.** Two separate faults, both in the band where the pattern is stitched to
  the edge of a face. Text sitting on a textured face puts one such edge around
  every letter, which is where it showed: a ring of shattered, half-melted cells
  hugging the lettering while the rest of the pattern was clean.

  **This changes how existing documents look.** Any texture left at the default
  Edge blend of 0 now meets the edge of its face cleanly instead of sagging into
  it, so a model you saved before this build will rebuild slightly differently
  around every textured boundary. That is the fix working, but it is a visible
  change to work you have already done, so it is worth knowing before you open
  an old file.

  The pattern now runs at full height right up to the boundary, with a vertical
  wall closing the step, so a partial cell looks like a cell that has simply been
  cut rather than one that has been dragged down into the surface. And the
  honeycomb pattern now places its own corner points where its creases meet an
  edge, so the cells beside a letter follow the pattern instead of being
  triangulated across it. Measured on a real document: cells that fail to follow
  the pattern fell from 35% of the band to 1.7%, and the worst deviation nearly
  halved. Small enclosed shapes — the middle of an "A" or a "D" — carry the
  pattern properly now instead of coming out as noise.

  Textures still meet neighbouring untextured faces exactly, so nothing leaks and
  exports stay watertight. Big textured faces take a little longer to build than
  before, which is the repair pass now having real work to do.

  If you preferred the old softened edge, the Edge blend setting under Advanced
  still does it — it now means what it says, rather than 0 producing a hard step
  the pattern could not absorb.

### Added

- **Text on a face.** Click any face of a body, type, and the text is embossed
  (raised) or engraved (cut) straight into it — no sketch step. Pick the font,
  size, depth, alignment and angle, with bold and italic and optional word
  wrapping, and edit any of it later from the timeline.

  Curved faces work too: text wraps onto cylinders, cones and spheres, not just
  flat faces.

  Letters can be given a bevelled edge — rounded, chamfered or sloped-wall —
  sized in millimetres rather than degrees, so changing the depth never changes
  how the bevel looks. Not every font can bevel every letter at every size, and
  where one can't, SindriCAD says so and leaves the text alone rather than
  quietly shipping a word with three rounded letters and two sharp ones.

  The text lands where you click, and it stays put: the reference is stored as a
  queryable face selector, so upstream edits that renumber the model don't move
  it. If an edit actually moves the face out from under the text, the feature
  says so and offers a re-pick instead of quietly leaving the letters floating
  in mid-air. And if the text runs off the edge of the face it tells you, rather
  than silently shearing off the letters that didn't fit.

  Engraving deeper than the material is allowed and cuts clean through, which is
  how you get stencil lettering. What it refuses is a cut that would break the
  body into loose pieces.

- **Model size is no longer a hard limit on what you can open.** Until now the
  finished geometry had to reach the 3D view as one piece, and there was a
  ceiling on how big that piece could be — about 128 MB. The 356 MB reference
  assembly came in at 95% of it, so a model only a few per cent larger simply
  refused to open, with a message telling you to hide some bodies in a document
  you could not open in the first place.

  The geometry is now sent in pieces and put back together as it arrives, so
  there is no ceiling to hit. Nothing about the models you already have changes —
  the same geometry, drawn the same way — but a document that used to be turned
  away now opens. A single body that is enormous on its own is still refused,
  and that message now tells you which body it is.

- **A large assembly now appears piece by piece instead of all at once.** The
  last stretch of opening a big model used to be one long pause with the
  previous document still on screen. Parts now fill in as they arrive, and the
  view frames the finished model before the first one lands, so the camera
  settles once and stays put while the rest appears. Measured on a 3,000-part
  assembly: it fills in over eight steps rather than arriving in a single jump.
  Picking and tools stay off until it has finished loading, which is when a
  selection would have survived anyway.

- **A very large assembly now opens instead of killing the app.** Importing the
  file worked, but on a 356 MB assembly of about 3,000 parts the app then died
  partway through drawing it, with no message. Two separate causes, both fixed.

  The finished geometry was too big to hand to the 3D view in one piece. Most of
  that turned out to be the model's edge lines, which were being sent as text;
  they are now sent in a compact binary form, about a quarter of the size and
  visually identical. On top of that, a document with more than about a thousand
  parts is now drawn at a slightly coarser level of detail, and above roughly two
  thousand parts coarser again. Curved surfaces on those very large assemblies
  are therefore a little less smooth than on an ordinary document, which is the
  trade that lets them open at all. Documents below that size are drawn exactly
  as before.

  The second cause was the step that works out how big the model is, so the view
  knows where to point the camera. On an assembly this size that single
  calculation took over a minute and a half, long enough that the geometry engine
  was assumed to have hung and was restarted, every time. It now measures the
  model already prepared for drawing, which takes no measurable time at all.

  If a model is still too large to display, SindriCAD now says so and names the
  size, rather than closing the connection to the geometry engine and leaving the
  app looking like it crashed.

- **Large STEP assemblies import.** A STEP file over 256 MB was refused outright,
  which ruled out most real assemblies exported from a full CAD system. STEP,
  STP and BREP files can now be up to 1 GB. Mesh formats keep the old limit on
  purpose: an STL of the same size is a far larger triangle count and a much
  heavier document, so the number that is safe for one is not safe for the other.

  Two things came with it. Before an import starts, SindriCAD works out roughly
  how much memory the file will need and checks that against what your machine
  actually has free. If it will not fit, you get a sentence saying how much is
  needed and how much is available, instead of the app being killed partway
  through and reporting that the geometry engine crashed. And once a large
  assembly is in, SindriCAD tells you what to expect from it rather than letting
  you discover it: above about a thousand bodies the 3D view starts to lag when
  you orbit, and above three thousand it is slow. Everything else, including
  modelling, export and printing, is unaffected at any of those sizes.

- **Exports show that they are running, and can be stopped.** Exporting replays
  your whole feature history, so on a large document it takes as long as an
  import does. Until now it did that with nothing on screen to say so and no way
  to stop it. Both the model export and the print-project export now show
  progress and have a working Stop button.

- **Exporting a STEP assembly keeps its structure.** Opening an assembly kept its
  tree, names and colours; exporting one then flattened all three, so a file you
  could open was a file you could not ship. A STEP export now carries the
  assembly hierarchy, the per-part names, the colours the original file
  carried, and the position of every part, including repeated subassemblies that
  appear in several places. Re-importing your own export gives you back what you
  started with: same parts, same names, same colours, same positions, same face
  count.

  Parts that contain no solid survive the round trip too. They used to vanish on
  the way in; now they make it all the way back out.

  Documents you modelled yourself also carry their body names into the exported
  file, so a part arrives called "Base Plate" rather than "Solid".

  Still not there: 3MF and glTF exports do not yet carry the tree, only STEP
  does, and a subassembly still cannot be renamed.

- **Imported STEP assemblies keep their structure.** A STEP file that contains an
  assembly is no longer flattened into a pile of bodies called Body1, Body2,
  Body3. The Browser now shows the tree the CAD system wrote: subassemblies as
  collapsible groups, parts under them with the names from the file, and each
  part still individually selectable. A product holding several solids, the
  common "M3 Nut (x20)" pattern, stays one named group whose pieces can be picked
  apart. Assembly groups start collapsed, and the eye on a group shows or hides
  everything inside it in one step.

  Two things came out of this that are worth naming. Parts that a file describes
  but that contain no solid used to be dropped without a word; they are kept now,
  so nothing in a file silently fails to arrive. And importing a large assembly
  got substantially faster as a side effect of the rework: on a 356 MB test
  assembly the import went from about 190 seconds to about 99.

  Two limits to be aware of. Subassembly names come from the file and cannot be
  renamed in the Browser, though individual bodies still can. And part colours
  from the file are recorded but not shown on screen, because colour in SindriCAD
  means which filament prints a body.

### Changed

- **A very large assembly opens about 40% faster.** Opening the 356 MB,
  3,000-part reference assembly for the first time went from roughly five
  minutes to under three, measured end to end on the same machine. Two things
  accounted for nearly all of it. Extracting the model's edge lines was spending
  almost all of its time on bookkeeping rather than on geometry, and is now
  about eleven times faster. And every surface in the model was being measured
  twice on every open, once to track which feature created it and once to draw
  it; the second measurement now reuses the first. What ends up on screen is
  unchanged: the same parts, the same edges, the same level of detail, down to
  the last point.

  Importing the STEP file itself is not part of that saving and is unchanged.
  That stage is almost entirely inside the geometry kernel, and every setting
  that could shorten it either made no difference or quietly dropped parts of
  the model, which is not a trade worth making. It is also paid only once per
  file: reopening a document you have already imported does not repeat it.

- **Progress while a large model is prepared for drawing now means something.**
  After the feature history finishes rebuilding there is a further stage that
  prepares every part for display, which on a large assembly runs for over two
  minutes. That entire stage showed the word "meshing" with the bar sitting at
  zero and offered no way to stop it. It now counts the parts as it works
  through them, and a Stop button appears for any rebuild long enough to want
  one.

- **Hiding and showing bodies is instant on a large assembly.** Clicking the eye
  next to a body rebuilt the whole 3D scene, which on a 3,000-part assembly
  locked the window up for about two thirds of a second every time. Hiding parts
  is the normal way to work with an assembly that size. Toggling visibility
  changes no geometry, so nothing is rebuilt for it now.

- **Importing an STL or 3MF is faster.** The same bookkeeping problem behind the
  edge-line saving above was also sitting in the mesh import path. A prismatic
  part imports between 1.3 and 6 times faster depending on its size, and the
  resulting model is identical.

- **The geometry cache no longer grows without limit.** SindriCAD keeps prepared
  geometry on disk so that a document you have opened before opens quickly.
  Nothing ever removed the older parts of it, so on a machine used for large
  assemblies it could reach several gigabytes and carry on from there. The cache
  is now given a size budget worked out from the free space on the drive it sits
  on, between 512 MB and 8 GB, and the least recently used entries are dropped
  once that is exceeded. What goes first is whatever is cheapest to recreate, so
  a dropped entry costs a moment of extra work rather than a full rebuild. Saved
  documents are never touched by this. Setting `SINDRI_CACHE_MAX_GB` overrides
  the budget for anyone who wants a specific size.

- **A saved `.sindri` file is now a container, and is much smaller.** Geometry
  used to be written into the document as text, which made files far bigger than
  the geometry in them and meant a part used twice was stored twice. A `.sindri`
  is now an archive holding the document and its geometry separately, with each
  distinct piece of geometry stored once. On the test documents the saved file is
  about a sixth of its former size.

  **Files you already have still open**, and are quietly upgraded to the new
  layout when you save them. The one thing to know before you update: a file
  saved by this build **cannot be opened by an older build of SindriCAD**. If you
  need to move a document back to an older version, keep a copy before saving it
  here.

- **"Each body separately" writes a folder.** Choosing to export each body to its
  own file used to scatter the files next to the name you picked, so choosing
  `parts.step` produced `parts-Body1.step`, `parts-Body2.step` and so on. The
  file the save dialog asked you to confirm overwriting was never actually
  written, which meant it was the only one that could not be overwritten: the
  files that were written replaced any existing ones of the same name without
  asking. The export now creates a folder named after your chosen file and puts
  the parts inside it, and if a folder of that name already exists it stops and
  says so rather than writing over what is in it.

  Body names that a filesystem cannot take are handled properly now too: very
  long names in non-Latin scripts are trimmed to fit, and names that Windows
  reserves, such as a body called "Con" or "Aux", no longer produce an
  unexplained failure on that platform.

- **STL and 3MF exports use one quality setting.** Untextured models took a
  different route out of SindriCAD from textured ones and were tessellated at a
  different setting. Both now use the same export quality. For most shapes the
  result is identical; for a strongly curved one, such as a torus, the exported
  mesh has roughly half as many triangles. The largest deviation from the true
  surface is 0.02 mm either way, which is far below what any printer can
  resolve, so this shows up as a smaller file rather than a visibly coarser part.

### Fixed

- **Sketch constraints, dimensions and point dragging work again.** In every
  installed build, the constraint solver never started. Constraint tools did
  nothing, a typed dimension was applied once rather than staying live, and an
  unconstrained point or line could not be dragged at all. The app blamed your
  webview and told you to update it. That was wrong, and I am sorry: the fault
  was SindriCAD's own security policy blocking the code the solver needs to
  start. Nothing on your machine ever needed changing, and at least one person
  reinstalled the Microsoft Edge WebView2 runtime for nothing.

  This only ever affected installed builds and never a development run, which is
  why it lasted as long as it did.

- **Zooming no longer throws the view somewhere else.** The wheel dived the
  camera straight down the middle of the screen instead of moving toward
  whatever the pointer was over, so the thing you were aiming at drifted
  outward, left the viewport after a few notches, and the view filled with
  unrelated geometry. The point under the cursor now stays under the cursor.

- **STL files saved in the text format import.** ASCII STL could not be read at
  all, and the progress bar stopped at 44% on the way to failing. Both are
  fixed, and the bar now moves through the whole import instead of parking at
  44% whatever happens.

- **Taking the last area off an extrude no longer discards it.** Ctrl-clicking
  areas off an extrude in progress until none were left kept the depth box on
  screen, and pressing Enter there quietly threw the whole extrude away. That
  step also never mentioned that Ctrl-click adds and removes areas, so the other
  closed shapes in a sketch looked as though they simply could not be chosen.

- **The Linux AppImage installs with desktop integration tools again.** Its icon
  was a link pointing into a directory on the machine that built it, so it
  resolved nowhere else and AppImage managers refused to install it.

- **Moving a sketched shape no longer moves the extrude onto something else.**
  Extrude a circle sitting inside a rectangle, go back to the sketch and drag
  that circle somewhere else, and the extrude jumped to the rectangle: you came
  back to a block with a hole in it instead of the peg you made. The selected
  area was remembered as a point in space, and the point stayed behind when the
  circle moved, landing inside whatever profile then covered it. An extrude now
  also remembers which sketch shapes formed the area, so it follows them.

  Where the shapes cannot identify one area on their own — the two halves of a
  square split by a line, for instance — it still uses the point, because a
  confidently wrong area is worse than the old behaviour. Extrudes made before
  this build keep working exactly as they did; the new reference is recorded the
  next time the extrude is created or edited.

  Reopening such an extrude to edit it can still highlight the old area even
  though the model is now correct. That half is not fixed yet.

- **An extrude covering several areas can be edited down to fewer.** Reopening an
  extrude offered "Ctrl-click areas to add/remove" and then committed the extrude
  on the very first Ctrl-click, so an extrude made across two profiles could not
  be reduced to one — the only way out was to delete it and start again.
  Ctrl-click, Shift-click and Cmd-click now change the area set; a plain click
  still commits. Removing the last area returns to picking rather than leaving a
  preview of nothing on screen.

- **The keyboard works again.** A change in the previous build added a trail of
  breadcrumbs to the status line so that a bug report would carry the message
  that prompted it. The state that trail keeps was declared near the bottom of
  the startup file, but the status line is written to near the top, before the
  app has reached the sidecar — and the very first thing it writes, "connecting
  to sidecar…", is exactly what tripped over it. Startup stopped there every
  time, part-way through wiring the app up, so everything set up after that
  point was never set up at all.

  In practice that meant the keyboard: every shortcut, from Escape and the
  single-key tool keys to Ctrl+N, Ctrl+O, Ctrl+S and Ctrl+E. The sketch palette
  stopped following the tool you were using, and the toolbar stopped switching
  to its sketch row when you entered a sketch. An unexplained "Something went
  wrong — check console" appeared alongside it. The menus and the toolbar
  buttons kept working, which is why it looked like a handful of unrelated
  faults rather than one.

- **No more "Something went wrong" for something that did not go wrong.** Opening
  the app and touching nothing could raise a string of error toasts saying
  something had broken and to check the console. Behind each one was a
  ResizeObserver notification: a routine browser signal that a resize spilled
  into the next frame, emitted by anything that resizes a 3D view, and harmless.
  The catch-all that turns unexpected errors into a toast now ignores it, and so
  does the bug-report trail, where a run of them was pushing out the entries that
  actually explain a problem.

- **A Linux user is no longer told to update Microsoft Edge.** When the webview
  refuses to compile the constraint solver, the message named Microsoft Edge
  WebView2, because the first machine this ever happened on ran Windows. On Linux
  it now names WebKitGTK, and on macOS the system webview. Sketching still works
  without constraints in every case, and the message still says so.

- **Bug reports now carry enough to diagnose a stall.** When an operation stalls
  and the geometry engine is restarted, that is now written to the log; it used
  to happen silently, so a report filed about a stall could arrive with a log
  holding nothing but the engine starting up. The warning banner is recorded in
  the report trail too, and reports now include the OS build and webview version,
  which is what decides whether a machine can run the constraint solver at all.

- **The Linux .deb now says which system libraries it needs.** It declared
  WebKitGTK and GTK but nothing about the C library, so on a distribution too old
  to run SindriCAD at all the package installed happily and the app then died at
  launch with a `GLIBC_2.34 not found` message that pointed at nothing useful.
  The package now requires glibc 2.34 or newer, which is the same bar the
  requirements table has always described, so apt refuses up front and says why.
  Nothing changes on a supported distribution: Ubuntu 22.04 and newer, Debian 12
  and newer already satisfy it.

- **Shell now asks for the wall thickness instead of choosing it for you.**
  Picking a face to open committed the shell immediately with a 2 mm wall, and
  nothing on screen ever said so — the only way to find the number, let alone
  change it, was to select the feature afterwards and look in the inspector.
  Shell now shows the same thickness box every other tool that takes a value
  uses, seeded at 2 mm so pressing Enter straight away does what it always did.
  Type a value, or press Escape to back out without creating anything.

- **A few refused connections no longer wedge the geometry engine for good.**
  Every connection the sidecar rejected leaked one slot of its concurrent
  connection limit, because the cleanup that releases the slot sat below a line
  that raised on the reject path and never ran. Eight rejects and the sidecar
  turned away everything that followed, the real app included, with "geometry
  engine connection lost" until it was restarted. Nothing an ordinary session
  does reaches this, since the app holds one connection and presents a valid
  token; it took a stale token retrying to burn through the limit. Rejected
  connections now release their slot.

- **An empty document now shows the grid and the origin instead of nothing.**
  With no geometry to frame, the view was pointed away from the scene entirely,
  so a new document looked like a black window with no way to tell what had
  gone wrong. It now settles on a hand-sized view of the origin, which puts the
  ground grid at a legible scale. This was never visible while SindriCAD opened
  on a built-in example part, and appeared as soon as it started empty.

- **Choosing a sketch plane from the Browser no longer disables every tool.**
  Answering "select a plane" by clicking the plane in the Browser tree, rather
  than in the 3D view, left the plane picker running underneath. From then on
  every tool that first checks whether another tool is busy, extrude, fillet,
  shell, press/pull, measure and section among them, did nothing at all when
  clicked, gave no message explaining why, and stayed that way until SindriCAD
  was restarted.

- **The Units dropdown is no longer white with grey text on the dark title
  bar.** Native controls, a dropdown and its popup list among them, are drawn
  by the browser engine rather than by SindriCAD, and they default to the light
  palette however dark the page around them is. The dropdowns are now told to
  use the dark palette, so the closed control, its list and its scrollbars all
  match the rest of the window.

- **The panels no longer paint over the timeline.** In a short window the
  browser, the 3D view and the inspector stretched to the height of whichever
  panel had the most content in it, ran past the bottom of the window, and
  covered the timeline underneath, hiding the buttons in the bottom-left corner
  with nothing to indicate they were still there. The panels are now bounded by
  the space they are given rather than by what is inside them.

- **Leaving a sketch clears its prompt.** The hint line kept telling you to
  click two corners and type a width long after the sketch had closed and the
  toolbar had switched back to solid tools, so the app was asking for something
  it had stopped listening for.

- **Starting a new document, or opening one, no longer leaves the old model on
  screen.** If a rebuild was still running, "New" emptied the document but left
  the previous model in the 3D view, said nothing about it, and hiding the body
  did not remove it, because there was no longer a body in the document to hide.
  On a large assembly the rebuild can run for minutes, and for all of that time
  the app looked broken. Replacing the document now clears the view and stops
  the build that belonged to the old one, so the new document appears straight
  away.

- **SindriCAD opens on an empty canvas.** It used to start by loading a built-in
  example part, so every launch began by building geometry you had not asked
  for, and "New" was the first thing most people pressed. Anything you were
  working on when SindriCAD last closed is still restored as before.


- **Exporting a large assembly now produces a file.** On an assembly of about
  3,000 parts, exporting to STEP wrote nothing at all. The export was working
  fine: it simply takes about a minute to write a file that size, and the
  watchdog that looks for a wedged geometry engine gives up after one minute. So
  the export was killed seconds before it finished, you were told the geometry
  engine had been restarted, and the file you asked for was never created.
  Export now gets a time budget scaled to the size of the document, the way
  import already did. The same assembly exports in about 48 seconds and writes a
  984 MB file.

- **Importing an OBJ file works.** OBJ was listed in both the Open and Import
  file pickers and failed every single time with a raw developer error, because
  the reader underneath only ever accepted STL and 3MF. OBJ files now import
  properly, including ones whose faces are quads or larger polygons.

- **A dense mesh no longer crashes the geometry engine.** Importing a detailed
  scanned or organic STL of around 150,000 triangles killed the geometry engine
  outright after about half a minute. Just below that size it did not crash, but
  it worked for two minutes before reporting that the model was not something
  SindriCAD can edit. Both cases are answered immediately now: the shape of the
  mesh is checked first, and a curved or organic surface that cannot become an
  editable model is refused in well under a second. Meshes that did import
  before are unaffected, including detailed prismatic parts with many holes.

- **A very large assembly now opens every time, and reopens in seconds.** The
  previous build could open a 356 MB assembly of about 3,000 parts, but only
  around two attempts in five. The others failed silently: the model never
  appeared, nothing was written to the log, and the app sat showing the previous
  document with no error to go on.

  The cause was the step that restores a previous build from the on-disk cache.
  On a document that size it took over two minutes, and it ran without reporting
  any progress, so the watchdog that looks for a stuck geometry engine assumed
  the worst and restarted it. That happened before the rebuild had printed
  anything at all, which is why there was never a message to find. The restore
  now reports progress as it works, and the identity check it spent almost all
  of that time on has been replaced with a far cheaper one, so the same step
  finishes in about two seconds.

  Reopening a document of that size went from roughly 48 seconds to under 11.
  Most of the rest of that saving is in the drawing data: on a large assembly it
  is now kept on disk between sessions, where before nearly all of it was thrown
  away and rebuilt from scratch on every open. Opening such a file for the first
  time is unchanged, and still takes a few minutes.

  Two other operations could fail the same silent way on an assembly of this
  size, checking for clashes and running a cut or join against thousands of
  bodies. Both now report progress instead of being mistaken for a hang.
- **The group names under the toolbar are no longer cut in half.** CREATE,
  MODIFY, CONSTRUCT and INSPECT were sitting in a toolbar of fixed height with
  slightly more content than would fit, so the bottom of the lettering was
  simply clipped. How much you lost depended on the font your system draws with,
  which is why it showed up on macOS and on Linux and was easy to miss
  elsewhere. Measured here at 7 pixels of a 13 pixel caption, so a little over
  half. The toolbar now takes the height its contents actually need, on every
  platform and at any window size, and still scrolls sideways when the window is
  too narrow for every tool. Reported from macOS and, separately, as
  [#10](https://github.com/MakerViking/sindricad/issues/10).

- **A circle diameter now takes a typed value even where the constraint solver
  will not start.** On a machine whose WebView2 refuses to run the sketch
  solver, typing a new diameter on a circle did nothing at all: no change, no
  message. Rectangles kept working, which made it look like a problem with
  circles specifically, and that is how it was reported. The cause is that a
  circle's diameter and a line's length are the only two dimensions applied by
  the solver rather than written straight to the shape, so they were the only
  two that vanished when it was missing.

  Both are now applied to the shape directly when there is no solver, and
  SindriCAD says once that it has done so. The dimension is still recorded, so
  it drives the geometry properly as soon as the solver is available, and a
  sketch made this way is no different from one made on a working machine.

  If you see the message about the solver not starting, updating the Microsoft
  Edge WebView2 Runtime is still the real fix: without it, dimensions do not
  hold when other geometry moves.

- **A long export is no longer cut off partway.** Exporting, checking for
  clashes, and projecting geometry each had two minutes to finish, whatever the
  document. A large assembly can legitimately need longer, and the failure fed
  itself: giving up restarted the geometry engine, which discarded the cached
  work, so every retry started from cold and hit the same wall. These now run
  for as long as they are making progress, and are only stopped if the geometry
  engine genuinely gets stuck, which is now noticed in one minute rather than two.

- **Running out of memory says so.** A file too large for the machine's memory
  ended with the operating system killing the geometry engine, which SindriCAD
  could only report as "the geometry kernel crashed". That sent people looking
  for a fault in their model when there was none. The cause is named now, before
  the work starts.

- **Stopping an export is no longer reported as a failure.** Pressing Stop
  produced an error dialog reading "Export failed: cancelled", which is your own
  action handed back to you as a problem. It now just stops.
- **The geometry engine starts on Windows machines whose font folder holds a file
  it cannot read.** Starting SindriCAD could fail outright with "the geometry
  engine could not start on this computer", and the message blamed your
  installation, which was wrong and left nothing to act on. The real cause was
  one file in `C:\Windows\Fonts`. The geometry library scans that folder the
  moment it loads, and a single font it cannot parse took the whole engine down
  with it: either a font collection saved under a plain `.ttf` name, or an old
  bitmap font that is not really a font file at all. Both are ordinary things to
  have on a Windows install, and neither has anything to do with your model. The
  scan now skips a file it cannot read instead of giving up, and names the
  skipped file in the engine log. Reported by four people across four builds.

- **An ordinary mouse is no longer mistaken for a 3D mouse.** SindriCAD looks for
  a 3Dconnexion SpaceMouse at startup, and 3Dconnexion's older devices share a
  manufacturer id with every Logitech mouse and keyboard ever made. On a machine
  where the system does not say what a device is for, SindriCAD trusted that id
  alone, opened whatever it found and fed the result to the camera, so moving an
  ordinary mouse could spin the model. It now asks the device itself what it is
  and ignores anything that does not declare itself a multi-axis controller. A
  real SpaceMouse is unaffected, including models not known by name.

  The list of what was found is also recorded reliably now. It was being gathered
  before the window existed and then thrown away, so a bug report about a 3D
  mouse arrived with no trace of any hardware in it.

- **The AppImage starts on distributions that ship a current WebKit.** It carried its
  own copy of WebKit and the GTK stack around it, and on a system whose own WebKit is
  newer, that bundled copy killed its rendering process the moment the app launched. The
  window opened and stayed blank, with nothing in the log to explain it
  ([#3](https://github.com/MakerViking/sindricad/issues/3)). The AppImage now uses the
  WebKit your distribution ships, the same as the `.deb` and `.rpm` always have, and it
  is about 100 MB smaller for it. **It is no longer fully self-contained:** a system
  without WebKitGTK 4.1 and libsoup 3 installed needs them added first. The
  [Requirements](https://github.com/MakerViking/sindricad#requirements) section of the
  README lists what each build needs, and now carries a confirmed NixOS recipe.

  Thanks to [@boustanihani](https://github.com/boustanihani) for reporting this and
  for sticking with it through several rounds of diagnostics. The detail that
  cracked it came from those reports: the `.deb` worked where the AppImage did
  not, on the same machine and the same build. The fix is confirmed on NixOS
  25.05, and the `appimage-run` configuration it needed came back with that
  confirmation, which is what the README recipe is built from.

- **A window that opens without its interface now says so.** If the app failed to
  load its own page, the result was a blank window and no explanation anywhere.
  The geometry engine logs happily right up to "LISTENING 8765" above it, so the
  log read like an engine fault when it was nothing of the kind, and a report of
  it took days to place ([#3](https://github.com/MakerViking/sindricad/issues/3)).
  The app now waits twelve seconds for the interface to start, and if it has not,
  writes that plainly to `sidecar.log` along with the fact that the geometry
  engine is not the problem. This changes nothing when the app starts normally.

- **SindriCAD starts on machines with Nvidia graphics.** On Linux with the Nvidia
  driver, the window process could crash inside the driver the moment the app
  launched, before anything was drawn, so SindriCAD quit with no window and no
  message at all ([#6](https://github.com/MakerViking/sindricad/issues/6)). The
  crash comes from one specific way WebKit hands rendered frames to the window,
  and that path is now switched off when an Nvidia driver is present. Other
  graphics drivers are unaffected and keep it. The 3D viewport is still drawn by
  the GPU, but frames take a slower route to the window without it, so a heavy
  model may not feel quite as smooth on Nvidia as it otherwise would. If your
  machine does not need the fix, starting SindriCAD with
  `SINDRICAD_NO_GPU_WORKAROUND=1` leaves the setting untouched.

- **A model too large for the geometry engine now says so, instead of looking
  like a broken connection.** Opening a very large file could produce a model
  bigger than the geometry engine accepts in one message. The engine responded by
  closing the connection, and because the oversized body stayed in the document,
  every following rebuild closed it again, so the app sat there reporting
  "geometry engine connection lost" with no hint that the file was the problem
  ([#4](https://github.com/MakerViking/sindricad/issues/4)). The size is now
  checked before anything is sent, and the message names both the size of the
  model and the limit. That limit is on a single message rather than on the file
  you opened, and it is a different one from the import size described above.
  Now that geometry no longer travels inside the document, a model is much less
  likely to reach it.

- **A second copy of SindriCAD no longer breaks the first one's geometry engine.**
  Opening the app twice started two engines, and the second could not take the
  port the first was already using, so it died and the app reported "The geometry
  engine crashed (exit code 1)" with nothing pointing at the real cause. Launching
  SindriCAD again now brings the window you already have to the front instead of
  starting a second copy. If the port is unavailable for any other reason, the
  message now names the port and says what to do about it rather than blaming the
  geometry engine.

- **The geometry engine starts on NixOS, and anywhere else PYTHONHOME is set.**
  Running the AppImage through `appimage-run` exports `PYTHONHOME` pointing at
  the AppDir, and the bundled interpreter inherited it, went looking for its
  standard library in the wrong place and died with "No module named 'encodings'"
  before running a line. The app then opened with a dead engine
  ([#3](https://github.com/MakerViking/sindricad/issues/3)). The sidecar is now
  started with `PYTHONHOME` cleared, since the bundled runtime works out its own
  location. Packages installed with `pip install --user` are also kept off its
  path now, so a mismatched numpy in a home directory can no longer shadow the
  bundled one.
- **An engine crash now says how it died.** The message read only "The geometry
  engine crashed", and the exit status went to standard error, which a packaged
  build discards. So it never reached `sidecar.log`, the file a bug report
  attaches, and a report of a crash could not distinguish a fault in the geometry
  kernel from the system killing the process for using too much memory. On Linux
  and macOS the status is `None` for every signal death, which is precisely those
  two cases. The crash and its signal are now written to `sidecar.log`, and the
  message names the cause ("killed by SIGSEGV (11) — geometry kernel fault"), so
  even a screenshot of it is enough to triage from.
- **A bug reported from inside the sketcher now carries the sketch.** An open
  sketch lives in the sketch session, not in the document, until you finish it,
  and the report attached the document. So a report filed while sketching
  carried a stale sketch, or an entirely empty document when the sketch was the
  first thing in the file, which is what happened to a dimension report on
  2026-08-02. Reports now include the sketch as it stands, and say that one was
  open, how much was in it, and whether it was new or an edit. That last part is
  recorded even when the document is not attached, since it tells you the repro
  starts by opening a sketch.

## 0.1.81 (2026-08-03)

### Changed

- **Waves is its own texture kind.** Faceted `waves` and `ribs` were producing
  byte-identical geometry: both height functions returned the same trapezoid, so
  a relief the UI names and stores separately drew exactly the other one. Faceted
  waves is now a sine polyline with eight joins per period, a rounded undulation
  against ribs' flat-topped prisms. **Existing waves documents rebuild and change
  shape.** Waves under the faceted profile takes no Land/Sharp parameter, and the
  texture panel hides that field rather than showing a control that does nothing.
- **README reorganized.** It read as Linux-only in three places and buried the
  installers two thirds of the way down. There is now a "Get it" section near the
  top, a section nav bar, per-platform install steps folded into collapsible
  blocks, and the architecture notes moved down with the other reference
  material. Offset Face, Thicken and BREP import were missing from the feature
  list and have been added.

### Added

- **Dimensions can be deleted.** Right-click a dimension for "Delete dimension",
  or select one and press Delete. Dimensional constraints draw as value badges
  rather than constraint glyphs, and the glyph click was the only delete path, so
  an unwanted or duplicated dimension used to be permanent unless you deleted the
  geometry under it. A circle's diameter badge is a property of the circle rather
  than a constraint, so it offers the action disabled instead of silently doing
  nothing.

### Fixed

- **A sketch made on a face now shares the model's grid.** The sketch plane was
  anchored on the face's own centroid, which is derived from the mesh and snaps
  to the nearest triangle centre, so it sat an arbitrary fraction of a millimetre
  off. Grid snapping rounds in plane-local coordinates, which gave every
  sketch-on-face a lattice of its own: draw one sketch snapped to the grid,
  extrude it, sketch on the new face, and the first sketch's centre was no longer
  on grid. The origin is now the global origin projected onto the face's plane,
  the same rule offset and datum planes already used, so every plane parallel to
  a base plane shares one grid. Existing documents are unaffected, since a
  sketch's plane is stored explicitly and never recomputed.
- **Dimensions can be edited without leaving the dimension tool.** The tool
  re-arms after every commit so you can dimension a whole sketch in one go, but
  labels and constraint glyphs only accepted clicks in the select tool. Anyone
  who finished dimensioning and tried to correct a value found every label inert,
  with no cursor change to explain why. Labels and glyphs are now live in the
  dimension tool as well, and dimensioning still wins the clicks it needs: a
  click that lands on geometry, or one made while a dimension is part-placed,
  goes to the tool rather than the label.
- **Double-clicking a dimension always opens its editor.** A label that sits on
  top of the geometry it measures used to lose every click to the pick
  underneath, which could leave it permanently uneditable.
- **"Open in OrcaSlicer" now works on Windows and macOS.** The default slicer
  path had no per-platform branching, so every install pointed at a Linux
  AppImage under the user's home directory. On Windows and macOS that file
  cannot exist, and since nothing in the UI writes a settings file, the default
  was the only value and the handoff was dead. SindriCAD now looks in the usual
  install locations per platform and picks the first that exists. Orca's preset
  directory was wrong in the same way and follows the same rule.
- User presets are recognised on Windows again. The check for "is this the
  user's own preset" matched the substring `/user/`, which no Windows path
  contains, so user presets were treated as system ones and lost their
  preference during preset selection.
- The texture documentation claimed every pattern closes on itself at any angle.
  Ribs and waves do; the 2D lattices (knurl, hexagon) close only at multiples of
  90 degrees, which is a property of the geometry rather than a bug.

### Security

- **postcss 8.5.15 to 8.5.25** ([GHSA-r28c-9q8g-f849](https://github.com/advisories/GHSA-r28c-9q8g-f849),
  high). A crafted `sourceMappingURL` comment could walk out of its directory and
  disclose the contents of any `.map` file on the machine running the build. This
  is a build-time dependency and the build parses no untrusted CSS, so shipped
  applications were never exposed.
