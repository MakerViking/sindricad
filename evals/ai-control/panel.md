# AI-control eval task 3: the sloped panel block (a pocket on a tilted face)

A block whose top slopes, with a hexagonal pocket in the middle of the slope, cut square to it. No world
plane is parallel to the slope, so the hexagon has to be drawn on the slope or on a plane taken from it.
The change request alters the hexagon's across-flats, a value inside that sketch (or the parameter
driving it). The two messages below go to the cold model verbatim, in this order, in ONE session. Do not
edit them (see `PREREG-panel.md`).

## Message 1: the task

> A sloped control-panel block, 60 mm wide and 40 mm deep, 10 mm tall at the front and 30 mm tall at the back, so the top slopes up from front to back. In the middle of the sloped top, a hexagonal pocket 10 mm across flats and 4 mm deep, measured square to the slope, with two of its flats parallel to the front edge. Use named parameters.

## Message 2: the change request (sent once message 1's turn has ended)

> Make the hex pocket 14 mm across flats.

## The one line the harness adds

The same as `enclosure.md` (`Build it in the SindriCAD document that is open now, and save the document
when you are done (it saves to {save_path}).` and `Save the document again when you are done.`).
