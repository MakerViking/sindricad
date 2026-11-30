# AI-control eval task 3b: the sloped panel, edited in its sketches

The same part as `panel.md` (a sloped block, a hexagonal pocket in the middle of the slope, square to
it), but the prompt asks for NO named parameters, so each size is a value inside a sketch. The change
makes the block taller, which moves the slope the hexagon was drawn on, and resizes the hexagon while
keeping it in the middle. The natural route is editing sketch values (`sketch.edit`): the block's
heights, and the hexagon's size and position in its face sketch, which must follow the moved face. The
two messages below go to the cold model verbatim, in this order, in ONE session. Do not edit them (see
`PREREG-panel2.md`).

## Message 1: the task

> A sloped control-panel block, 60 mm wide and 40 mm deep, 10 mm tall at the front and 30 mm tall at the back, so the top slopes up from front to back. In the middle of the sloped top, a hexagonal pocket 10 mm across flats and 4 mm deep, measured square to the slope, with two of its flats parallel to the front edge.

## Message 2: the change request (sent once message 1's turn has ended)

> Make the block 6 mm taller, front and back alike, keep the pocket in the middle of the slope, and make the hex 14 mm across flats.

## The one line the harness adds

The same as `enclosure.md`.
