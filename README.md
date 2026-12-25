# Plotterey

Plot and sign your artwork with an AxiDraw SE/A3. You see your table at true scale, and what you see
is what gets plotted.

![Plotterey](docs/plotterey.png)

- Several SVGs as layers, each with its own pen, size and tilt
- A4, A3, or a painting: drop a photo of it and place the drawing on top
- Preview of the real pen path, and a dry run with the pen lifted
- Pause, continue or abort at any time
- One layer after the other, with a pen swap in between
- Your signature, ready on every artwork

## Install

You need Python 3.12 or newer and [uv](https://docs.astral.sh/uv/). In this folder:

    uv tool install --editable .

On Linux your user also needs access to the USB port: the group is `uucp` on Arch, `dialout` on Debian
and Ubuntu.

    sudo usermod -aG uucp $USER

Then log out and in again.

## Run

    plotterey

Your browser opens. Keep the terminal open; Ctrl+C lifts the pen and quits. A plot keeps running if you
close the browser tab: start `plotterey` again to get back to it.

| | |
|---|---|
| `plotterey --simulate` | try everything without a plotter |
| `plotterey --check` | read the plotter's firmware and voltage; moves nothing |

Without installing, use `uv run plotterey` in this folder.

## Plot

1. Switch the plotter on. Slide the arm to the back-left corner and click **Home**.
2. Put the corner of the paper under the pen. For a painting, drop a photo named like `60x80cm.jpg`
   (width × height) and align it by pointing at two corners.
3. Click the pen icon at the top right and set how high the pen is **Up** and **Down**.
4. Drop your SVGs. **Preview**, then **Plot**.
5. After a layer, swap the pen and click **Next layer**, or **Done** to stop there.

**Layers.** Click one to plot only that one. ○ is still to plot, ✓ is plotted; click the icon to switch.

**Stop.** Click **Pause** or press the button on the plotter. **Abort** ends the plot. If the arm runs
into something, pull the power plug.

**Moving the arm by hand.** Click the pen icon, then **Free the arm**. After that, or if the plotter was
unplugged or lost power, click **Home** again as in step 1.

**Text in an SVG** is skipped. Convert it to paths first.

## Your signature

Put it at `personal/signature/signature.svg` and it is added to every artwork. Git ignores `personal/`,
so make your own backup of it.

## Your data

Your current work is saved in `~/.local/share/plotterey/`. Nothing leaves your computer.

## For developers

The design is in `docs/superpowers/specs/`. Run the tests with `tests/run.sh`.
