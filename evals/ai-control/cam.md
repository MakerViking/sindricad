# AI-control eval task 2: the plate cam (needs a drawn profile)

A part whose outline no box or cylinder union gives: two circles of different sizes joined by straight
flanks TANGENT to both. The change request moves and resizes the nose, which in a sketch-built part is
an edit of sketch values (or of the parameters driving them). The two messages below go to the cold
model verbatim, in this order, in ONE session. Do not edit them (see `PREREG-cam.md`).

## Message 1: the task

> A plate cam, 6 mm thick. Its outline is a 40 mm diameter base circle and a 12 mm diameter nose whose centre is 28 mm from the cam's centre, joined by two straight flanks tangent to both circles. An 8 mm bore through the centre, and a 16 mm diameter hub standing 5 mm proud of one face, with the bore running through it. Use named parameters.

## Message 2: the change request (sent once message 1's turn has ended)

> Make the lobe longer: put the nose centre 32 mm from the cam's centre, and make the nose 10 mm across.

## The one line the harness adds

The same as `enclosure.md`: after message 1, `Build it in the SindriCAD document that is open now, and
save the document when you are done (it saves to {save_path}).`, and after message 2, `Save the document
again when you are done.`
