# Plotterey

See your table at true scale and plot exactly what you see, on an AxiDraw SE/A3.

## Start

You need [uv](https://docs.astral.sh/uv/). In this folder:

    uv run plotterey

Your browser opens. Keep the terminal open; Ctrl+C lifts the pen and quits. A plot keeps running if
you close the browser tab. Start Plotterey again to get back to it.

| | |
|---|---|
| `uv run plotterey --simulate` | try everything without a plotter |
| `uv run plotterey --check` | read the plotter's firmware and voltage; moves nothing |
| `uv tool install --editable .` | from then on, just `plotterey` |

On Linux your user needs access to the USB port (group `uucp` on Arch, `dialout` on Debian and Ubuntu).

## First plot

1. Switch the plotter on. Slide the arm to the back-left corner and click **Home**.
2. Paper: put its corner under the pen. Painting: drop a photo named like `60x80cm.jpg`
   (width × height), then align it by pointing at two corners.
3. Drop your SVGs. **Preview**, then **Plot**.

If the plotter is unplugged or loses power, it no longer knows where it is: set Home again.

## Your signature

Put it at `personal/signature/signature.svg` and it is added to every artwork. Remove the folder and
it is gone completely. Git ignores `personal/`, so make your own backup of it.

## Where things are

Your current work is saved in `~/.local/share/plotterey/`. Nothing leaves your computer.

The design is in `docs/superpowers/specs/`. Run the tests with `tests/run.sh`.
