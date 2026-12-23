# Small Plotter

A drawing and public artwork gallery for a pen plotter running RepRapFirmware / Duet Web Control.

The canvas supports freehand pencil strokes, straight lines, rectangles, ellipses, hatched fills, and a drag eraser with undo and redo. Import an SVG and it is converted to strokes for the one pen, the same conversion the color plotter app does minus the color matching.

Built-in pictures are discovered from every unique `.gcode` basename in `assets/`. A matching `.png` or `.jpg` file is used as its card preview (`.jpeg` is also supported for existing assets); the app then generates the usual bed-sized, pen-controlled Duet job.

## Use

1. Run `node server.mjs` (defaults to `http://127.0.0.1:8080`).
2. Open that address in a modern desktop browser.
3. Enter the board endpoint, for example `http://192.168.1.42/rr_upload`.
4. Set the physical drawing area to a safe rectangle within the machine's X/Y travel.
5. Draw with the pencil, line, rectangle, or ellipse tool, or import an SVG, then click **Draw it!**. The job is uploaded as `0:/gcodes/small-plotter.gcode` and starts immediately when **Start after upload** is enabled.

There is no build step or package install. Public saved drawings and their print counts are stored in `.data/drawings.json`; `.data/` is intentionally ignored by Git. Each saved drawing is also copied to that browser's `localStorage`, so the artist retains a local copy if the public server is temporarily unavailable.

The **Pick a premade picture** view includes the public saved-drawings gallery, sortable by recency or popularity. Opening a saved drawing creates an editable working copy; the original remains unchanged, and saving the copy creates a new gallery entry with a visible “Remix of …” attribution. Popularity is the number of times an unchanged saved drawing has been sent to the plotter. Unlocking the admin panel can temporarily show per-drawing delete buttons or permanently delete the full gallery after confirmation.

## SVG import

Choose **Import an SVG** on the home screen, or **Import SVG** above the drawing canvas. The importer supports paths (including curves and separate subpaths), rectangles, circles, ellipses, lines, polylines and polygons, group transforms, inherited styles, and CSS solid colors. Source colors are discarded: everything plots in the one pen. The one exception is a white fill, which is blank paper — it is never hatched, and an opaque white shape hides lines behind it, so a white background rectangle stays empty. Artwork fits the drawing area with its aspect ratio preserved.

Solid fills become connected diagonal hatch paths at the same spacing as the fill tool, including holes defined by fill rules, with the shape's outer perimeter drawn after the hatch. Narrow filled ribbons, such as outlines exported by bitmap tracers with `stroke="none"`, are thinned into single centerline paths instead of zigzag hatching. Lines behind a later opaque fill are removed (hidden-line removal), so overlapping solid shapes plot like they look. Stroke widths are represented by the physical pen width.

Imports are additive: importing another SVG lands it full-bed on top of whatever is already on the canvas, selected with the Select tool. Drag it to move it, drag a handle to resize it, drag the circle above it to rotate it (Shift snaps to 15°), use the arrow keys to nudge it (Shift for bigger steps), and Delete to remove it. A group may hang partly off the bed; only the on-bed part plots. Tool shortcuts: V select, P pencil, L line, R rectangle, E ellipse, F fill, X eraser.

Unsupported content degrades instead of rejecting the file: text labels, embedded images and editor elements (Inkscape `namedview`, NextDraw `plotdata`, and the like) are ignored, `<use>` and `<symbol>` references are expanded, gradients and patterns are treated as solid fills (a white gradient stays blank paper), dashed strokes plot solid, and clipping, masks, filters and arrow markers are dropped. The import message says what was ignored or approximated. Compressed `.svgz` files decompress transparently, and near-SVGs (an HTML page with an inline `<svg>`, a bare fragment with no root) are salvaged. Only an SVG with nothing plottable at all fails to import. Scripts and event handlers are stripped, and SVG processing is isolated from the app with external resources blocked. Large files import in chunks with a progress readout instead of freezing the tab. Imported groups survive undo, erasing, and gallery saves, so a saved import can be reopened and moved as one object. The public gallery's existing size limits still apply to saves.

Generated jobs order strokes by nearest neighbour and enter each stroke from whichever end faces the pen, so a many-path import does not send the pen jumping across the bed in document order. This does not reorder the editable canvas strokes or undo history.

Run the checks with `node --test tests/svg-import.test.cjs tests/server.test.mjs`, and open `tests/browser.html` through the local server for the browser checks (conversion, collage, select/resize/rotate, G-code ordering and clipping). These checks do not contact the plotter.

## Generated G-code

Each stroke is sent as:

```gcode
G0 X… Y… F…
M280 P0 S115
G4 P25
G1 X… Y… F…
M280 P0 S95
G4 P25
```

Every job begins with the requested pen-up sequence and ends with the requested park/home/disable sequence:

```gcode
M280 P0 S95
G4 P60
...
M280 P0 S50
G4 P40
G28
M84
```

`rr_upload` receives a raw POST body, not multipart form data. Uploads include a CRC32, wait for the firmware's upload-status response, and verify the saved byte count with `rr_fileinfo` before `M32` is sent. The previous `small-plotter.gcode` is removed before each upload, so the stable filename does not accumulate jobs or allow an equally-sized old file to satisfy verification. The app warms the Duet HTTP connection with `GET rr_upload` before each upload to avoid stale keep-alive resets seen in Firefox (`rr_connect` is used only when a password is entered). Upload POSTs use one controlled recovery attempt with the same filename and CRC; the start command is never retried because doing so could restart a running plot.

For full upload confirmation, serve this page over HTTP and allow its origin in RepRapFirmware with `M586`. When opened directly as a `file://` page without CORS permission, browser security makes Duet responses opaque. In that mode the app serializes the upload-status and file-info requests and waits for an SD-card completion barrier before starting, but it cannot display the returned JSON. Use Duet Web Control to monitor or stop the running job.

The admin-locked log panel records request IDs, browser information, transport mode, timings, upload byte counts and CRC, verification results, retries, and the exact point at which `M32` is dispatched. Passwords and G-code query contents are redacted.

Before running a new plot, make sure the plotted area, pen settings, homing configuration, and feed rates are safe for the specific machine.
