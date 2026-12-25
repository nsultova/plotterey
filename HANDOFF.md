# HANDOFF

Session ended: 2026-12-25 00:26
Branch / HEAD: build-app @ 796c8c4 (this file is committed right after)

## Goal
Build Plotterey, a local app that shows the table at true scale and plots exactly that on an AxiDraw SE/A3.

## State
- Done: plan tasks 1–7 (`plotterey/`, `plotterey/web/`, `tests/`, `README.md`), whole-branch review, all Critical and Important findings fixed. `tests/run.sh` is green.
- In flight: plan task 8, hardware stages 1–7 (spec, "With the real plotter"). None done. No command has ever reached the real plotter.
- Hardware stage 1 done 2026-12-25: firmware 2.7.0, about 9.4 V, connected as /dev/ttyACM0. Nothing has moved yet.

## Next action
With the owner present and the plotter visible: `uv run plotterey --check` (stage 1, moves nothing). Then stage 2 with NO pen: Home, 50 mm moves on each axis, measured with a ruler. Get the owner's confirmation before each next stage.

Up/Down in the small panel works on the real plotter (owner, 2026-12-25). The owner's first real plot worked (2026-12-25). Not confirmed yet: size measured with a ruler, abort mid-plot, alignment on a painting, two pens in one plot. Layers now carry a plotted mark; a swap offers Done / Next layer.

## Decisions
- Lifting never lowers. Without a known pen, travel is at the full 17 mm. Do not relax.
- The server computes shifts from `placement`, and refuses to continue after a new Home without one.
- Slices are 5–25 ms so that small curves stay round; `LM` commands only if 5 ms stutters on hardware.
- Fonts are Noto Serif/Sans because the approved mockup rendered with them.
- All rulings, with reasons: `.superpowers/sdd/2026-12-24-plotterey/progress.md` (git-ignored; keep until stage 7, then report the rulings and deferred minors to the owner and delete the folder).

## Landmines
- The owner hears occasional odd sounds on the real plotter (2026-12-25), source unknown. Suspect: the lift held at 100 %, where connecting puts it. Find out before more hardware stages.
- Keep the approved interface as it is; add, don't rearrange. No tooltips or labels for what is self-explanatory.
- Starting without `--simulate` connects by itself, lifts the pen to 17 mm and frees the arm (`controller.py`, `_connect`). Not before stage 2.
- The simulated board is kinder than the real one: it counts queued steps at once, ignores servo rate and the 60 s servo power-off.
- Check on hardware: 5 ms slices do not stutter; `SP,1` moves the pen after `SC,4` changes; the 17 mm lift does not strain; the pen stays up after 60 s rest.
- `personal/` holds the owner's signature, git-ignored and without a backup. Never commit, quote or delete it.
- Unknown: does the owner mount the pen upright or at 45°? The drawing assumes upright.
- The mockup server on port 57653 may still run; stop it with the brainstorming skill's `stop-server.sh` when no longer needed.

## Read first (next session)
- HANDOFF.md
- `docs/superpowers/specs/2026-12-24-plotterey-design.md`: Position and Home, Movement, Testing
- `plotterey/machine.py`, `plotterey/controller.py`
