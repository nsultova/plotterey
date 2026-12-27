# Plotterey

Plot and sign your artwork with an AxiDraw SE/A3. You see your table at true scale, and what you see
is what gets plotted.

![Plotterey](docs/plotterey.png)

- layers <3
- got a PNG? drop it in and click **Convert to SVG**
- A4, A3, sth: drop a photo of it and place the svg on top
- mapping and aspect ratio, stuff that you see on screen actually lands where you'd expect it
- preview of the real pen path + dry runs
- pause, continue or abort at any time, no painful watch-as-your-art-gets-butchered anymore
- layerwise, you can now swap a pen properly in-between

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
2. Put the corner of the paper under the pen holder. For a painting, drop a photo named like `60x80cm.jpg`
   (width × height) and align it by pointing at two corners.
3. Click the pen icon at the top right, then **Down**. Put the pen in so its tip barely touches the paper, and tighten it.
4. Click **Up**. The tip must be clear of the paper. If lines come out faint, set **Down** a little lower.
5. Drop your SVGs. **Preview**, then **Plot**.
6. After a layer, swap the pen and click **Next layer**, or **Done** to stop there.

**Aligning a painting.** Click the ringed dot at its corner. Move the pen with the arrows until it hovers over the
real corner, then click ✓. The pen travels along the back edge; do the same there. After that, don't move the
painting. After a new **Home**, align again.

**Layers.** Click one to plot only that one. The pen is still to plot, ✓ is plotted, the crossed-out pen is never plotted; click the icon to switch.

**Right-click a layer** (or a photo) for **Print**, **Don't print** and **Background**. Only layers set to Print are
plotted. A background lies under everything else; a photo is always one, and can be converted to SVG there.

**Zoom.** Use + and − at the bottom right of the table, or the mouse wheel. Zoomed in, drag the empty table to move around.

**Stop.** Click **Pause** or press the button on the plotter. **Abort** ends the plot. If the arm runs
into something, pull the power plug.

**Moving the arm by hand.** Click the pen icon, then **Free the arm**. After that, or if the plotter was
unplugged or lost power, click **Home** again as in step 1.

**PNG to SVG.** Drop the picture in and click **Convert to SVG**. On its layer, **Line** draws thin lines once,
**Hollow** draws the outline of shapes and **Filled** fills them. The arrow saves the layer as an SVG.
It is for drawings and solid shapes, not for shaded photos.

**Text in an SVG** is skipped. Convert it to paths first.

## Additional

Put it at `personal/signature/signature.svg` and it is added to every artwork. Git ignores `personal/`,
so make your own backup of it. With a second file beside it, `signature-border.svg`, the signature's layer gets a
button to switch the border on and off.

Your current work is saved in `~/.local/share/plotterey/`


