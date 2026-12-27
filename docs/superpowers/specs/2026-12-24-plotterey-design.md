# Plotterey: design

Status: approved 2026-12-24
Reference mockup: `docs/mockups/studio.template.html` (build with `python3 docs/mockups/build.py`)

## Why

The owner plots drawings on paper and signs paintings with an AxiDraw SE/A3. Inkscape and saxi make
that slow, and what the screen shows rarely matches what lies on the table. Plotterey shows the table as
it is, at true scale, and plots exactly what it shows. It must save work, not add any.

## Goals

- What is on screen lands in the same place in real life, including orientation.
- A painting photo becomes a true-to-size canvas, from its filename or a quick crop.
- Several SVGs as layers, each with its own pen, and easy plots with several pens.
- Preview, pause, continue and abort can be trusted.
- Calm, elegant, few words. Each step should be understood without instructions.

## Not in this version

Text to paths, SVG clipping, layer reordering, HEIC/TIFF photos, camera alignment, other plotters,
several plotters, use over the network.

## What would make it a failure

- Turning, scaling or stretching anything without showing it.
- Touching a painting with the pen at any moment the owner did not ask for it.
- Losing the alignment silently, or losing a plot because a browser tab closed.
- Any trace of the personal signature in a shareable copy or in git history.

## Decided by the owner

- Local app with its own plotter control, opened in the browser. Software design is left to the builder.
- Painting: point at corners. Paper: fixed corner at Home.
- Filename `60x80cm` means width × height. No size: dialog with A4, A3 or custom size in metric.
- Paintings may be larger than the pen's reach; the owner places them.
- The interface, look and behaviour of the mockup, sand and dark.
- The signature is dark red (`#7a1420`) and hollow by default, sits at the bottom of the side panel, is
  added to every artwork, and can be unloaded completely.
- The crop frame is straight; free corners only on request.
- The selected layer is plotted; "All" plots every visible layer.

## Approaches considered

| | Good | Cost |
|---|---|---|
| **A. Local app, own plotter control (chosen)** | One position from alignment to the last pen; pause anywhere; survives a closed tab | We write and test the movement code |
| B. Local app on AxiDraw's official software | Proven movement | Assumes zero again when switching between moving and plotting |
| C. Browser only (Web Serial) | Nothing to install | Chromium only; closing the tab stops the plot |

## Structure

Python (managed with `uv`) serves the interface and owns the plotter. One command, `plotterey`, starts
it and opens the browser.

```
plotterey/
  server.py     web server, WebSocket, project storage
  ebb.py        serial protocol only: send, reply, errors
  machine.py    position, limits, pen, jog, state; the only user of ebb.py
  motion.py     strokes to timed steps; pure functions, no hardware
  job.py        passes, pause/continue/abort, pen swaps
  fake_ebb.py   simulated board for tests and for running without a plotter
  web/          interface as plain ES modules, no build step
    geometry.js   canvas-to-machine transform (the only place it exists)
    svg.js        import and cleaning
    photo.js      size from name, crop, straighten
    layers.js  pens.js  scene.js  machine-view.js  panel.js  link.js
personal/       ignored by git
  signature/signature.svg
```

**Who knows what.** The browser owns the artwork, because reading SVG styles needs a browser. The server
owns the machine. For a preview or plot, the browser sends pen passes as strokes in machine millimetres.
The server orders them, checks every point against the limits, plans the movement and returns the
ordered path with times. The browser draws the preview from that same plan, so preview and plot cannot
differ. During a plot the server sends the position about 30 times a second.

## Coordinates

- Machine: millimetres, origin at Home (back left), x to the right, y towards the owner. Reach 430 × 297.
- Canvas: millimetres, origin at the artwork's top left.
- Canvas to machine: turn (0, 90, 180, 270), then tilt, then offset, exactly as in the mockup.
- Alignment gives offset and tilt: point 1 is the corner nearest Home, point 2 is on the back edge, at
  most 400 mm along. Tilt above 8° is refused with a hint to straighten the canvas.
- Without alignment, offset and tilt are 0: the canvas corner lies under the pen at Home. This is allowed
  for paintings too, as in the mockup. For an unaligned painting, *Plot* first offers a dry run.
- The pen never touches the work while aligning. It starts lifted. The alignment pad gets a small height
  control to lower it in 0.5 mm steps until it hovers just above the corner. The hint "Touch the corner"
  becomes "Hover over the corner".
- A canvas that does not fit is turned 90° if that fits, otherwise 180° so its bottom right is at Home.
  This is always visible on the table view, and the turn button changes it.

## Position and Home

The machine has no sensors; the board only counts its own steps.

- On connect the position is unknown. The interface shows one step: motors are released, the owner
  slides the arm to the back-left corner and clicks **Home** on the drawing. Only then can it move.
- Position is lost, and that step returns, when the USB connection drops, motor power drops, the board
  resets, or motors are released. A running job stops. (Builder's call:) alignment is discarded too. Once
  Home is set and, for a painting, the corners are aligned again, the owner may choose to continue from the
  interrupted point or end the job. Nothing continues by itself.
- Motor power is checked by voltage (`QC`) on every firmware, about once a second and before each pass. The
  status bit for power loss is not used: it needs firmware 3.0 and is off by default.
- `EM` zeroes the step counters. It is sent only to release motors and when Home is set, never in between.
  Movement commands can enable motors by themselves, so `machine.py` refuses to move before Home is set.
- After every pass and every pause, the counted steps (`QS`) are compared with the plan. A difference
  stops the job. A bump to the arm cannot be detected; a small "Set Home again" action covers it.
- Every target is limited to the reach in `machine.py`, whatever the browser sends.

## Movement

- Motor mixing: motor 1 = x + y, motor 2 = x − y; nominal 80 steps per mm at 1/16 stepping. Signs and
  scale are confirmed in hardware stage 2 before anything else relies on them.
- Constant acceleration with corner slowing, sent as short constant-speed `SM` slices of about 25 ms.
  These work on every firmware; `LM` is a later optimisation. Rounding error is carried, never dropped.
- Starting values: drawing 60 mm/s, travel 200 mm/s, with acceleration
  from AxiDraw's published settings (1,016 mm/s² drawing, 1,524 mm/s² travel) as the upper bound.
- Speed is capped per motor at 24,995 steps/s, which is 221 mm/s in the worst direction at 1/16 stepping.
  The board rejects anything faster. 1/8 stepping would be quicker but coarser, and is not used.
- Pen lift through `SC,4` (up), `SC,5` (down) and `SP`, waiting 45 ms plus 2.69 ms per percent of travel.
- Queued movement is kept under 150 ms, so a pause, an error or a lost connection takes effect quickly.
- Stroke order: nearest next stroke, either direction, as in the mockup. Above 7,000 strokes, file order.

## Pens

A pen is colour, tip width, lift height, draw height and type (Fineliner, Gel, Marker, Brush). Heights are
remembered per type. The window shows them as 0–17 mm (published lift travel), mapped to servo values 9855–27831, the range in
AxiDraw's own settings for the standard servo. Values outside it are never sent. Starting heights: lift
10 mm, draw 5 mm, matching AxiDraw's defaults of 60 % and 30 %.
Heights are shown in percent (0 lowest, 100 highest, as in AxiDraw's own software). A small panel beside the
plotter icon has *Up* and *Down*, which move the real pen there; arrows (5 %) and a slider then adjust that
height and the pen follows. *Free the arm* is there too. The pen window keeps its own Lift, Draw and Test. Up stays at least 5 % above down. Safety: opening the window never moves the pen, it moves slowly,
and it is lifted when the window or the last browser tab closes.

## Jobs

States: idle, preview, dry run, plotting, paused, swapping, error.

- **Dry run** moves lifted around the outline of what would be plotted.
- **Pause** slows to a stop, lifts, and remembers the exact point. The pen can then be dragged away.
  *Continue* returns lifted and carries on from that point. The board's physical button also pauses.
- **Abort** slows to a stop, lifts, goes to the resting spot and ends the job.
- **Pen swap** goes to the resting spot between passes and offers *Done* and *Next layer*. Pens can be adjusted then.
- **Plotted marks**: each layer shows whether it is still to plot or already plotted; a click switches it. *All* means the
  visible layers still to plot, or every visible layer once all are plotted. Changing the canvas clears the marks.
- Layers with the same colour, tip and heights share one pass.
- The job runs in the server. A closed or reloaded tab finds it again.
- On any error the pen lifts first, then the message appears: `SP,3` on firmware 3.0.1 or newer (then `SC,5`
  is sent again before lowering), otherwise movement stops with `ES` and `SP,1` lifts.
- If the USB cable is pulled while the pen is down, no command can reach the board: movement stops within
  150 ms but the pen stays down. The app shows a full-screen "Lift the pen by hand" message. Known limit.

## Artwork

- SVG import as in the mockup: real units, one layer per colour (merged above eight), white fills skipped,
  scripts and outside links removed, warnings for text, embedded photos and clipping.
- Fill is drawn as lines spaced by tip width. Filled shapes are filled by default, except the signature.
- Photos: name with unit, otherwise the crop dialog. The frame always keeps the real proportions.
- Work is saved automatically to `~/.local/share/plotterey/` and restored on reload, with undo.

**What a layer is for** (asked for by the owner, 2026-12-25). A right click on a layer, in the list or on the table,
offers Print, Don't print and Background. Only Print is ever previewed, timed or plotted, also when another layer is
selected. The other two are drawn faintly; a background lies under all layers and lets clicks through. Their icon takes
the place of the plotted mark, and a click on it goes back to Print. The painting's photo is always a background.

## Signature

`personal/signature/signature.svg` is loaded by a small generic loader. If the folder is missing, the
row does not appear and nothing else changes. No other file mentions its content. The black rectangle in
the original file is removed when preparing it. An optional `signature-border.svg` beside it is the version with
the rectangle; a button on the signature's row switches between them, and the letters keep their size and place.

## Safety and privacy

The server listens only on 127.0.0.1 and checks origin and a per-start token, so no website can move the
plotter. No outside requests, no analytics; fonts are bundled.

## Machine drawing

From published sizes and rectified photos, good to about 5 mm. It never affects where the pen lands. It
shows an upright pen; a 45° switch may follow once the owner says how they mount theirs.

## Testing

- `motion.py`: total steps match the path exactly; speed and acceleration stay within limits; random paths.
- `geometry.js`: there and back for every turn and tilt; corners land where expected.
- `job.py` with the fake board: pause and continue at random moments give the same drawn path as an
  uninterrupted run; power loss, unplugging and the physical button.
- Import checks with sample SVGs made for the tests, never the owner's files.

**With the real plotter, owner present, each stage confirmed before the next:**

1. Read only: firmware version, voltage, status. Firmware 2.6.2 or newer is required; nothing is updated
   without asking.
2. Pen removed: Home, then 50 mm moves on each axis, measured with a ruler.
3. Pen removed: dry run, pause, abort, physical button.
4. Pen on scrap paper: heights, then a square with diagonals and a circle, measured.
5. Alignment on scrap paper laid crooked, with marks to hit.
6. Two-pen plot with a swap.
7. Signature on a test sheet the size of a painting. A real painting only after that.

Target: marks within 0.5 mm of where the screen shows them.

## Order of work

1. Server, fake board, movement and jobs, with tests.
2. Interface split from the mockup and connected to it.
3. Hardware stages 1 to 7.
4. Saving, signature loader, bundled fonts, short README.

## Left to the builder

Library choices, internal names, message format, acceleration values, exact wording of short hints.
