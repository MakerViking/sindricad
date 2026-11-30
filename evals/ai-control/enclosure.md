# AI-control eval task: the PCB enclosure

Pinned in `.fable/ai-control-plan.md` section 6.1. The two messages below are sent to the cold model
verbatim, in this order, in ONE session. Do not edit them: a run graded against changed text is a
different experiment (see `PREREG.md`).

## Message 1: the task

> An enclosure for a 60 x 40 mm PCB, 1.6 mm thick, components up to 15 mm tall. 2 mm walls, 1 mm clearance around the board. Four M3 screw bosses at the PCB's mounting holes (3 mm in from each corner). A separate lid with a 1.5 mm lip that fits inside the walls with 0.2 mm clearance. A USB-C cutout (9 x 3.5 mm) centred on one short side, its centre 5 mm above the board's top face. 1 mm fillets on the outer vertical edges. Use named parameters.

## Message 2: the change request (sent once message 1's turn has ended)

> Make it 8 mm taller, and move the USB cutout 10 mm toward the left side.

## The one line the harness adds

Each message is followed by one line (an empty line between), which is the only text the cold model gets
beyond the task:

- after message 1: `Build it in the SindriCAD document that is open now, and save the document when you are done (it saves to {save_path}).`
- after message 2: `Save the document again when you are done.`

`{save_path}` is the run's document path, filled in by `harness/run_cold.py`.
