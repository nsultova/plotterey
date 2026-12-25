# Trace a picture: design

Status: approved by the owner, 2026-12-25. Lines marked † were proposals, approved with the rest.

## Why

The owner has drawings as PNG and wants to plot them without converting them elsewhere first.
Examples: thin-lined lettering, and solid black, white or coloured motifs. None are shaded photos.

## Goals

- A picture becomes a normal layer: same pens, moving, resizing, preview, plotting, saving and undo.
- Thin lines are drawn once, along their middle. Solid shapes get an outline or a fill.
- Plotterey picks the method; one click changes it.

## Not included

Shaded photos, several colours from one picture, tracing settings.

## What would make it a failure

- Thin lines drawn twice.
- The painting-photo flow changing: a dropped picture still opens the same window, and a photo with its size
  in the name still goes straight in.
- Anything new to install.

## Approaches considered

1. **Both methods, chosen automatically. Picked by the owner.** Most work, covers all the examples.
2. Outlines only. Simplest, but draws thin lines twice.
3. Middle lines only. Solid motifs shrink to stick figures.

## What the owner sees

- One new button, **Convert to SVG** (the owner's words), in the photo window. It closes the window and adds the layer.
- A traced layer has **Line / Hollow / Filled** where other layers have Hollow / Filled. Other layers do not change.
- † The whole picture, margins included, is fitted to the canvas, and the drawing keeps its place in it.
- † Crop and size in the photo window do not affect tracing.
- † The layer is one colour: the drawing's typical colour, or black if that is near white.
- A traced layer has a small download button beside copy and delete. It saves what the layer shows now (line, hollow or
  filled) as an SVG, at its size on the canvas. Asked for by the owner: "nothing fancy".
- An empty picture gives a short message and adds no layer.

## How it works

New file `plotterey/web/trace.js`, plain functions on pixel data, so they can be tested without a browser.

1. **Drawing or background.** With real transparency, opaque pixels are the drawing. Otherwise the picture's edge
   gives the background, and whatever clearly differs from it is the drawing. This covers white on black.
   The threshold comes from the picture, so that grey, 3-pixel lines survive.
2. **Both results are made at once.** Outlines: closed rings with holes, stored as `geo.shapes`. Middle lines: thinned to
   one pixel, joined into long strokes, short spurs removed, stored as `geo.middle`. Both are smoothed to less than a
   pixel, corners kept. Specks are dropped.
3. **Choice.** Typical thickness of the marks against the size of the drawing. Thin starts as Line, the rest as Filled.
4. **Layer.** `middle: true` on the layer means Line. `localStrokes` in `layers.js` returns the matching lines, and its
   cache key includes the mode. Saving and restoring keep `middle`; layers saved earlier load as before.

Large pictures are reduced before tracing only as far as thin lines allow. The window must not appear frozen.

## Testing

- Logic: a thin ring gives one closed stroke, not two; a thick ring gives an outline and a hole; a cross stays joined;
  white on black equals black on white; transparent equals opaque; blank gives the message; the automatic choice.
- Browser: Trace adds a layer, the three buttons change its lines, it survives a reload, the downloaded SVG
  imports again at the same size, and the photo flow is unchanged.
- By eye, on the owner's own pictures, which are never copied into the repository: the lettering, a solid snowflake,
  a fuzzy one, a white-on-black one, the frame and the triangle.

## Left to the builder

Thresholds, smoothing method, size limit, and whether tracing needs a background worker.
